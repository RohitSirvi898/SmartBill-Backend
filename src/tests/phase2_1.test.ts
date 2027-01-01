import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';

const mockUploadFileToS3 = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetInvoiceObjectBuffer = jest.fn<(...args: unknown[]) => Promise<{ buffer: Buffer; contentType?: string }>>();
const mockQueueAdd = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueueGetJob = jest.fn<(...args: unknown[]) => Promise<{ getState: () => Promise<string> } | null>>();
const mockExtractInvoice = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();

jest.unstable_mockModule('../utils/AWS_S3.js', () => ({
    buildUserScopedS3Key: (userId: string, category: string, mimeType: string) => {
        const ext = mimeType === 'application/pdf' ? '.pdf' : '.png';
        return `users/${userId}/${category}/${new mongoose.Types.ObjectId().toString()}${ext}`;
    },
    uploadFileToS3: mockUploadFileToS3,
    getFileViewUrl: jest.fn(async (k) => `https://signed.local/${String(k)}`),
    deleteFileFromS3: jest.fn(async () => ({})),
    getInvoiceObjectBuffer: mockGetInvoiceObjectBuffer,
}));

jest.unstable_mockModule('../queues/invoice.queue.js', () => ({
    INVOICE_QUEUE_NAME: 'invoice-processing',
    INVOICE_QUEUE_RATE_LIMIT: { max: 15, duration: 60_000 },
    INVOICE_ENQUEUE_TIMEOUT_MS: 2500,
    buildInvoiceJobId: (id: string, gen: number) => `inv_${id}_g${gen}`,
    closeInvoiceQueue: jest.fn(async () => undefined),
    isClosedRedisConnectionError: jest.fn(() => false),
    withTimeout: async <T>(p: Promise<T>) => p,
    getQueueDiagnostics: jest.fn(async () => ({ available: true, counts: { waiting: 0 } })),
    redisConnection: {},
    workerRedisConnection: {},
    producerRedisConnection: {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        retryStrategy: (times: number) => Math.min(times * 250, 5_000),
    },
    getInvoiceQueue: () => ({
        add: mockQueueAdd,
        getJob: mockQueueGetJob,
    }),
}));

jest.unstable_mockModule('../utils/gemini.js', () => ({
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

const { default: app } = await import('../app.js');
const { UserModel } = await import('../models/User/index.js');
const { InvoiceModel } = await import('../models/Invoice/index.js');
const { processInvoice, handleInvoiceJobFailure } = await import('../workers/invoiceWorker.js');
const {
    reconcilePendingInvoiceEnqueues,
    reconcileStuckProcessingInvoices,
    tryEnqueueInvoiceJob,
} = await import('../services/invoiceEnqueue.service.js');
const { producerRedisConnection } = await import('../queues/invoice.queue.js');

const createUserWithToken = async (phone: string) => {
    const user = await UserModel.create({ phone, user_name: `User ${phone}` });
    const token = user.generateAccessToken(`device-${phone}`);
    return { user, token };
};

const tinyPngBuffer = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);

describe('Phase 2.1 — Generation Fencing, Reconciliation & Ops Security', () => {
    beforeEach(async () => {
        jest.clearAllMocks();
        delete process.env.OPS_ADMIN_TOKEN;
        mockUploadFileToS3.mockResolvedValue({ ETag: '"etag"' });
        mockGetInvoiceObjectBuffer.mockResolvedValue({ buffer: tinyPngBuffer, contentType: 'image/png' });
        mockQueueAdd.mockResolvedValue({ id: 'job-1' });
        mockQueueGetJob.mockResolvedValue(null);
        mockExtractInvoice.mockResolvedValue({
            supplier_name: 'Fenced Sup',
            invoice_number: 'F-1',
            invoice_date: '2026-10-15',
            total_amount: 999,
        });
    });

    it('should increment legacy missing-generation FAILED invoice to generation 2 on retry and block stale gen-1 completion/failure', async () => {
        const { user, token } = await createUserWithToken('9400000001');
        const { insertedId } = await InvoiceModel.collection.insertOne({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/leg-fail.png`,
            status: 'FAILED',
            payment_id: null,
            ledger_applied: false,
        });

        const retryRes = await request(app)
            .post(`/api/v1/invoices/${insertedId}/retry`)
            .set('Authorization', `Bearer ${token}`);
        expect(retryRes.status).toBe(202);
        expect(retryRes.body.data.processing_generation).toBe(2);

        // Stale gen-1 completion must be rejected without touching S3/Gemini
        const staleRun = await processInvoice({ data: { invoiceId: String(insertedId), generation: 1 } });
        expect(staleRun.updated).toBe(false);
        expect(mockGetInvoiceObjectBuffer).not.toHaveBeenCalled();

        // Stale gen-1 terminal failure must NOT mark gen-2 FAILED
        const staleFail = await handleInvoiceJobFailure(
            { data: { invoiceId: String(insertedId), generation: 1 }, attemptsMade: 3, opts: { attempts: 3 } },
            new Error('Late gen-1 failure')
        );
        expect(staleFail).toBe(false);

        const stillProcessing = await InvoiceModel.findById(insertedId);
        expect(stillProcessing?.ocr_status).toBe('PROCESSING');
        expect(stillProcessing?.processing_generation).toBe(2);
    });

    it('should allow only one duplicate worker execution to claim and invoke S3/Gemini', async () => {
        const { user } = await createUserWithToken('9400000002');
        const inv = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/dup.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            processing_generation: 1,
            enqueue_state: 'ENQUEUED',
        });

        // Delay S3 slightly so both workers overlap in flight
        mockGetInvoiceObjectBuffer.mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return { buffer: tinyPngBuffer, contentType: 'image/png' };
        });

        const [w1, w2] = await Promise.allSettled([
            processInvoice({ data: { invoiceId: String(inv._id), generation: 1 } }),
            processInvoice({ data: { invoiceId: String(inv._id), generation: 1 } }),
        ]);

        const fulfilledCount = [w1, w2].filter((r) => r.status === 'fulfilled' && r.value.updated).length;
        const rejectedCount = [w1, w2].filter((r) => r.status === 'rejected').length;
        expect(fulfilledCount).toBe(1);
        expect(rejectedCount).toBe(1);
        expect(mockGetInvoiceObjectBuffer).toHaveBeenCalledTimes(1);
        expect(mockExtractInvoice).toHaveBeenCalledTimes(1);
    });

    it('should exclude non-PROCESSING invoices from enqueue reconciliation and fence expired claim owners', async () => {
        const { user } = await createUserWithToken('9400000003');
        await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/needs-review.png`,
            status: 'NEEDS_REVIEW',
            ocr_status: 'NEEDS_REVIEW',
            payment_status: 'NOT_APPLICABLE',
            enqueue_state: 'PENDING',
            processing_generation: 1,
        });

        const eligible = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/eligible.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            enqueue_state: 'PENDING',
            processing_generation: 1,
        });

        const recon = await reconcilePendingInvoiceEnqueues({ batchSize: 10 });
        expect(recon).toEqual({ claimed: 1, enqueued: 1, failed: 0 });

        // Simulate expired lease owner attempting to write back after a newer owner claimed it
        await InvoiceModel.updateOne(
            { _id: eligible._id },
            {
                $set: {
                    enqueue_state: 'PENDING',
                    enqueue_claim_id: 'newer-claim-owner',
                    enqueue_claimed_until: new Date(Date.now() + 30_000),
                },
            }
        );

        await tryEnqueueInvoiceJob({
            invoiceId: String(eligible._id),
            generation: 1,
            claimId: 'expired-claim-owner',
        });

        const persisted = await InvoiceModel.findById(eligible._id);
        expect(persisted?.enqueue_claim_id).toBe('newer-claim-owner');
        expect(persisted?.enqueue_state).toBe('PENDING');
    });

    it('should NOT mark legitimately waiting BullMQ jobs FAILED and should handle Redis outage conservatively', async () => {
        const { user } = await createUserWithToken('9400000004');
        const oldTime = new Date(Date.now() - 60 * 60 * 1000);
        const queuedInv = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/queued.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            processing_generation: 1,
            enqueue_state: 'ENQUEUED',
            enqueued_at: oldTime,
        });

        // Job is legitimately waiting in BullMQ
        mockQueueGetJob.mockResolvedValueOnce({ getState: async () => 'waiting' });
        const waitingSweep = await reconcileStuckProcessingInvoices({ staleAfterMs: 15 * 60 * 1000 });
        expect(waitingSweep).toEqual({
            transitioned: 0,
            skippedActive: 1,
            skippedUnavailable: 0,
            skippedUnknown: 0,
        });

        // Redis is temporarily unavailable during sweep
        mockQueueGetJob.mockRejectedValueOnce(new Error('Redis unreachable'));
        const outageSweep = await reconcileStuckProcessingInvoices({ staleAfterMs: 15 * 60 * 1000 });
        expect(outageSweep).toEqual({
            transitioned: 0,
            skippedActive: 0,
            skippedUnavailable: 1,
            skippedUnknown: 0,
        });

        expect((await InvoiceModel.findById(queuedInv._id))?.ocr_status).toBe('PROCESSING');
    });

    it('should keep producer Redis retryStrategy reconnecting and fail closed when OPS_ADMIN_TOKEN is missing', async () => {
        const connOpts = producerRedisConnection as {
            retryStrategy?: (t: number) => number | null;
            maxRetriesPerRequest?: number;
        };
        expect(typeof connOpts.retryStrategy).toBe('function');
        expect(connOpts.retryStrategy!(10)).not.toBeNull();
        expect(connOpts.maxRetriesPerRequest).toBe(1);

        const { token } = await createUserWithToken('9400000005');
        delete process.env.OPS_ADMIN_TOKEN;
        const unconfigured = await request(app)
            .get('/api/v1/invoices/ops/status')
            .set('Authorization', `Bearer ${token}`);
        expect(unconfigured.status).toBe(503);

        process.env.OPS_ADMIN_TOKEN = 'ops-secret-value';
        const wrongToken = await request(app)
            .get('/api/v1/invoices/ops/status')
            .set('Authorization', `Bearer ${token}`)
            .set('x-ops-token', 'wrong-value');
        expect(wrongToken.status).toBe(403);

        const valid = await request(app)
            .get('/api/v1/invoices/ops/status')
            .set('Authorization', `Bearer ${token}`)
            .set('x-ops-token', 'ops-secret-value');
        expect(valid.status).toBe(200);
        expect(valid.body.data.workerMetrics.available).toBe(false);
    });
});
