import crypto from "crypto";
import { InvoiceModel } from "../models/Invoice/index.js";
import {
    INVOICE_ENQUEUE_TIMEOUT_MS,
    buildInvoiceJobId,
    closeInvoiceQueue,
    getInvoiceQueue,
    isClosedRedisConnectionError,
    withTimeout,
} from "../queues/invoice.queue.js";
import { getProcessingInvoiceFilter } from "../utils/invoiceLifecycle.js";

export interface OcrMetricsSnapshot {
    enqueueSuccessCount: number;
    enqueueFailureCount: number;
    reconcileRunCount: number;
    reconcileEnqueuedCount: number;
    reconcileFailedCount: number;
    ocrProcessedCount: number;
    ocrFailedCount: number;
    ocrTotalDurationMs: number;
    lastReconciledAt: string | null;
    workerReady: boolean;
    lastWorkerError: string | null;
}

const metrics = {
    enqueueSuccessCount: 0,
    enqueueFailureCount: 0,
    reconcileRunCount: 0,
    reconcileEnqueuedCount: 0,
    reconcileFailedCount: 0,
    ocrProcessedCount: 0,
    ocrFailedCount: 0,
    ocrTotalDurationMs: 0,
    lastReconciledAt: null as string | null,
    workerReady: false,
    lastWorkerError: null as string | null,
};

export const recordOcrSuccess = (durationMs: number) => {
    metrics.ocrProcessedCount += 1;
    metrics.ocrTotalDurationMs += Math.max(0, durationMs);
};

export const recordOcrFailure = () => {
    metrics.ocrFailedCount += 1;
};

export const setWorkerReady = (ready: boolean) => {
    metrics.workerReady = ready;
};

export const recordWorkerError = (message: string) => {
    metrics.lastWorkerError = message.slice(0, 300);
};

export const getOcrMetricsSnapshot = (): OcrMetricsSnapshot => ({ ...metrics });

export const buildLogicalGenerationMatch = (generation: number): Record<string, unknown> => {
    if (generation === 1) {
        return {
            $or: [
                { processing_generation: 1 },
                { processing_generation: { $exists: false } },
                { processing_generation: null },
            ],
        };
    }
    return { processing_generation: generation };
};

const sanitizeErrorMessage = (error: unknown): string => {
    if (error instanceof Error && error.message) {
        return error.message.slice(0, 300);
    }
    return "Unable to enqueue invoice job";
};

/**
 * Attempts a bounded enqueue of `{ invoiceId, generation }` using deterministic
 * job identity. Never overwrites a competing reconciliation claim, and never
 * throws back to callers solely because best-effort MongoDB bookkeeping fails.
 */
export const tryEnqueueInvoiceJob = async (params: {
    invoiceId: string;
    generation: number;
    claimId?: string;
    timeoutMs?: number;
}): Promise<{ enqueued: boolean; bookkeepingError?: string; error?: string }> => {
    const { invoiceId, generation, claimId, timeoutMs = INVOICE_ENQUEUE_TIMEOUT_MS } = params;
    const jobId = buildInvoiceJobId(invoiceId, generation);
    const now = new Date();

    const ownershipConditions: Record<string, unknown>[] = [
        { _id: invoiceId },
        buildLogicalGenerationMatch(generation),
        getProcessingInvoiceFilter(),
        claimId
            ? { enqueue_claim_id: claimId }
            : {
                  $or: [
                      { enqueue_claim_id: null },
                      { enqueue_claim_id: { $exists: false } },
                      { enqueue_claimed_until: { $lte: now } },
                  ],
              },
    ];

    const queue = getInvoiceQueue();

    try {
        await withTimeout(
            queue.add(
                "extract-invoice",
                { invoiceId, generation },
                { jobId }
            ),
            timeoutMs,
            `Enqueue timed out after ${timeoutMs}ms`
        );

        try {
            await InvoiceModel.updateOne(
                { $and: ownershipConditions },
                {
                    $set: {
                        enqueue_state: "ENQUEUED",
                        enqueued_at: new Date(),
                        enqueue_claimed_until: null,
                        enqueue_claim_id: null,
                    },
                    $unset: {
                        enqueue_last_error: "",
                    },
                }
            );
            metrics.enqueueSuccessCount += 1;
            return { enqueued: true };
        } catch (bookkeepingErr) {
            // Redis accepted the job; preserve durable intent without failing upload.
            metrics.enqueueSuccessCount += 1;
            return {
                enqueued: true,
                bookkeepingError: sanitizeErrorMessage(bookkeepingErr),
            };
        }
    } catch (error) {
        const safeMsg = sanitizeErrorMessage(error);

        // Recycle ONLY the exact Queue instance that failed so a delayed failure
        // from an old producer can never close a newly created healthy producer.
        if (isClosedRedisConnectionError(error)) {
            await withTimeout(
                closeInvoiceQueue(queue),
                Math.min(timeoutMs, 1_500),
                "Queue recycle timed out"
            ).catch(() => undefined);
        }

        try {
            await InvoiceModel.updateOne(
                { $and: ownershipConditions },
                {
                    $set: {
                        enqueue_state: "PENDING",
                        enqueue_claimed_until: null,
                        enqueue_claim_id: null,
                        enqueue_last_error: safeMsg,
                    },
                    $inc: {
                        enqueue_attempts: 1,
                    },
                }
            );
        } catch {
            // Best-effort bookkeeping failure must not surface as an upload failure.
        }

        metrics.enqueueFailureCount += 1;
        return { enqueued: false, error: safeMsg };
    }
};

/**
 * Concurrency-safe, bounded reconciliation of durable `enqueue_state: "PENDING"`
 * intents. Computes lease expiration per record when claimed and fences every
 * update with `enqueue_claim_id`.
 */
export const reconcilePendingInvoiceEnqueues = async (options: {
    batchSize?: number;
    claimLeaseMs?: number;
    timeoutMs?: number;
} = {}): Promise<{ claimed: number; enqueued: number; failed: number }> => {
    const batchSize = Math.max(1, Math.min(options.batchSize ?? 20, 100));
    const claimLeaseMs = options.claimLeaseMs ?? 30_000;

    let claimed = 0;
    let enqueued = 0;
    let failed = 0;

    for (let i = 0; i < batchSize; i++) {
        const now = new Date();
        const leaseUntil = new Date(now.getTime() + claimLeaseMs);
        const claimId = crypto.randomUUID();

        const doc = await InvoiceModel.findOneAndUpdate(
            {
                $and: [
                    { enqueue_state: "PENDING" },
                    getProcessingInvoiceFilter(),
                    {
                        $or: [
                            { enqueue_claimed_until: null },
                            { enqueue_claimed_until: { $exists: false } },
                            { enqueue_claimed_until: { $lte: now } },
                        ],
                    },
                ],
            },
            {
                $set: {
                    enqueue_claimed_until: leaseUntil,
                    enqueue_claim_id: claimId,
                },
            },
            {
                new: true,
                sort: { updatedAt: 1 },
            }
        );

        if (!doc) {
            break;
        }

        claimed += 1;
        const generation = doc.processing_generation ?? 1;
        const result = await tryEnqueueInvoiceJob({
            invoiceId: String(doc._id),
            generation,
            claimId,
            timeoutMs: options.timeoutMs,
        });

        if (result.enqueued) {
            enqueued += 1;
        } else {
            failed += 1;
            break;
        }
    }

    metrics.reconcileRunCount += 1;
    metrics.reconcileEnqueuedCount += enqueued;
    metrics.reconcileFailedCount += failed;
    metrics.lastReconciledAt = new Date().toISOString();

    return { claimed, enqueued, failed };
};

const ACTIVE_BULLMQ_STATES = new Set([
    "waiting",
    "active",
    "delayed",
    "prioritized",
    "waiting-children",
]);

/**
 * Inspects BullMQ job state before declaring a job lost or terminally failed.
 * - Active/waiting/delayed/prioritized jobs are skipped.
 * - Unknown/unrecognized BullMQ states are skipped conservatively.
 * - Completed jobs stuck in PROCESSING with no valid unexpired claim are recovered.
 * - Failed or missing jobs past `staleAfterMs` with no valid unexpired claim transition to FAILED.
 */
export const reconcileStuckProcessingInvoices = async (options: {
    staleAfterMs?: number;
    batchSize?: number;
} = {}): Promise<{
    transitioned: number;
    skippedActive: number;
    skippedUnavailable: number;
    skippedUnknown: number;
}> => {
    const staleAfterMs = options.staleAfterMs ?? 15 * 60 * 1000;
    const batchSize = Math.max(1, Math.min(options.batchSize ?? 50, 200));
    const now = new Date();
    const cutoff = new Date(now.getTime() - staleAfterMs);

    const candidates = await InvoiceModel.find({
        $and: [
            getProcessingInvoiceFilter(),
            { ledger_applied: { $ne: true } },
            { payment_id: null },
            { enqueue_state: "ENQUEUED" },
            {
                $or: [
                    { ocr_claim_id: null },
                    { ocr_claim_id: { $exists: false } },
                    { ocr_claimed_until: { $lte: now } },
                ],
            },
            {
                $or: [
                    { ocr_started_at: { $lte: cutoff } },
                    {
                        ocr_started_at: { $exists: false },
                        enqueued_at: { $lte: cutoff },
                    },
                ],
            },
        ],
    })
        .limit(batchSize)
        .select("_id processing_generation");

    let transitioned = 0;
    let skippedActive = 0;
    let skippedUnavailable = 0;
    let skippedUnknown = 0;

    for (const candidate of candidates) {
        const generation = candidate.processing_generation ?? 1;
        const jobId = buildInvoiceJobId(String(candidate._id), generation);

        let jobState: string | "missing";
        try {
            const job = await getInvoiceQueue().getJob(jobId);
            if (!job) {
                jobState = "missing";
            } else {
                jobState = await job.getState();
            }
        } catch {
            skippedUnavailable += 1;
            continue;
        }

        if (ACTIVE_BULLMQ_STATES.has(jobState)) {
            skippedActive += 1;
            continue;
        }

        if (
            jobState !== "failed" &&
            jobState !== "missing" &&
            jobState !== "completed"
        ) {
            // Treat unknown BullMQ states conservatively.
            skippedUnknown += 1;
            continue;
        }

        const checkNow = new Date();
        const updateResult = await InvoiceModel.updateOne(
            {
                $and: [
                    { _id: candidate._id },
                    { ledger_applied: { $ne: true } },
                    { payment_id: null },
                    { enqueue_state: "ENQUEUED" },
                    buildLogicalGenerationMatch(generation),
                    getProcessingInvoiceFilter(),
                    {
                        $or: [
                            { ocr_claim_id: null },
                            { ocr_claim_id: { $exists: false } },
                            { ocr_claimed_until: { $lte: checkNow } },
                        ],
                    },
                ],
            },
            {
                $set: {
                    status: "FAILED",
                    ocr_status: "FAILED",
                    payment_status: "NOT_APPLICABLE",
                    enqueue_state: "NOT_REQUIRED",
                    failure_code: "JOB_STALLED",
                    processing_error:
                        "Invoice processing stalled or job ended without completing; please retry or enter details manually",
                    ocr_claim_id: null,
                    ocr_claimed_until: null,
                    ocr_completed_at: checkNow,
                },
            }
        );

        if (updateResult.modifiedCount === 1) {
            transitioned += 1;
        }
    }

    return { transitioned, skippedActive, skippedUnavailable, skippedUnknown };
};
