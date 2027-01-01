import "../config/env.js";
import { Queue, type ConnectionOptions } from "bullmq";

export const INVOICE_QUEUE_NAME = "invoice-processing";

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

/**
 * Global OCR rate limit applied across all workers for this queue.
 * Defaults to 15 jobs per 60,000 ms to protect Gemini quota.
 */
export const INVOICE_QUEUE_RATE_LIMIT = {
    max: parsePositiveInt(process.env.INVOICE_OCR_RATE_LIMIT_MAX, 15),
    duration: parsePositiveInt(process.env.INVOICE_OCR_RATE_LIMIT_DURATION_MS, 60_000),
};

export const INVOICE_ENQUEUE_TIMEOUT_MS = parsePositiveInt(
    process.env.INVOICE_ENQUEUE_TIMEOUT_MS,
    2_500
);

export const INVOICE_QUEUE_STATUS_TIMEOUT_MS = parsePositiveInt(
    process.env.INVOICE_QUEUE_STATUS_TIMEOUT_MS,
    2_000
);

/**
 * New jobs only carry `invoiceId` and `generation`. The worker resolves the
 * trusted user-scoped S3 object key from MongoDB directly.
 * `s3Url` is kept optional only for backward compatibility with legacy queued jobs.
 */
export interface InvoiceJobData {
    invoiceId: string;
    generation?: number;
    s3Url?: string;
    mimeType?: string;
}

/**
 * Deterministic job ID scoped to both invoice ID and processing generation so:
 * - Duplicate enqueues for the same generation are collapsed by BullMQ.
 * - Retained jobs from previous generations never block a user retry.
 */
export const buildInvoiceJobId = (invoiceId: string, generation: number): string =>
    `inv_${invoiceId}_g${generation}`;

const getBaseRedisConfig = (): ConnectionOptions => {
    const redisUrl = process.env.REDIS_URL;

    if (redisUrl) {
        const url = new URL(redisUrl);
        return {
            host: url.hostname,
            port: Number(url.port || 6379),
            username: url.username || undefined,
            password: url.password || undefined,
            tls: url.protocol === "rediss:" ? {} : undefined,
            lazyConnect: true,
        };
    }

    return {
        host: process.env.REDIS_HOST || "127.0.0.1",
        port: Number(process.env.REDIS_PORT || 6379),
        password: process.env.REDIS_PASSWORD || undefined,
        lazyConnect: true,
    };
};

/**
 * Producer Redis connection (API process):
 * Bounded timeouts and `maxRetriesPerRequest: 1` with `enableOfflineQueue: false`
 * fail individual requests fast during a Redis outage, while bounded-backoff
 * `retryStrategy` lets the single client reconnect automatically once Redis
 * restarts — without restarting the API process or leaking connections.
 */
export const producerRedisConnection: ConnectionOptions = {
    ...getBaseRedisConfig(),
    connectTimeout: parsePositiveInt(process.env.REDIS_PRODUCER_CONNECT_TIMEOUT_MS, 2_000),
    commandTimeout: parsePositiveInt(process.env.REDIS_PRODUCER_COMMAND_TIMEOUT_MS, 2_000),
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (times: number) => Math.min(times * 250, 5_000),
};

/**
 * Worker Redis connection (background worker process):
 * Allows long-lived reconnection and waits indefinitely for Redis recovery
 * as required by BullMQ workers.
 */
export const workerRedisConnection: ConnectionOptions = {
    ...getBaseRedisConfig(),
    maxRetriesPerRequest: null,
};

// Backward-compatible export pointing to the worker connection.
export const redisConnection: ConnectionOptions = workerRedisConnection;

let invoiceQueue: Queue<InvoiceJobData> | undefined;
let closingQueuePromise: Promise<void> | undefined;

/**
 * Queue construction is deferred until first use so route-only tests and health
 * checks never open a Redis socket on import.
 */
export const getInvoiceQueue = (): Queue<InvoiceJobData> => {
    if (!invoiceQueue) {
        invoiceQueue = new Queue<InvoiceJobData>(INVOICE_QUEUE_NAME, {
            connection: producerRedisConnection,
            defaultJobOptions: {
                attempts: parsePositiveInt(process.env.INVOICE_OCR_AUTO_ATTEMPTS, 3),
                backoff: {
                    type: "exponential",
                    delay: 5_000,
                },
                removeOnComplete: 500,
                removeOnFail: 1_000,
            },
        });
        // Prevent Redis outages from triggering Node ERR_UNHANDLED_ERROR crashes.
        invoiceQueue.on("error", (err) => {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`[invoice-queue] producer error: ${msg.slice(0, 200)}`);
        });
    }

    return invoiceQueue;
};

/**
 * Closes the cached producer queue. When `expectedQueue` is supplied, only
 * closes if it is still the active cached instance so a delayed failure from a
 * stale producer can never tear down a newly created healthy producer.
 */
export const closeInvoiceQueue = async (
    expectedQueue?: Queue<InvoiceJobData>
): Promise<void> => {
    if (expectedQueue !== undefined && invoiceQueue !== expectedQueue) {
        return;
    }

    if (closingQueuePromise) {
        await closingQueuePromise;
        return;
    }

    if (!invoiceQueue) {
        return;
    }

    const current = invoiceQueue;
    invoiceQueue = undefined;
    closingQueuePromise = current
        .close()
        .catch(() => undefined)
        .finally(() => {
            closingQueuePromise = undefined;
        });

    await closingQueuePromise;
};

export const isClosedRedisConnectionError = (error: unknown): boolean => {
    if (!(error instanceof Error)) return false;
    const msg = error.message.toLowerCase();
    return (
        msg.includes("connection is closed") ||
        msg.includes("stream isn't writeable") ||
        msg.includes("econnrefused") ||
        msg.includes("etimedout") ||
        msg.includes("enqueue timed out")
    );
};

export const withTimeout = async <T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string
): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
};

export const getQueueDiagnostics = async () => {
    try {
        const queue = getInvoiceQueue();
        const counts = await withTimeout(
            queue.getJobCounts("waiting", "active", "delayed", "failed", "completed"),
            INVOICE_QUEUE_STATUS_TIMEOUT_MS,
            "Redis queue status check timed out"
        );
        return {
            available: true,
            name: INVOICE_QUEUE_NAME,
            rateLimit: INVOICE_QUEUE_RATE_LIMIT,
            counts,
        };
    } catch (error) {
        return {
            available: false,
            name: INVOICE_QUEUE_NAME,
            rateLimit: INVOICE_QUEUE_RATE_LIMIT,
            error: error instanceof Error ? error.message.slice(0, 200) : "Queue unavailable",
        };
    }
};
