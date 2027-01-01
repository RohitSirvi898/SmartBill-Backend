import { assertRuntimeEnv } from "../config/env.js";
import crypto from "crypto";
import { UnrecoverableError, Worker } from "bullmq";
import connectDB from "../db/index.js";
import { InvoiceModel } from "../models/Invoice/index.js";
import { notificationService } from "../services/notification.service.js";
import {
    INVOICE_QUEUE_NAME,
    INVOICE_QUEUE_RATE_LIMIT,
    type InvoiceJobData,
    closeInvoiceQueue,
    workerRedisConnection,
} from "../queues/invoice.queue.js";
import {
    OcrExtractionError,
    extractedInvoiceData,
} from "../utils/gemini.js";
import { UserModel } from "../models/User/index.js";
import {
    detectLifecycleConflict,
    getProcessingInvoiceFilter,
    resolveInvoiceLifecycle,
} from "../utils/invoiceLifecycle.js";
import { getInvoiceObjectBuffer } from "../utils/AWS_S3.js";
import {
    INVOICE_ALLOWED_MIME_TYPES,
    matchesFileSignature,
} from "../middleware/multer.middleware.js";
import { parseMonetaryAmount, parseRequiredDate } from "../utils/validation.js";
import {
    buildLogicalGenerationMatch,
    reconcilePendingInvoiceEnqueues,
    reconcileStuckProcessingInvoices,
    recordOcrFailure,
    recordOcrSuccess,
    recordWorkerError,
    setWorkerReady,
} from "../services/invoiceEnqueue.service.js";
import type { InvoiceFailureCode } from "../models/Invoice/types/index.js";

const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;
const DEFAULT_OCR_CLAIM_LEASE_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Normalizes a BullMQ job's generation:
 * - Missing (`undefined` / `null`) legacy jobs are ALWAYS treated as logical generation `1`,
 *   never as the invoice's current generation.
 * - Malformed values (non-integer, < 1, non-number) return `null` and are rejected.
 */
export const normalizeJobGeneration = (raw: unknown): number | null => {
    if (raw === undefined || raw === null) {
        return 1;
    }
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
        return null;
    }
    return raw;
};

const isAuthorizedInvoiceKey = (key: string, userId: string): boolean => {
    if (!key || key.includes("..") || key.includes("\\") || key.includes("\0")) {
        return false;
    }
    const prefix = `users/${userId}/invoices/`;
    return key.startsWith(prefix) && key.length > prefix.length;
};

const inferMimeFromKey = (key: string): string | undefined => {
    const lower = key.toLowerCase();
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".heic")) return "image/heic";
    if (lower.endsWith(".heif")) return "image/heif";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    return undefined;
};

const VALID_OCR_FAILURE_CODES = new Set<InvoiceFailureCode>([
    "OCR_UNREADABLE",
    "OCR_TIMEOUT",
    "OCR_RATE_LIMITED",
    "OCR_PROVIDER_ERROR",
    "S3_FETCH_FAILED",
    "INVALID_OBJECT",
    "JOB_STALLED",
    "UNKNOWN",
]);

const normalizeFailureCode = (error: unknown): InvoiceFailureCode => {
    if (error instanceof OcrExtractionError) {
        return error.code;
    }
    if (error && typeof error === "object" && "code" in error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === "string" && VALID_OCR_FAILURE_CODES.has(code as InvoiceFailureCode)) {
            return code as InvoiceFailureCode;
        }
    }
    if (error instanceof Error) {
        const msg = error.message.toLowerCase();
        if (msg.includes("exceeds maximum allowed size") || msg.includes("unsupported")) {
            return "INVALID_OBJECT";
        }
        if (msg.includes("s3") || msg.includes("nosuchkey") || msg.includes("object")) {
            return "S3_FETCH_FAILED";
        }
    }
    return "UNKNOWN";
};

const sanitizeAmount = (value: unknown): number | undefined => {
    if (value === undefined || value === null) return undefined;
    try {
        return parseMonetaryAmount(value, { fieldName: "total_amount", allowZero: true });
    } catch {
        return undefined;
    }
};

const sanitizeDate = (value: unknown): Date | undefined => {
    if (value === undefined || value === null) return undefined;
    try {
        return parseRequiredDate(value, "invoice_date");
    } catch {
        return undefined;
    }
};

const sanitizeText = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
};

/**
 * Processes an OCR invoice job with:
 * - Legacy generation-less jobs treated strictly as logical generation 1
 * - Malformed generation values rejected without touching MongoDB
 * - Atomic fenced claim (`ocr_claim_id` + lease) BEFORE S3/Gemini
 * - Distinct handling of active claim contention (throws retryable error so BullMQ retries)
 *   vs already-resolved/stale invoices (safe no-op)
 */
export const processInvoice = async (job: {
    data: InvoiceJobData;
}): Promise<{ updated: boolean; durationMs?: number; claimId?: string }> => {
    const startedAt = new Date();
    const leaseUntil = new Date(startedAt.getTime() + DEFAULT_OCR_CLAIM_LEASE_MS);
    const claimId = crypto.randomUUID();
    const { invoiceId, mimeType: jobMimeType } = job.data;

    const jobGeneration = normalizeJobGeneration(job.data.generation);
    if (jobGeneration === null) {
        return { updated: false };
    }

    const invoice = await InvoiceModel.findById(invoiceId);
    if (!invoice) {
        throw new Error(`Invoice ${invoiceId} was not found`);
    }

    // Legacy generation-less jobs (jobGeneration === 1) must NOT touch gen-2+ invoices.
    if ((invoice.processing_generation ?? 1) !== jobGeneration) {
        return { updated: false };
    }

    if (
        invoice.ledger_applied ||
        invoice.payment_id ||
        detectLifecycleConflict(invoice) ||
        resolveInvoiceLifecycle(invoice).ocr_status !== "PROCESSING"
    ) {
        return { updated: false };
    }

    const userIdStr = String(invoice.user_id);
    if (!isAuthorizedInvoiceKey(invoice.image_url, userIdStr)) {
        throw new UnrecoverableError(
            "Invoice image key is outside the authorized user invoice namespace"
        );
    }

    const claimed = await InvoiceModel.findOneAndUpdate(
        {
            $and: [
                { _id: invoiceId },
                { ledger_applied: { $ne: true } },
                { payment_id: null },
                buildLogicalGenerationMatch(jobGeneration),
                getProcessingInvoiceFilter(),
                {
                    $or: [
                        { ocr_claim_id: null },
                        { ocr_claim_id: { $exists: false } },
                        { ocr_claimed_until: { $lte: startedAt } },
                    ],
                },
            ],
        },
        {
            $set: {
                ocr_claim_id: claimId,
                ocr_claimed_until: leaseUntil,
                ocr_started_at: startedAt,
            },
            $inc: { ocr_attempts: 1 },
        },
        { new: true }
    );

    if (!claimed) {
        // Distinguish already-resolved/stale invoice from temporary active claim contention.
        const current = await InvoiceModel.findById(invoiceId).select(
            "ocr_status payment_status status processing_generation ocr_claim_id ocr_claimed_until ledger_applied payment_id"
        );
        if (
            current &&
            !current.ledger_applied &&
            !current.payment_id &&
            !detectLifecycleConflict(current) &&
            (current.processing_generation ?? 1) === jobGeneration &&
            resolveInvoiceLifecycle(current).ocr_status === "PROCESSING" &&
            current.ocr_claim_id &&
            current.ocr_claimed_until &&
            current.ocr_claimed_until.getTime() > startedAt.getTime()
        ) {
            throw new Error("OCR claim is currently held by another active worker; deferring retry");
        }
        return { updated: false };
    }

    try {
        const { buffer: imageBuffer, contentType } = await getInvoiceObjectBuffer(claimed.image_url);
        const resolvedMimeType =
            contentType || jobMimeType || inferMimeFromKey(claimed.image_url) || "image/jpeg";

        if (!(INVOICE_ALLOWED_MIME_TYPES as readonly string[]).includes(resolvedMimeType)) {
            throw new UnrecoverableError(`Unsupported invoice image type: ${resolvedMimeType}`);
        }

        if (!matchesFileSignature(imageBuffer.subarray(0, 16), resolvedMimeType)) {
            throw new UnrecoverableError("Invoice object contents do not match declared image type");
        }

        const extractedData = await extractedInvoiceData(imageBuffer, resolvedMimeType);
        const completedAt = new Date();
        const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());

        const merchant = sanitizeText(extractedData.supplier_name);
        const invoiceNumber = sanitizeText(extractedData.invoice_number);
        const invoiceDate = sanitizeDate(extractedData.invoice_date);
        const totalAmount = sanitizeAmount(extractedData.total_amount);

        const updateSet: Record<string, unknown> = {
            status: "NEEDS_REVIEW",
            ocr_status: "NEEDS_REVIEW",
            payment_status: "NOT_APPLICABLE",
            enqueue_state: "NOT_REQUIRED",
            ledger_applied: false,
            ocr_claim_id: null,
            ocr_claimed_until: null,
            extracted_at: completedAt,
            ocr_completed_at: completedAt,
            ocr_duration_ms: durationMs,
        };
        if (merchant !== undefined) updateSet.merchant = merchant;
        if (invoiceNumber !== undefined) updateSet.invoice_number = invoiceNumber;
        if (invoiceDate !== undefined) updateSet.invoice_date = invoiceDate;
        if (totalAmount !== undefined) updateSet.total_amount = totalAmount;

        const updatedInvoice = await InvoiceModel.findOneAndUpdate(
            {
                $and: [
                    { _id: invoiceId },
                    { ledger_applied: { $ne: true } },
                    { payment_id: null },
                    { ocr_claim_id: claimId },
                    buildLogicalGenerationMatch(jobGeneration),
                    getProcessingInvoiceFilter(),
                ],
            },
            {
                $set: updateSet,
                $unset: {
                    processing_error: "",
                    failure_code: "",
                },
            },
            { new: true }
        );

        if (!updatedInvoice) {
            return { updated: false };
        }

        recordOcrSuccess(durationMs);

        const user = await UserModel.findById(updatedInvoice.user_id).select("fcmToken");
        if (user?.fcmToken) {
            await notificationService.sendInvoiceReadyNotification(
                user.fcmToken,
                merchant,
                String(updatedInvoice._id),
                String(updatedInvoice.user_id)
            );
        }

        return { updated: true, durationMs, claimId };
    } catch (error) {
        await InvoiceModel.updateOne(
            {
                $and: [
                    { _id: invoiceId },
                    { ocr_claim_id: claimId },
                    buildLogicalGenerationMatch(jobGeneration),
                ],
            },
            {
                $set: {
                    ocr_claim_id: null,
                    ocr_claimed_until: null,
                },
            }
        );

        if (error instanceof OcrExtractionError && !error.retryable) {
            throw Object.assign(new UnrecoverableError(error.message), { code: error.code });
        }
        throw error;
    }
};

/**
 * Transitions an invoice to FAILED on terminal worker failure only if:
 * - Job generation is valid (legacy missing generation -> logical gen 1)
 * - Invoice matches that exact generation and is still PROCESSING
 * - No newer active OCR claim holds the invoice
 */
export const handleInvoiceJobFailure = async (
    job: { data: InvoiceJobData; attemptsMade: number; opts?: { attempts?: number } } | undefined,
    error: Error,
    claimId?: string
): Promise<boolean> => {
    const isUnrecoverable = error instanceof UnrecoverableError;
    if (!job) {
        return false;
    }
    if (!isUnrecoverable && job.attemptsMade < (job.opts?.attempts || 1)) {
        return false;
    }

    const jobGeneration = normalizeJobGeneration(job.data.generation);
    if (jobGeneration === null) {
        return false;
    }

    const failureCode = normalizeFailureCode(error);
    const completedAt = new Date();

    const claimGuard = claimId
        ? { ocr_claim_id: claimId }
        : {
              $or: [
                  { ocr_claim_id: null },
                  { ocr_claim_id: { $exists: false } },
                  { ocr_claimed_until: { $lte: completedAt } },
              ],
          };

    const updated = await InvoiceModel.findOneAndUpdate(
        {
            $and: [
                { _id: job.data.invoiceId },
                { ledger_applied: { $ne: true } },
                { payment_id: null },
                buildLogicalGenerationMatch(jobGeneration),
                getProcessingInvoiceFilter(),
                claimGuard,
            ],
        },
        {
            $set: {
                status: "FAILED",
                ocr_status: "FAILED",
                payment_status: "NOT_APPLICABLE",
                enqueue_state: "NOT_REQUIRED",
                failure_code: failureCode,
                processing_error: error.message.slice(0, 500),
                ocr_claim_id: null,
                ocr_claimed_until: null,
                ocr_completed_at: completedAt,
            },
        },
        { new: true }
    );

    if (updated) {
        recordOcrFailure();
    }

    return Boolean(updated);
};

const startWorker = async () => {
    assertRuntimeEnv("worker");
    await connectDB();

    const worker = new Worker<InvoiceJobData>(INVOICE_QUEUE_NAME, processInvoice, {
        connection: workerRedisConnection,
        concurrency: Number(process.env.INVOICE_WORKER_CONCURRENCY || 2),
        limiter: INVOICE_QUEUE_RATE_LIMIT,
    });

    worker.on("ready", () => {
        setWorkerReady(true);
        console.log("Invoice worker ready");
    });

    worker.on("error", (error) => {
        recordWorkerError(error.message);
        console.error("Invoice worker error:", error.message);
    });

    worker.on("completed", (job) => {
        console.log(`Invoice job ${job.id} completed`);
    });

    worker.on("failed", async (job, error) => {
        console.error(`Invoice job ${job?.id} failed:`, error.message);
        try {
            await handleInvoiceJobFailure(job, error);
        } catch (handlerError) {
            recordWorkerError(
                handlerError instanceof Error ? handlerError.message : "Failure handler error"
            );
            console.error("Error in worker failed-event handler:", handlerError);
        }
    });

    const reconcileTimer = setInterval(() => {
        reconcilePendingInvoiceEnqueues().catch((err) => {
            recordWorkerError(err instanceof Error ? err.message : "Reconciliation failed");
        });
        reconcileStuckProcessingInvoices().catch((err) => {
            recordWorkerError(err instanceof Error ? err.message : "Stuck-invoice sweep failed");
        });
    }, Number(process.env.INVOICE_RECONCILE_INTERVAL_MS || DEFAULT_RECONCILE_INTERVAL_MS));
    reconcileTimer.unref?.();

    const shutdown = async () => {
        clearInterval(reconcileTimer);
        setWorkerReady(false);
        await worker.close();
        await closeInvoiceQueue().catch(() => undefined);
        process.exit(0);
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
};

const isDirectExecution =
    typeof process.argv[1] === "string" &&
    (process.argv[1].endsWith("invoiceWorker.ts") ||
        process.argv[1].endsWith("invoiceWorker.js"));

if (isDirectExecution) {
    startWorker().catch((error) => {
        console.error("Invoice worker failed to start:", error);
        process.exit(1);
    });
}
