import { ApiError } from "../../utils/ApiError.js";
import { NextFunction, Request, Response } from "express";
import crypto from "crypto";
import fs from "fs";
import mongoose from "mongoose";
import {
    buildUserScopedS3Key,
    getFileViewUrl,
    uploadFileToS3,
} from "../../utils/AWS_S3.js";
import { ApiResponse } from "../../utils/ApiResponse.js";
import { SupplierModel } from "../../models/Supplier/index.js";
import { InvoiceModel } from "../../models/Invoice/index.js";
import { PaymentModel } from "../../models/Payment/index.js";
import { UserModel } from "../../models/User/index.js";
import { getQueueDiagnostics } from "../../queues/invoice.queue.js";
import { tryEnqueueInvoiceJob } from "../../services/invoiceEnqueue.service.js";
import {
    INVOICE_ALLOWED_MIME_TYPES,
    removeTempFile,
    validateUploadedFileSignature,
} from "../../middleware/multer.middleware.js";
import {
    detectLifecycleConflict,
    getInvoiceQueryByStatus,
    getNeedsReviewInvoiceFilter,
    getPayableInvoiceFilter,
    getProcessingInvoiceFilter,
    getVerifiedOrPaidInvoiceFilter,
    resolveInvoiceLifecycle,
} from "../../utils/invoiceLifecycle.js";
import { resolveDueDateForVerification } from "../../utils/dueDate.js";
import {
    assertValidObjectId,
    computeUpdatedBalance,
    isDuplicateKeyError,
    MAX_INVOICE_NUMBER_LENGTH,
    MAX_INVOICE_URL_LENGTH,
    MAX_MERCHANT_LENGTH,
    parseMonetaryAmount,
    parseOptionalString,
    parseRequiredDate,
    parseRequiredString,
    sumAmounts,
    toPaise,
} from "../../utils/validation.js";

const MAX_TRANSACTION_RETRIES = 5;

const isTransientTransactionError = (error: unknown): boolean => {
    if (typeof error !== "object" || error === null) return false;
    const maybeMongoError = error as {
        hasErrorLabel?: (label: string) => boolean;
        errorLabels?: string[];
    };
    if (typeof maybeMongoError.hasErrorLabel === "function") {
        return maybeMongoError.hasErrorLabel("TransientTransactionError");
    }
    return (
        Array.isArray(maybeMongoError.errorLabels) &&
        maybeMongoError.errorLabels.includes("TransientTransactionError")
    );
};

/**
 * Runs a MongoDB transaction with bounded retries when a duplicate-key error
 * (e.g. concurrent upsert of a new supplier) or transient transaction error
 * aborts the transaction. Never attempts recovery queries on an aborted session.
 */
export const runWithTransactionRetry = async (
    work: (session: mongoose.ClientSession) => Promise<void>,
    maxRetries = MAX_TRANSACTION_RETRIES
): Promise<void> => {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                await work(session);
            });
            return;
        } catch (error) {
            const shouldRetry =
                attempt < maxRetries &&
                (isDuplicateKeyError(error) || isTransientTransactionError(error));
            if (!shouldRetry) {
                throw error;
            }
        } finally {
            await session.endSession();
        }
    }
};

const findOrCreateSupplierInSession = async (
    userId: string,
    supplierName: string,
    session: mongoose.ClientSession
) => {
    const existing = await SupplierModel.findOne({
        user_id: userId,
        supplier_name: supplierName,
    }).session(session);
    if (existing) {
        return existing;
    }

    // Do NOT catch E11000 inside the transaction — let it abort and trigger
    // a clean full-transaction retry via `runWithTransactionRetry`.
    const [created] = await SupplierModel.create(
        [
            {
                user_id: userId,
                supplier_name: supplierName,
                total_due: 0,
            },
        ],
        { session }
    );
    return created;
};

const isSameDate = (a?: Date | null, b?: Date | null): boolean => {
    if (!a || !b) return false;
    return a.getTime() === b.getTime();
};

const isAuthorizedInvoiceS3Key = (key: string, userId: string): boolean => {
    if (!key || key.includes("..") || key.includes("\\") || key.includes("\0")) {
        return false;
    }
    const allowedPrefix = `users/${userId}/invoices/`;
    return key.startsWith(allowedPrefix) && key.length > allowedPrefix.length;
};

const assertSafeStoredInvoiceKeyForPresign = (key: string, userId: string): void => {
    if (!isAuthorizedInvoiceS3Key(key, userId)) {
        throw new ApiError(403, "Access to the specified invoice file is forbidden");
    }
};

interface VerificationFields {
    hasMerchantInput: boolean;
    hasTotalInput: boolean;
    hasDateInput: boolean;
    hasInvoiceNumberInput: boolean;
    hasDueDateInput?: boolean;
    submittedMerchant?: string;
    submittedTotal?: number;
    submittedDate?: Date;
    submittedDueDate?: unknown;
    submittedInvoiceNumber?: string;
}

const verifyInvoiceRecordAtomic = async (params: {
    userId: string;
    invoiceId: string;
    fields: VerificationFields;
}): Promise<{ invoice: unknown; alreadyVerified: boolean }> => {
    const { userId, invoiceId, fields } = params;
    let resultInvoice: unknown;
    let alreadyVerified = false;

    await runWithTransactionRetry(async (session) => {
        // Reset outputs on retry
        resultInvoice = undefined;
        alreadyVerified = false;

        const invoice = await InvoiceModel.findOne({
            _id: invoiceId,
            user_id: userId,
        }).session(session);
        if (!invoice) {
            throw new ApiError(404, "Invoice not found");
        }

        const merchant =
            fields.submittedMerchant !== undefined
                ? fields.submittedMerchant
                : parseRequiredString(invoice.merchant, "merchant", MAX_MERCHANT_LENGTH);
        const totalAmount =
            fields.submittedTotal !== undefined
                ? fields.submittedTotal
                : parseMonetaryAmount(invoice.total_amount, {
                      fieldName: "total",
                      allowZero: true,
                  });
        const invoiceDate =
            fields.submittedDate !== undefined
                ? fields.submittedDate
                : parseRequiredDate(invoice.invoice_date, "date");
        const invoiceNumber = fields.hasInvoiceNumberInput
            ? fields.submittedInvoiceNumber
            : parseOptionalString(
                  invoice.invoice_number,
                  "invoice_number",
                  MAX_INVOICE_NUMBER_LENGTH
              );

        const conflictReason = detectLifecycleConflict(invoice);
        if (conflictReason) {
            throw new ApiError(409, `Invoice has a conflicting lifecycle state: ${conflictReason}`);
        }

        const lifecycle = resolveInvoiceLifecycle(invoice);

        if (lifecycle.ocr_status === "VERIFIED") {
            const sameMerchant = (invoice.merchant || "").trim() === merchant;
            const sameAmount =
                invoice.total_amount !== undefined &&
                invoice.total_amount !== null &&
                toPaise(Number(invoice.total_amount)) === toPaise(totalAmount);
            const sameDate = isSameDate(invoice.invoice_date, invoiceDate);
            const sameInvoiceNumber =
                (invoice.invoice_number || undefined) === (invoiceNumber || undefined);

            if (sameMerchant && sameAmount && sameDate && sameInvoiceNumber) {
                resultInvoice = invoice;
                alreadyVerified = true;
                return;
            }

            throw new ApiError(409, "Invoice is already verified with different details");
        }

        if (lifecycle.ocr_status !== "NEEDS_REVIEW") {
            throw new ApiError(409, "Only invoices awaiting review can be verified");
        }

        const user = await UserModel.findById(userId).select("bill_expiry_days").session(session);
        const dueDate = resolveDueDateForVerification(
            invoiceDate,
            fields.hasDueDateInput ? fields.submittedDueDate : undefined,
            user?.bill_expiry_days
        );

        const supplier = await findOrCreateSupplierInSession(userId, merchant, session);

        const updatedInvoice = await InvoiceModel.findOneAndUpdate(
            {
                _id: invoiceId,
                user_id: userId,
                ledger_applied: { $ne: true },
                ...getNeedsReviewInvoiceFilter(),
            },
            {
                $set: {
                    supplier_id: supplier._id,
                    merchant,
                    invoice_number: invoiceNumber,
                    invoice_date: invoiceDate,
                    due_date: dueDate,
                    total_amount: totalAmount,
                    ocr_status: "VERIFIED",
                    payment_status: "UNPAID",
                    status: "VERIFIED",
                    enqueue_state: "NOT_REQUIRED",
                    ledger_applied: true,
                },
                $unset: {
                    processing_error: "",
                    failure_code: "",
                },
            },
            { new: true, session }
        );

        if (!updatedInvoice) {
            throw new ApiError(409, "Invoice state changed concurrently; cannot verify");
        }

        const nextBalance = computeUpdatedBalance(Number(supplier.total_due || 0), totalAmount);
        const supplierUpdate = await SupplierModel.updateOne(
            { _id: supplier._id, user_id: userId },
            { $set: { total_due: nextBalance } },
            { session }
        );

        if (supplierUpdate.matchedCount !== 1) {
            throw new ApiError(500, "Failed to update supplier ledger balance");
        }

        resultInvoice = updatedInvoice;
    });

    return { invoice: resultInvoice, alreadyVerified };
};

/**
 * Accepts an invoice image upload. Returns `202 Accepted` ONLY after both:
 * 1. The image is stored in the authenticated user's private S3 invoice namespace.
 * 2. The MongoDB invoice document and durable `enqueue_state: "PENDING"` intent are persisted.
 *
 * A bounded best-effort enqueue is then attempted; if Redis is temporarily down,
 * the upload stays durably queued in MongoDB for background reconciliation.
 */
export const createInvoice = async (req: Request, res: Response, next: NextFunction) => {
    const file = req.file;
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        if (!file || !file.path || !file.mimetype) {
            throw new ApiError(400, "No valid file uploaded");
        }

        await validateUploadedFileSignature(file.path, file.mimetype, INVOICE_ALLOWED_MIME_TYPES);

        const secureFileName = buildUserScopedS3Key(String(userId), "invoices", file.mimetype);
        const fileBuffer = await fs.promises.readFile(file.path);
        await uploadFileToS3(fileBuffer, secureFileName, file.mimetype);

        const generation = 1;
        const invoice = await InvoiceModel.create({
            user_id: userId,
            image_url: secureFileName,
            status: "PROCESSING",
            ocr_status: "PROCESSING",
            payment_status: "NOT_APPLICABLE",
            ledger_applied: false,
            processing_generation: generation,
            enqueue_state: "PENDING",
            enqueue_attempts: 0,
            ocr_attempts: 0,
        });

        const enqueueResult = await tryEnqueueInvoiceJob({
            invoiceId: invoice._id.toString(),
            generation,
        });

        return res.status(202).json(
            new ApiResponse(
                {
                    invoiceId: invoice._id,
                    status: "PROCESSING",
                    ocr_status: "PROCESSING",
                    payment_status: "NOT_APPLICABLE",
                    processing_generation: generation,
                    enqueue_state: enqueueResult.enqueued ? "ENQUEUED" : "PENDING",
                },
                enqueueResult.enqueued
                    ? "Invoice accepted for processing"
                    : "Invoice accepted and queued for background dispatch",
                202
            )
        );
    } catch (error) {
        next(error);
    } finally {
        await removeTempFile(file?.path);
    }
};

/**
 * Legacy endpoint retained for backward compatibility without allowing arbitrary
 * S3 key injection or duplicate financial records.
 *
 * Resolves `invoice_url` strictly to an existing authenticated user's invoice
 * upload record under `users/<userId>/invoices/` and delegates verification to
 * the atomic `verifyInvoiceRecordAtomic` operation.
 */
export const saveInvoiceData = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const userIdStr = String(userId);
        const supplierName = parseRequiredString(
            req.body.supplier_name,
            "supplier_name",
            MAX_MERCHANT_LENGTH
        );
        const invoiceNumber = parseRequiredString(
            req.body.invoice_number,
            "invoice_number",
            MAX_INVOICE_NUMBER_LENGTH
        );
        const invoiceDate = parseRequiredDate(req.body.invoice_date, "invoice_date");
        const amount = parseMonetaryAmount(req.body.total_amount, {
            fieldName: "total_amount",
            allowZero: true,
        });
        const invoiceUrl = parseRequiredString(
            req.body.invoice_url,
            "invoice_url",
            MAX_INVOICE_URL_LENGTH
        );

        // Strictly allow only the authenticated user's own invoice upload namespace.
        if (!isAuthorizedInvoiceS3Key(invoiceUrl, userIdStr)) {
            throw new ApiError(403, "Access to the specified invoice file is forbidden");
        }

        const existingUpload = await InvoiceModel.findOne({
            user_id: userId,
            image_url: invoiceUrl,
        });

        if (!existingUpload) {
            throw new ApiError(
                404,
                "Referenced invoice upload was not found for the authenticated user"
            );
        }

        const { invoice, alreadyVerified } = await verifyInvoiceRecordAtomic({
            userId: userIdStr,
            invoiceId: String(existingUpload._id),
            fields: {
                hasMerchantInput: true,
                hasTotalInput: true,
                hasDateInput: true,
                hasInvoiceNumberInput: true,
                submittedMerchant: supplierName,
                submittedTotal: amount,
                submittedDate: invoiceDate,
                submittedInvoiceNumber: invoiceNumber,
            },
        });

        const statusCode = alreadyVerified ? 200 : 201;
        const message = alreadyVerified
            ? "Invoice already saved"
            : "Invoice Saved Successfully";

        return res.status(statusCode).json(new ApiResponse(invoice, message, statusCode));
    } catch (error) {
        next(error);
    }
};

/**
 * Human-in-the-loop approval. Runs inside a MongoDB transaction with conditional
 * state transition, bounded retry on duplicate-key/transient errors, and
 * exact integer-paise supplier balance update.
 */
export const verifyInvoice = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) throw new ApiError(401, "User not found");

        const id = assertValidObjectId(req.params.id, "invoice id");

        const hasMerchantInput =
            req.body.merchant !== undefined || req.body.supplier_name !== undefined;
        const hasTotalInput =
            req.body.total !== undefined || req.body.total_amount !== undefined;
        const hasDateInput =
            req.body.date !== undefined || req.body.invoice_date !== undefined;
        const hasInvoiceNumberInput = req.body.invoice_number !== undefined;
        const hasDueDateInput = req.body.due_date !== undefined;

        const submittedMerchant = hasMerchantInput
            ? parseRequiredString(
                  req.body.merchant ?? req.body.supplier_name,
                  "merchant",
                  MAX_MERCHANT_LENGTH
              )
            : undefined;
        const submittedTotal = hasTotalInput
            ? parseMonetaryAmount(req.body.total ?? req.body.total_amount, {
                  fieldName: "total",
                  allowZero: true,
              })
            : undefined;
        const submittedDate = hasDateInput
            ? parseRequiredDate(req.body.date ?? req.body.invoice_date, "date")
            : undefined;
        const submittedInvoiceNumber = hasInvoiceNumberInput
            ? parseOptionalString(
                  req.body.invoice_number,
                  "invoice_number",
                  MAX_INVOICE_NUMBER_LENGTH
              )
            : undefined;

        const { invoice, alreadyVerified } = await verifyInvoiceRecordAtomic({
            userId: String(userId),
            invoiceId: id,
            fields: {
                hasMerchantInput,
                hasTotalInput,
                hasDateInput,
                hasInvoiceNumberInput,
                hasDueDateInput,
                submittedMerchant,
                submittedTotal,
                submittedDate,
                submittedDueDate: req.body.due_date,
                submittedInvoiceNumber,
            },
        });

        const message = alreadyVerified
            ? "Invoice already verified"
            : "Invoice verified and ledger updated";

        return res.status(200).json(new ApiResponse(invoice, message));
    } catch (error) {
        next(error);
    }
};

export const getOutstandingAndPaidAmount = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const user_id = req.user?._id;
        if (!user_id) {
            throw new ApiError(401, "User not found");
        }

        // The review client asks for /invoices?status=NEEDS_REVIEW. Keep the
        // existing summary response intact when no status is supplied.
        const requestedStatus =
            typeof req.query.status === "string" ? req.query.status.trim() : "";
        if (requestedStatus) {
            const statusFilter = getInvoiceQueryByStatus(requestedStatus);
            const invoices = await InvoiceModel.find({ user_id, ...statusFilter }).sort({
                createdAt: 1,
            });
            const invoicesWithFileUrls = await Promise.all(
                invoices.map(async (invoice) => {
                    const userIdStr = String(user_id);
                    const fileUrl = isAuthorizedInvoiceS3Key(invoice.image_url, userIdStr)
                        ? await getFileViewUrl(invoice.image_url)
                        : null;
                    return {
                        ...invoice.toObject(),
                        fileUrl,
                    };
                })
            );

            return res.status(200).json(new ApiResponse(invoicesWithFileUrls, "Invoices fetched"));
        }

        const payableInvoices = await InvoiceModel.find({
            user_id,
            ...getPayableInvoiceFilter(),
        });

        const currentDate = new Date();
        const startOfMonth = new Date(currentDate.getFullYear(), currentDate.getMonth(), 1);

        const paymentsThisMonth = await PaymentModel.find({
            user_id,
            date: { $gte: startOfMonth },
        });

        const amountPaidThisMonth = sumAmounts(
            paymentsThisMonth.map((payment) => Number(payment.amount || 0)),
            "amountPaidThisMonth"
        );

        const totalOutstandingAmount = sumAmounts(
            payableInvoices.map((invoice) => Number(invoice.total_amount || 0)),
            "totalOutstandingAmount"
        );

        const message = payableInvoices.length === 0 ? "No invoices found" : "Data Fetched";
        return res.status(200).json(
            new ApiResponse(
                {
                    totalOutstandingAmount,
                    amountPaidThisMonth,
                },
                message
            )
        );
    } catch (error) {
        next(error);
    }
};

export const getSupplierInvoice = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const supplierId = assertValidObjectId(req.params.supplier_id, "supplier_id");

        const supplier = await SupplierModel.findOne({ _id: supplierId, user_id: userId });
        if (!supplier) {
            throw new ApiError(404, "Supplier not found");
        }

        // Return only verified (unpaid/paid) and historically approved/paid invoices.
        // PROCESSING, NEEDS_REVIEW, and FAILED invoices must never appear in this list.
        const supplierInvoices = await InvoiceModel.find({
            supplier_id: supplierId,
            user_id: userId,
            ...getVerifiedOrPaidInvoiceFilter(),
        });

        return res.status(200).json(new ApiResponse(supplierInvoices, "Data Fetched"));
    } catch (error) {
        next(error);
    }
};

export const getInvoice = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const invoiceId = assertValidObjectId(req.params.invoice_id, "invoice_id");

        const invoicedata = await InvoiceModel.findOne({ _id: invoiceId, user_id: userId });
        if (!invoicedata) {
            throw new ApiError(404, "Invoice not found");
        }

        assertSafeStoredInvoiceKeyForPresign(invoicedata.image_url, String(userId));
        const fileUrl = await getFileViewUrl(invoicedata.image_url);

        return res.status(200).json(new ApiResponse({ fileUrl, invoicedata }, "Data Fetched"));
    } catch (error) {
        next(error);
    }
};

/**
 * Transitions an eligible FAILED invoice back to PROCESSING with an incremented
 * `processing_generation`, preventing concurrent retries and stale job overwrites.
 * Optionally accepts a replacement invoice image file for retakes.
 */
export const retryInvoice = async (req: Request, res: Response, next: NextFunction) => {
    const file = req.file;
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const invoiceId = assertValidObjectId(req.params.id, "invoice id");

        const existing = await InvoiceModel.findOne({ _id: invoiceId, user_id: userId });
        if (!existing) {
            throw new ApiError(404, "Invoice not found");
        }

        if (detectLifecycleConflict(existing)) {
            throw new ApiError(409, "Invoice has a conflicting lifecycle state and cannot be retried");
        }

        if (
            existing.ledger_applied ||
            existing.payment_id ||
            resolveInvoiceLifecycle(existing).ocr_status !== "FAILED"
        ) {
            throw new ApiError(409, "Only failed invoices can be retried");
        }

        let replacementKey: string | undefined;
        if (file) {
            if (!file.path || !file.mimetype) {
                throw new ApiError(400, "No valid replacement file uploaded");
            }
            await validateUploadedFileSignature(
                file.path,
                file.mimetype,
                INVOICE_ALLOWED_MIME_TYPES
            );
            replacementKey = buildUserScopedS3Key(String(userId), "invoices", file.mimetype);
            const buffer = await fs.promises.readFile(file.path);
            await uploadFileToS3(buffer, replacementKey, file.mimetype);
        }

        const previousGeneration = existing.processing_generation;
        const nextGeneration = (previousGeneration ?? 1) + 1;

        const updateSet: Record<string, unknown> = {
            status: "PROCESSING",
            ocr_status: "PROCESSING",
            payment_status: "NOT_APPLICABLE",
            enqueue_state: "PENDING",
            enqueue_claimed_until: null,
            enqueue_claim_id: null,
            ocr_claim_id: null,
            ocr_claimed_until: null,
            processing_generation: nextGeneration,
        };
        if (replacementKey) {
            updateSet.image_url = replacementKey;
        }

        const generationMatch =
            previousGeneration === undefined || previousGeneration === null
                ? {
                      $or: [
                          { processing_generation: { $exists: false } },
                          { processing_generation: null },
                      ],
                  }
                : { processing_generation: previousGeneration };

        const retried = await InvoiceModel.findOneAndUpdate(
            {
                $and: [
                    { _id: invoiceId },
                    { user_id: userId },
                    { ledger_applied: { $ne: true } },
                    { payment_id: null },
                    generationMatch,
                    {
                        $or: [
                            { ocr_status: "FAILED", payment_status: "NOT_APPLICABLE", status: "FAILED" },
                            {
                                $and: [
                                    { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                                    { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                                    { status: "FAILED" },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                $set: updateSet,
                $unset: {
                    processing_error: "",
                    failure_code: "",
                    enqueue_last_error: "",
                    ocr_started_at: "",
                    ocr_completed_at: "",
                    ocr_duration_ms: "",
                    enqueued_at: "",
                },
            },
            { new: true }
        );

        if (!retried) {
            throw new ApiError(409, "Invoice state changed concurrently; cannot retry");
        }

        const generation = retried.processing_generation ?? 1;
        const enqueueResult = await tryEnqueueInvoiceJob({
            invoiceId: String(retried._id),
            generation,
        });

        return res.status(202).json(
            new ApiResponse(
                {
                    invoiceId: retried._id,
                    status: retried.status,
                    ocr_status: retried.ocr_status,
                    payment_status: retried.payment_status,
                    processing_generation: generation,
                    enqueue_state: enqueueResult.enqueued ? "ENQUEUED" : "PENDING",
                },
                enqueueResult.enqueued
                    ? "Invoice retry accepted for processing"
                    : "Invoice retry accepted and queued for background dispatch",
                202
            )
        );
    } catch (error) {
        next(error);
    } finally {
        await removeTempFile(file?.path);
    }
};

/**
 * Transitions a FAILED invoice into NEEDS_REVIEW so the user can enter fields
 * manually and complete approval via the existing atomic `/verify` endpoint.
 */
export const moveInvoiceToManualReview = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const invoiceId = assertValidObjectId(req.params.id, "invoice id");

        const existing = await InvoiceModel.findOne({ _id: invoiceId, user_id: userId });
        if (!existing) {
            throw new ApiError(404, "Invoice not found");
        }

        if (detectLifecycleConflict(existing)) {
            throw new ApiError(
                409,
                "Invoice has a conflicting lifecycle state and cannot move to manual review"
            );
        }

        const updated = await InvoiceModel.findOneAndUpdate(
            {
                _id: invoiceId,
                user_id: userId,
                ledger_applied: { $ne: true },
                payment_id: null,
                $or: [
                    { ocr_status: "FAILED", payment_status: "NOT_APPLICABLE", status: "FAILED" },
                    {
                        $and: [
                            { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                            { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                            { status: "FAILED" },
                        ],
                    },
                ],
            },
            {
                $set: {
                    status: "NEEDS_REVIEW",
                    ocr_status: "NEEDS_REVIEW",
                    payment_status: "NOT_APPLICABLE",
                    enqueue_state: "NOT_REQUIRED",
                },
                $unset: {
                    processing_error: "",
                    failure_code: "",
                },
            },
            { new: true }
        );

        if (!updated) {
            throw new ApiError(409, "Only failed invoices can be moved to manual review");
        }

        return res
            .status(200)
            .json(new ApiResponse(updated, "Invoice moved to manual review"));
    } catch (error) {
        next(error);
    }
};

/**
 * Returns strictly verified unpaid invoices with an explicit independent `due_date`.
 * Paid, unverified, and historical invoices without `due_date` are conservatively excluded.
 */
export const getEligibleReminders = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?._id;
        if (!userId) {
            throw new ApiError(401, "User not found");
        }

        const invoices = await InvoiceModel.find({
            user_id: userId,
            ...getPayableInvoiceFilter(),
            due_date: { $type: "date" },
        })
            .select("_id supplier_id merchant invoice_number invoice_date due_date total_amount ocr_status payment_status status")
            .sort({ due_date: 1 });

        return res
            .status(200)
            .json(new ApiResponse(invoices, "Reminder-eligible invoices fetched"));
    } catch (error) {
        next(error);
    }
};

/**
 * Protected operational diagnostics endpoint. Fails closed when OPS_ADMIN_TOKEN
 * is not configured and uses timing-safe header comparison.
 */
export const getInvoiceOpsStatus = async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (!req.user?._id) {
            throw new ApiError(401, "User not found");
        }

        const configuredOpsToken = (process.env.OPS_ADMIN_TOKEN || "").trim();
        if (!configuredOpsToken) {
            throw new ApiError(503, "Operational diagnostics endpoint is not configured");
        }

        const providedToken = (req.header("x-ops-token") || "").trim();
        const expectedBuf = Buffer.from(configuredOpsToken, "utf8");
        const providedBuf = Buffer.from(providedToken, "utf8");
        if (
            expectedBuf.length !== providedBuf.length ||
            !crypto.timingSafeEqual(expectedBuf, providedBuf)
        ) {
            throw new ApiError(403, "Operational access forbidden");
        }

        const [queue, pendingEnqueueCount, processingCount, failedCount] = await Promise.all([
            getQueueDiagnostics(),
            InvoiceModel.countDocuments({
                enqueue_state: "PENDING",
                ...getProcessingInvoiceFilter(),
            }),
            InvoiceModel.countDocuments(getProcessingInvoiceFilter()),
            InvoiceModel.countDocuments({
                $or: [
                    { ocr_status: "FAILED" },
                    { ocr_status: { $exists: false }, status: "FAILED" },
                ],
            }),
        ]);

        return res.status(200).json(
            new ApiResponse(
                {
                    queue,
                    invoices: {
                        pendingEnqueueCount,
                        processingCount,
                        failedCount,
                    },
                    workerMetrics: {
                        available: false,
                        reason: "Process-local worker metrics are not shared across API and worker processes",
                    },
                },
                "Operational status fetched"
            )
        );
    } catch (error) {
        next(error);
    }
};
