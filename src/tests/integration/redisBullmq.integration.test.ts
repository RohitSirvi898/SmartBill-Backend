import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { execSync } from 'child_process';
import net from 'net';
import { Queue, Worker } from 'bullmq';

// Configure isolated disposable Redis endpoint BEFORE importing production queue module.
const REDIS_PORT = 16399;
const CONTAINER_NAME = `smartbill-int-redis-${process.pid}`;

process.env.REDIS_URL = '';
process.env.REDIS_HOST = '127.0.0.1';
process.env.REDIS_PORT = String(REDIS_PORT);
process.env.REDIS_PASSWORD = '';
process.env.INVOICE_ENQUEUE_TIMEOUT_MS = '1500';
process.env.REDIS_PRODUCER_CONNECT_TIMEOUT_MS = '1000';
process.env.REDIS_PRODUCER_COMMAND_TIMEOUT_MS = '1000';
process.env.INVOICE_OCR_RATE_LIMIT_MAX = '15';
process.env.INVOICE_OCR_RATE_LIMIT_DURATION_MS = '60000';
process.env.INVOICE_OCR_AUTO_ATTEMPTS = '2';

const tinyPngBuffer = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);

const mockExtractInvoice = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();

jest.unstable_mockModule('../../utils/AWS_S3.js', () => ({
    buildUserScopedS3Key: (userId: string, category: string) => `users/${userId}/${category}/int.png`,
    uploadFileToS3: jest.fn(async () => ({ ETag: '"etag"' })),
    getFileViewUrl: jest.fn(async (k) => `https://signed.local/${String(k)}`),
    deleteFileFromS3: jest.fn(async () => ({})),
    readS3BodyWithBounds: jest.fn(async () => tinyPngBuffer),
    getInvoiceObjectBuffer: jest.fn(async () => ({ buffer: tinyPngBuffer, contentType: 'image/png' })),
}));

jest.unstable_mockModule('../../utils/gemini.js', () => ({
    OcrExtractionError: class OcrExtractionError extends Error {
        code: string;
        retryable: boolean;
        constructor(code: string, message: string, retryable: boolean) {
            super(message);
            this.code = code;
            this.retryable = retryable;
        }
    },
    extractedInvoiceData: mockExtractInvoice,
}));

jest.unstable_mockModule('../../utils/firebase.js', () => ({
    default: () => ({
        messaging: () => ({
            send: jest.fn(async () => 'mock-fcm-id'),
        }),
    }),
}));

const {
    INVOICE_QUEUE_NAME,
    INVOICE_QUEUE_RATE_LIMIT,
    getInvoiceQueue,
    closeInvoiceQueue,
    workerRedisConnection,
    buildInvoiceJobId,
} = await import('../../queues/invoice.queue.js');
const {
    tryEnqueueInvoiceJob,
    reconcilePendingInvoiceEnqueues,
    reconcileStuckProcessingInvoices,
} = await import('../../services/invoiceEnqueue.service.js');
const { processInvoice, handleInvoiceJobFailure } = await import('../../workers/invoiceWorker.js');
const { UserModel } = await import('../../models/User/index.js');
const { InvoiceModel } = await import('../../models/Invoice/index.js');

const assertPortUnused = (port: number): Promise<void> =>
    new Promise((resolve, reject) => {
        const tester = net.createServer();
        tester.once('error', (err) => {
            reject(new Error(`Port ${port} is already in use: ${err.message}`));
        });
        tester.once('listening', () => {
            tester.close(() => resolve());
        });
        tester.listen(port, '127.0.0.1');
    });

const waitForPort = (port: number, timeoutMs = 15_000): Promise<void> =>
    new Promise((resolve, reject) => {
        const start = Date.now();
        const tryConnect = () => {
            const socket = new net.Socket();
            socket.setTimeout(500);
            socket.once('connect', () => {
                socket.destroy();
                resolve();
            });
            const onFail = () => {
                socket.destroy();
                if (Date.now() - start > timeoutMs) {
                    reject(new Error(`Timed out waiting for Redis port ${port}`));
                } else {
                    setTimeout(tryConnect, 200);
                }
            };
            socket.once('error', onFail);
            socket.once('timeout', onFail);
            socket.connect(port, '127.0.0.1');
        };
        tryConnect();
    });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dockerExec = (cmd: string) => execSync(cmd, { stdio: 'pipe' }).toString().trim();

const startRedisContainer = () => {
    dockerExec(`docker run -d --name ${CONTAINER_NAME} -p 127.0.0.1:${REDIS_PORT}:6379 redis:7.2-alpine`);
};

const waitForInvoiceOcrStatus = async (invoiceId: unknown, target: string, timeoutMs = 12_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const doc = await InvoiceModel.findById(invoiceId).select('ocr_status failure_code processing_generation');
        if (doc?.ocr_status === target) return doc;
        await sleep(150);
    }
    const finalDoc = await InvoiceModel.findById(invoiceId).select('ocr_status failure_code enqueue_state');
    throw new Error(`Timed out waiting for invoice ${String(invoiceId)} -> ${target} (last=${JSON.stringify(finalDoc)})`);
};

describe('Live Redis & BullMQ Integration Scenarios (Docker redis:7.2-alpine)', () => {
    jest.setTimeout(90_000);

    let containerCreated = false;
    const workers: Worker[] = [];
    const queues: Queue[] = [];

    beforeAll(async () => {
        await assertPortUnused(REDIS_PORT);
        mockExtractInvoice.mockResolvedValue({
            supplier_name: 'IntTest Merchant',
            invoice_number: 'INT-1',
            invoice_date: '2026-10-15',
            total_amount: 1000,
        });
    });

    afterAll(async () => {
        try {
            for (const w of workers) {
                await w.close(true).catch(() => undefined);
            }
            for (const q of queues) {
                await q.obliterate({ force: true }).catch(() => undefined);
                await q.close().catch(() => undefined);
            }
            await closeInvoiceQueue().catch(() => undefined);
        } finally {
            if (containerCreated) {
                try {
                    dockerExec(`docker rm -f ${CONTAINER_NAME}`);
                } catch {
                    // Best-effort cleanup
                }
            }
        }
    });

    it('Scenarios 1-3, 6-8: outage recovery, restart, reconciliation, simulated expired-claim recovery, stale gen & duplicate enqueue', async () => {
        const user = await UserModel.create({ phone: '9600000001', user_name: 'Int User' });

        // --- Scenario 1: Producer starts while Redis is UNAVAILABLE ---
        const inv1 = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/s1.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            processing_generation: 1,
            enqueue_state: 'PENDING',
            enqueue_attempts: 0,
        });

        const t0 = Date.now();
        const failBeforeRedis = await tryEnqueueInvoiceJob({
            invoiceId: String(inv1._id),
            generation: 1,
        });
        expect(failBeforeRedis.enqueued).toBe(false);
        expect(Date.now() - t0).toBeLessThan(5_000);
        expect((await InvoiceModel.findById(inv1._id))?.enqueue_state).toBe('PENDING');

        startRedisContainer();
        containerCreated = true;
        await waitForPort(REDIS_PORT);
        await sleep(500);

        const worker1 = new Worker(
            INVOICE_QUEUE_NAME,
            async (job) => processInvoice(job),
            {
                connection: workerRedisConnection,
                concurrency: 2,
                limiter: INVOICE_QUEUE_RATE_LIMIT,
            }
        );
        worker1.on('failed', async (job, err) => {
            await handleInvoiceJobFailure(job, err).catch(() => undefined);
        });
        workers.push(worker1);

        try {
            let recovered = { enqueued: false as boolean };
            for (let i = 0; i < 15 && !recovered.enqueued; i++) {
                recovered = await tryEnqueueInvoiceJob({ invoiceId: String(inv1._id), generation: 1 });
                if (!recovered.enqueued) await sleep(500);
            }
            expect(recovered.enqueued).toBe(true);
            await waitForInvoiceOcrStatus(inv1._id, 'NEEDS_REVIEW');

            // --- Scenario 2 & 3: Stop Redis, accept durable invoices, restart Redis & reconcile ---
            dockerExec(`docker stop ${CONTAINER_NAME}`);
            await sleep(500);

            const inv2 = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/s2.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                enqueue_state: 'PENDING',
                enqueue_attempts: 0,
            });
            const inv3 = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/s3.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                enqueue_state: 'PENDING',
                enqueue_attempts: 0,
            });

            const outageEnqueue = await tryEnqueueInvoiceJob({ invoiceId: String(inv2._id), generation: 1 });
            expect(outageEnqueue.enqueued).toBe(false);

            dockerExec(`docker start ${CONTAINER_NAME}`);
            await waitForPort(REDIS_PORT);
            await sleep(800);

            let reconTotalEnqueued = 0;
            for (let i = 0; i < 10 && reconTotalEnqueued < 2; i++) {
                const r = await reconcilePendingInvoiceEnqueues({ batchSize: 10 });
                reconTotalEnqueued += r.enqueued;
                if (reconTotalEnqueued < 2) await sleep(500);
            }
            expect(reconTotalEnqueued).toBe(2);
            await waitForInvoiceOcrStatus(inv2._id, 'NEEDS_REVIEW');
            await waitForInvoiceOcrStatus(inv3._id, 'NEEDS_REVIEW');

            // --- Scenario 6: Simulated expired-claim recovery (not an OS-level worker SIGKILL) ---
            const crashedInv = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/crashed.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                enqueue_state: 'ENQUEUED',
                enqueued_at: new Date(Date.now() - 20 * 60 * 1000),
                ocr_claim_id: 'dead-worker-claim',
                ocr_claimed_until: new Date(Date.now() - 10_000),
            });
            const sweep = await reconcileStuckProcessingInvoices({ staleAfterMs: 60_000 });
            expect(sweep.transitioned).toBe(1);
            expect((await InvoiceModel.findById(crashedInv._id))?.ocr_status).toBe('FAILED');
            expect((await InvoiceModel.findById(crashedInv._id))?.failure_code).toBe('JOB_STALLED');

            // --- Scenario 7: Late gen-1 job cannot overwrite gen-2 ---
            const gen2Inv = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/gen2.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 2,
                enqueue_state: 'ENQUEUED',
            });
            await getInvoiceQueue().add(
                'extract-invoice',
                { invoiceId: String(gen2Inv._id), generation: 1 },
                { jobId: buildInvoiceJobId(String(gen2Inv._id), 1) }
            );
            await sleep(800);
            const gen2After = await InvoiceModel.findById(gen2Inv._id);
            expect(gen2After?.processing_generation).toBe(2);
            expect(gen2After?.ocr_status).toBe('PROCESSING');

            // --- Scenario 8: Competing initial enqueue + reconciliation collapse cleanly ---
            const competeInv = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/compete.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                enqueue_state: 'PENDING',
            });
            const [c1, c2] = await Promise.all([
                tryEnqueueInvoiceJob({ invoiceId: String(competeInv._id), generation: 1 }),
                reconcilePendingInvoiceEnqueues({ batchSize: 5 }),
            ]);
            expect(c1.enqueued || c2.enqueued > 0).toBe(true);
            await waitForInvoiceOcrStatus(competeInv._id, 'NEEDS_REVIEW');
        } finally {
            await worker1.close(true).catch(() => undefined);
            await worker1.disconnect().catch(() => undefined);
            workers.length = 0;
            await getInvoiceQueue().obliterate({ force: true }).catch(() => undefined);
            await closeInvoiceQueue().catch(() => undefined);
        }
    });

    it('Scenarios 4 & 5: two workers running actual processInvoice reach exact 15/60s capacity and retries consume quota', async () => {
        expect(INVOICE_QUEUE_RATE_LIMIT).toEqual({ max: 15, duration: 60_000 });

        const user = await UserModel.create({ phone: '9600000002', user_name: 'RL User' });
        const rateLimitQueueName = `${INVOICE_QUEUE_NAME}-rl-${Date.now()}`;
        const rlQueue = new Queue(rateLimitQueueName, {
            connection: workerRedisConnection,
            defaultJobOptions: {
                attempts: 2,
                backoff: { type: 'fixed', delay: 200 },
            },
        });
        queues.push(rlQueue);

        let ocrCallCount = 0;
        let failedOnce = false;
        mockExtractInvoice.mockImplementation(async () => {
            ocrCallCount += 1;
            if (!failedOnce) {
                failedOnce = true;
                throw new Error('Simulated transient OCR failure');
            }
            return {
                supplier_name: 'RL Merchant',
                invoice_number: `RL-${ocrCallCount}`,
                invoice_date: '2026-10-15',
                total_amount: 100,
            };
        });

        const wA = new Worker(rateLimitQueueName, async (job) => processInvoice(job), {
            connection: workerRedisConnection,
            concurrency: 3,
            limiter: INVOICE_QUEUE_RATE_LIMIT,
        });
        const wB = new Worker(rateLimitQueueName, async (job) => processInvoice(job), {
            connection: workerRedisConnection,
            concurrency: 3,
            limiter: INVOICE_QUEUE_RATE_LIMIT,
        });
        workers.push(wA, wB);

        try {
            const invoiceDocs = await InvoiceModel.insertMany(
                Array.from({ length: 18 }, (_, i) => ({
                    user_id: user._id,
                    image_url: `users/${user._id}/invoices/rl-${i}.png`,
                    status: 'PROCESSING',
                    ocr_status: 'PROCESSING',
                    payment_status: 'NOT_APPLICABLE',
                    processing_generation: 1,
                    enqueue_state: 'ENQUEUED',
                }))
            );

            await rlQueue.addBulk(
                invoiceDocs.map((doc) => ({
                    name: 'extract-invoice',
                    data: { invoiceId: String(doc._id), generation: 1 },
                    opts: { jobId: buildInvoiceJobId(String(doc._id), 1) },
                }))
            );

            // Wait long enough for all 15 rate-limit slots in the 60s window to be consumed.
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline && ocrCallCount < 15) {
                await sleep(150);
            }
            await sleep(500);

            const counts = await rlQueue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed');
            // Exact capacity reached: 14 completions + 1 failure + 1 retry = 15 OCR calls; 4 jobs remain held.
            expect(ocrCallCount).toBe(15);
            expect(counts.waiting + counts.delayed).toBeGreaterThanOrEqual(4);
        } finally {
            await wA.close(true).catch(() => undefined);
            await wB.close(true).catch(() => undefined);
            await wA.disconnect().catch(() => undefined);
            await wB.disconnect().catch(() => undefined);
            workers.length = 0;
            await rlQueue.obliterate({ force: true }).catch(() => undefined);
            await rlQueue.close().catch(() => undefined);
            await rlQueue.disconnect().catch(() => undefined);
            queues.length = 0;
        }
    });
});
