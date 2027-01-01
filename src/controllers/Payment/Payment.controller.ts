import fs from "fs";
import mongoose from "mongoose";
import { PaymentModel } from "../../models/Payment/index.js";
import { ApiError } from "../../utils/ApiError.js";
import { NextFunction, Request, Response } from "express";
import {
    buildUserScopedS3Key,
    deleteFileFromS3,
    getFileViewUrl,
    uploadFileToS3,
} from "../../utils/AWS_S3.js";
import { ApiResponse } from "../../utils/ApiResponse.js";
import { InvoiceModel } from "../../models/Invoice/index.js";
import { SupplierModel } from "../../models/Supplier/index.js";
import {
    PAYMENT_PROOF_ALLOWED_MIME_TYPES,
    removeTempFile,
    validateUploadedFileSignature,
} from "../../middleware/multer.middleware.js";
import { getPayableInvoiceFilter, isInvoicePayable } from "../../utils/invoiceLifecycle.js";
import {
    assertValidObjectId,
    computeUpdatedBalance,
    parseInvoiceIdList,
    parseMonetaryAmount,
    sumAmounts,
} from "../../utils/validation.js";

const ALLOWED_PAYMENT_METHODS = new Set(["Cash", "UPI", "Cheque", "NetBanking"]);

const hasUnknownCommitResultLabel = (error: unknown): boolean => {
    if (typeof error !== "object" || error === null) return false;
    const maybeMongoError = error as {
        hasErrorLabel?: (label: string) => boolean;
        errorLabels?: string[];
    };
    if (typeof maybeMongoError.hasErrorLabel === "function") {
        return maybeMongoError.hasErrorLabel("UnknownTransactionCommitResult");
    }
    return (
        Array.isArray(maybeMongoError.errorLabels) &&
        maybeMongoError.errorLabels.includes("UnknownTransactionCommitResult")
    );
};

const cleanupOrphanedS3Object = async (s3Key: string) => {
    try {
        await deleteFileFromS3(s3Key);
    } catch (cleanupError) {
        console.error(
            `Failed to delete orphaned payment proof from S3 (key=${s3Key}):`,
            cleanupError
        );
    }
};

/**
 * Decides whether it is safe to delete an uploaded proof S3 object after a
 * payment error. Never deletes if the transaction may have committed.
 */
const reconcileProofUploadAfterFailure = async (params: {
    userId: string;
    s3Key: string;
    error: unknown;
    commitUncertain: boolean;
}) => {
    const { userId, s3Key, error, commitUncertain } = params;

    if (commitUncertain || hasUnknownCommitResultLabel(error)) {
        try {
            const committedPayment = await PaymentModel.findOne({
                user_id: userId,
                proof_image_url: s3Key,
            }).select("_id");

            if (committedPayment) {
                console.warn(
                    `Payment commit outcome was uncertain but payment ${committedPayment._id} exists; preserving S3 key=${s3Key}`
                );
                return;
            }
        } catch (lookupError) {
            // Reconciling lookup failed — preserve object for deferred reconciliation.
            console.error(
                `Unable to verify commit outcome for payment proof (key=${s3Key}); preserving object for deferred reconciliation:`,
                lookupError
            );
            return;
        }

        // Even if the lookup returned null immediately, an ambiguous commit may
        // still become visible on a primary/secondary; preserve for deferred sweep.
        console.error(
            `Uncertain transaction commit outcome for payment proof (key=${s3Key}); preserving object for deferred reconciliation`
        );
        return;
    }

    await cleanupOrphanedS3Object(s3Key);
};

export const SavePayment = async (req: Request, res: Response, next: NextFunction) => {
    const proofImage = req.file;
    let uploadedS3Key: string | null = null;
    let transactionCommitted = false;
    let commitUncertain = false;
    let session: mongoose.ClientSession | null = null;

    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }
        const userIdStr = String(userId);

        const supplierId = assertValidObjectId(req.body.supplier_id, "supplier_id");
        const method = typeof req.body.method === "string" ? req.body.method.trim() : "";
        if (!ALLOWED_PAYMENT_METHODS.has(method)) {
            throw new ApiError(
                400,
                "Invalid payment method. Allowed methods: Cash, UPI, Cheque, NetBanking"
            );
        }

        const invoiceIds = parseInvoiceIdList(req.body.invoice_ids);

        if (!proofImage || !proofImage.path || !proofImage.mimetype) {
            throw new ApiError(400, "No valid file uploaded");
        }

        await validateUploadedFileSignature(
            proofImage.path,
            proofImage.mimetype,
            PAYMENT_PROOF_ALLOWED_MIME_TYPES
        );

        // Pre-flight validation before uploading to S3 so obviously invalid
        // requests never create orphaned S3 objects.
        const preflightSupplier = await SupplierModel.findOne({
            _id: supplierId,
            user_id: userId,
        });
        if (!preflightSupplier) {
            throw new ApiError(404, "Supplier not found");
        }

        const preflightInvoices = await InvoiceModel.find({
            _id: { $in: invoiceIds },
            user_id: userId,
        });

        if (preflightInvoices.length !== invoiceIds.length) {
            throw new ApiError(404, "One or more invoices were not found");
        }

        for (const inv of preflightInvoices) {
            if (String(inv.supplier_id || "") !== supplierId) {
                throw new ApiError(
                    400,
                    "All selected invoices must belong to the selected supplier"
                );
            }
            if (!isInvoicePayable(inv)) {
                throw new ApiError(
                    409,
                    "All selected invoices must be verified and unpaid before settlement"
                );
            }
            parseMonetaryAmount(inv.total_amount, { fieldName: "total_amount", allowZero: true });
        }

        // External S3 upload intentionally occurs OUTSIDE the retryable MongoDB
        // transaction callback.
        const s3Key = buildUserScopedS3Key(userIdStr, "payments", proofImage.mimetype);
        const fileBuffer = await fs.promises.readFile(proofImage.path);
        await uploadFileToS3(fileBuffer, s3Key, proofImage.mimetype);
        uploadedS3Key = s3Key;

        const paymentDate = new Date();
        let createdPaymentId = "";
        let numericAmount = 0;

        const txSession = await mongoose.startSession();
        session = txSession;

        await txSession.withTransaction(async () => {
            const supplier = await SupplierModel.findOne({
                _id: supplierId,
                user_id: userId,
            }).session(txSession);
            if (!supplier) {
                throw new ApiError(404, "Supplier not found");
            }

            const invoices = await InvoiceModel.find({
                _id: { $in: invoiceIds },
                user_id: userId,
            }).session(txSession);

            if (invoices.length !== invoiceIds.length) {
                throw new ApiError(404, "One or more invoices were not found");
            }

            for (const inv of invoices) {
                if (String(inv.supplier_id || "") !== supplierId) {
                    throw new ApiError(
                        400,
                        "All selected invoices must belong to the selected supplier"
                    );
                }
                if (!isInvoicePayable(inv)) {
                    throw new ApiError(
                        409,
                        "All selected invoices must be verified and unpaid before settlement"
                    );
                }
            }

            numericAmount = sumAmounts(
                invoices.map((inv) =>
                    parseMonetaryAmount(inv.total_amount, {
                        fieldName: "total_amount",
                        allowZero: true,
                    })
                ),
                "payment amount"
            );

            const [payment] = await PaymentModel.create(
                [
                    {
                        user_id: userId,
                        supplier_id: supplierId,
                        amount: numericAmount,
                        date: paymentDate,
                        method,
                        proof_image_url: s3Key,
                        invoice_ids: invoiceIds,
                    },
                ],
                { session: txSession }
            );

            createdPaymentId = String(payment._id);

            // Persist both authoritative lifecycle fields when settling new or legacy invoices.
            const updateResult = await InvoiceModel.updateMany(
                {
                    _id: { $in: invoiceIds },
                    user_id: userId,
                    supplier_id: supplierId,
                    ...getPayableInvoiceFilter(),
                },
                {
                    $set: {
                        ocr_status: "VERIFIED",
                        payment_status: "PAID",
                        status: "paid",
                        payment_id: payment._id,
                    },
                },
                { session: txSession }
            );

            if (updateResult.modifiedCount !== invoiceIds.length) {
                throw new ApiError(
                    409,
                    "One or more invoices were modified concurrently and cannot be settled"
                );
            }

            const nextBalance = computeUpdatedBalance(
                Number(supplier.total_due || 0),
                -numericAmount
            );
            const supplierUpdate = await SupplierModel.updateOne(
                { _id: supplierId, user_id: userId },
                { $set: { total_due: nextBalance } },
                { session: txSession }
            );

            if (supplierUpdate.matchedCount !== 1) {
                throw new ApiError(404, "Supplier not found");
            }
        });

        transactionCommitted = true;

        return res.status(200).json(
            new ApiResponse(
                {
                    _id: createdPaymentId,
                    payment_id: createdPaymentId,
                    user_id: userId,
                    supplier_id: supplierId,
                    amount: numericAmount,
                    paymentDate,
                    method,
                    secureFileName: s3Key,
                    parsedInvoiceIds: invoiceIds,
                },
                "Payment Added Successfully"
            )
        );
    } catch (error) {
        if (hasUnknownCommitResultLabel(error)) {
            commitUncertain = true;
        }
        if (uploadedS3Key && !transactionCommitted) {
            await reconcileProofUploadAfterFailure({
                userId: String(req.user?._id || ""),
                s3Key: uploadedS3Key,
                error,
                commitUncertain,
            });
        }
        next(error);
    } finally {
        if (session) {
            await session.endSession();
        }
        await removeTempFile(proofImage?.path);
    }
};

export const GetPaymentsData = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const payment = await PaymentModel.find({ user_id: userId });

        return res.status(200).json(new ApiResponse({ payment }, "Data Fetched Successfully"));
    } catch (error) {
        next(error);
    }
};

export const GetSinglePayment = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const paymentId = assertValidObjectId(req.params.id, "payment_id");

        const payment = await PaymentModel.findOne({ _id: paymentId, user_id: userId });
        if (!payment) {
            throw new ApiError(404, "Payment Not Found");
        }

        const invoices = await InvoiceModel.find({
            payment_id: payment._id,
            user_id: userId,
        }).populate({ path: "supplier_id", match: { user_id: userId } });

        return res
            .status(200)
            .json(
                new ApiResponse(
                    { payment, invoices },
                    "Payment and Invoice Data Fetched Successfully"
                )
            );
    } catch (error) {
        next(error);
    }
};

export const GetPaymentById = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const paymentId = assertValidObjectId(req.params.payment_id, "payment_id");

        const payment = await PaymentModel.findOne({ _id: paymentId, user_id: userId });
        if (!payment) {
            throw new ApiError(404, "Payment Not Found");
        }

        let fileUrl: string | null = null;
        if (payment.proof_image_url) {
            const proofKey = payment.proof_image_url.toString();
            const allowedPrefix = `users/${String(userId)}/payments/`;
            if (
                proofKey.includes("..") ||
                proofKey.includes("\\") ||
                proofKey.includes("\0") ||
                !proofKey.startsWith(allowedPrefix) ||
                proofKey.length <= allowedPrefix.length
            ) {
                throw new ApiError(403, "Access to the specified payment proof is forbidden");
            }
            fileUrl = await getFileViewUrl(proofKey);
        }

        const invoices = await InvoiceModel.find({
            _id: { $in: payment.invoice_ids },
            user_id: userId,
        });

        return res
            .status(200)
            .json(new ApiResponse({ fileUrl, payment, invoices }, "Payment Fetched Successfully"));
    } catch (error) {
        next(error);
    }
};
