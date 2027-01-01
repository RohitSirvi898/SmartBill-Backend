import "../config/env.js";
import { Worker } from "bullmq";
import connectDB from "../db/index.js";
import { InvoiceModel } from "../models/Invoice/index.js";
import { notificationService } from "../services/notification.service.js";
import {
    INVOICE_QUEUE_NAME,
    INVOICE_QUEUE_RATE_LIMIT,
    type InvoiceJobData,
    redisConnection,
} from "../queues/invoice.queue.js";
import { extractedInvoiceData } from "../utils/gemini.js";
import { UserModel } from "../models/User/index.js";
import {
    detectLifecycleConflict,
    getProcessingInvoiceFilter,
    resolveInvoiceLifecycle,
} from "../utils/invoiceLifecycle.js";

const valueAsString = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
};

const valueAsAmount = (value: unknown): number | undefined => {
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) / 100 : undefined;
};

const valueAsDate = (value: unknown): Date | undefined => {
    const dateString = valueAsString(value);
    if (!dateString) return undefined;

    const date = new Date(dateString);
    return Number.isNaN(date.getTime()) ? undefined : date;
};

/**
 * Processes an OCR invoice job and applies results atomically only if the
 * invoice is still in `PROCESSING` and has not entered the ledger.
 */
export const processInvoice = async (job: { data: InvoiceJobData }): Promise<{ updated: boolean }> => {
    const { invoiceId, s3Url, mimeType } = job.data;
    const invoice = await InvoiceModel.findById(invoiceId);

    if (!invoice) {
        throw new Error(`Invoice ${invoiceId} was not found`);
    }

    // Fast-path exit for retries / duplicate deliveries or contradictory records.
    if (
        invoice.ledger_applied ||
        invoice.payment_id ||
        detectLifecycleConflict(invoice) ||
        resolveInvoiceLifecycle(invoice).ocr_status !== "PROCESSING"
    ) {
        return { updated: false };
    }

    const imageResponse = await fetch(s3Url);
    if (!imageResponse.ok) {
        throw new Error(`Unable to fetch invoice image from S3 (HTTP ${imageResponse.status})`);
    }

    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
    const responseMimeType = imageResponse.headers.get("content-type")?.split(";")[0];
    const extractedData = await extractedInvoiceData(
        imageBuffer,
        responseMimeType || mimeType || "image/jpeg"
    );

    const merchant = valueAsString(extractedData.supplier_name) || "Unknown merchant";

    // Conditional state transition guarantees stale or duplicate workers cannot
    // overwrite NEEDS_REVIEW, VERIFIED, or PAID invoices or mutate ledger flags.
    const updatedInvoice = await InvoiceModel.findOneAndUpdate(
        {
            _id: invoiceId,
            ledger_applied: { $ne: true },
            ...getProcessingInvoiceFilter(),
        },
        {
            $set: {
                merchant,
                invoice_number: valueAsString(extractedData.invoice_number),
                invoice_date: valueAsDate(extractedData.invoice_date),
                total_amount: valueAsAmount(extractedData.total_amount),
                status: "NEEDS_REVIEW",
                ocr_status: "NEEDS_REVIEW",
                payment_status: "NOT_APPLICABLE",
                ledger_applied: false,
                extracted_at: new Date(),
            },
            $unset: {
                processing_error: "",
            },
        },
        { new: true }
    );

    if (!updatedInvoice) {
        return { updated: false };
    }

    // Only notify when this worker actually transitioned the invoice to NEEDS_REVIEW.
    const user = await UserModel.findById(updatedInvoice.user_id).select("fcmToken");
    if (user?.fcmToken) {
        await notificationService.sendInvoiceReadyNotification(user.fcmToken, merchant);
    }

    return { updated: true };
};

/**
 * Transitions an invoice to FAILED on terminal worker failure only if it is
 * still in PROCESSING and has not already reached NEEDS_REVIEW, VERIFIED, or PAID.
 */
export const handleInvoiceJobFailure = async (
    job: { data: InvoiceJobData; attemptsMade: number; opts?: { attempts?: number } } | undefined,
    error: Error
): Promise<boolean> => {
    if (!job || job.attemptsMade < (job.opts?.attempts || 1)) {
        return false;
    }

    const updated = await InvoiceModel.findOneAndUpdate(
        {
            _id: job.data.invoiceId,
            ledger_applied: { $ne: true },
            ...getProcessingInvoiceFilter(),
        },
        {
            $set: {
                status: "FAILED",
                ocr_status: "FAILED",
                payment_status: "NOT_APPLICABLE",
                processing_error: error.message.slice(0, 1_000),
            },
        },
        { new: true }
    );

    return Boolean(updated);
};

const startWorker = async () => {
    await connectDB();

    const worker = new Worker<InvoiceJobData>(INVOICE_QUEUE_NAME, processInvoice, {
        connection: redisConnection,
        concurrency: Number(process.env.INVOICE_WORKER_CONCURRENCY || 2),
        // This is the Gemini protection point: no more than 15 OCR jobs are
        // started across all workers for this queue in a rolling 60 seconds.
        limiter: INVOICE_QUEUE_RATE_LIMIT,
    });

    worker.on("completed", (job) => {
        console.log(`Invoice job ${job.id} completed`);
    });

    worker.on("failed", async (job, error) => {
        console.error(`Invoice job ${job?.id} failed:`, error.message);
        await handleInvoiceJobFailure(job, error);
    });

    const shutdown = async () => {
        await worker.close();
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
