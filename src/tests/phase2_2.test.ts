import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { Readable } from 'stream';

const mockGetInvoiceObjectBuffer = jest.fn<(...args: unknown[]) => Promise<{ buffer: Buffer; contentType?: string }>>();
const mockQueueAdd = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueueGetJob = jest.fn<(...args: unknown[]) => Promise<{ getState: () => Promise<string> } | null>>();
const mockExtractInvoice = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();

const realS3 = await import('../utils/AWS_S3.js');
jest.unstable_mockModule('../utils/AWS_S3.js', () => ({
    buildUserScopedS3Key: realS3.buildUserScopedS3Key,
    readS3BodyWithBounds: realS3.readS3BodyWithBounds,
    uploadFileToS3: jest.fn(async () => ({ ETag: '"etag"' })),
    getFileViewUrl: jest.fn(async (k) => `https://signed.local/${String(k)}`),
    deleteFileFromS3: jest.fn(async () => ({})),
    getInvoiceObjectBuffer: mockGetInvoiceObjectBuffer,
}));

const mockCloseInvoiceQueue = jest.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
const mockQueueInstance = {
    add: mockQueueAdd,
    getJob: mockQueueGetJob,
};

jest.unstable_mockModule('../queues/invoice.queue.js', () => ({
    INVOICE_QUEUE_NAME: 'invoice-processing',
    INVOICE_QUEUE_RATE_LIMIT: { max: 15, duration: 60_000 },
    INVOICE_ENQUEUE_TIMEOUT_MS: 2500,
    buildInvoiceJobId: (id: string, gen: number) => `inv_${id}_g${gen}`,
    closeInvoiceQueue: mockCloseInvoiceQueue,
    isClosedRedisConnectionError: (err: unknown) =>
        err instanceof Error && /connection is closed|econnrefused|timed out/i.test(err.message),
    withTimeout: async <T>(p: Promise<T>) => p,
    getQueueDiagnostics: jest.fn(async () => ({ available: true, counts: {} })),
    redisConnection: {},
    workerRedisConnection: {},
    producerRedisConnection: {},
    getInvoiceQueue: () => mockQueueInstance,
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

const { UserModel } = await import('../models/User/index.js');
const { InvoiceModel } = await import('../models/Invoice/index.js');
const {
    normalizeJobGeneration,
    processInvoice,
    handleInvoiceJobFailure,
} = await import('../workers/invoiceWorker.js');
const {
    reconcilePendingInvoiceEnqueues,
    reconcileStuckProcessingInvoices,
    tryEnqueueInvoiceJob,
} = await import('../services/invoiceEnqueue.service.js');

const createUser = async (phone: string) =>
    UserModel.create({ phone, user_name: `User ${phone}` });

const tinyPngBuffer = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);

describe('Phase 2.2 — Reliability, Claim Recovery & Stream Safety', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockGetInvoiceObjectBuffer.mockResolvedValue({ buffer: tinyPngBuffer, contentType: 'image/png' });
        mockQueueAdd.mockResolvedValue({ id: 'job-1' });
        mockQueueGetJob.mockResolvedValue(null);
        mockExtractInvoice.mockResolvedValue({
            supplier_name: 'Recovered Sup',
            invoice_number: 'REC-1',
            invoice_date: '2026-10-15',
            total_amount: 500,
        });
    });

    it('should treat generation-less legacy jobs strictly as gen 1 and reject malformed generations', async () => {
        expect(normalizeJobGeneration(undefined)).toBe(1);
        expect(normalizeJobGeneration(null)).toBe(1);
        expect(normalizeJobGeneration(0)).toBeNull();
        expect(normalizeJobGeneration(-2)).toBeNull();
        expect(normalizeJobGeneration(1.5)).toBeNull();
        expect(normalizeJobGeneration('2')).toBeNull();

        const user = await createUser('9500000001');
        const inv = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/gen2.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            processing_generation: 2,
            enqueue_state: 'ENQUEUED',
        });

        // Legacy job with NO generation must NOT touch gen-2 invoice
        const runLegacy = await processInvoice({ data: { invoiceId: String(inv._id) } });
        expect(runLegacy.updated).toBe(false);
        expect(mockGetInvoiceObjectBuffer).not.toHaveBeenCalled();

        const failLegacy = await handleInvoiceJobFailure(
            { data: { invoiceId: String(inv._id) }, attemptsMade: 3, opts: { attempts: 3 } },
            new Error('Legacy failure')
        );
        expect(failLegacy).toBe(false);
        expect((await InvoiceModel.findById(inv._id))?.ocr_status).toBe('PROCESSING');

        // Malformed generation must be ignored
        const failMalformed = await handleInvoiceJobFailure(
            { data: { invoiceId: String(inv._id), generation: -1 }, attemptsMade: 3, opts: { attempts: 3 } },
            new Error('Bad generation failure')
        );
        expect(failMalformed).toBe(false);
    });

    it('should protect active OCR claim from delayed same-generation failure and recover expired crashed claim', async () => {
        const user = await createUser('9500000002');
        const inv = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/crash.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            processing_generation: 1,
            enqueue_state: 'ENQUEUED',
            ocr_claim_id: 'active-claim-1',
            ocr_claimed_until: new Date(Date.now() + 60_000),
        });

        // Delayed same-generation failure without matching claim must NOT overwrite active claim
        const failed = await handleInvoiceJobFailure(
            { data: { invoiceId: String(inv._id), generation: 1 }, attemptsMade: 3, opts: { attempts: 3 } },
            new Error('Delayed failure')
        );
        expect(failed).toBe(false);

        // Active claim contention throws retryable error instead of returning silent success
        await expect(
            processInvoice({ data: { invoiceId: String(inv._id), generation: 1 } })
        ).rejects.toThrow(/claim is currently held/i);

        // Expire claim to simulate worker crash — recovery re-claims and succeeds
        await InvoiceModel.updateOne(
            { _id: inv._id },
            { $set: { ocr_claimed_until: new Date(Date.now() - 1000) } }
        );

        const recovered = await processInvoice({ data: { invoiceId: String(inv._id), generation: 1 } });
        expect(recovered.updated).toBe(true);
        expect((await InvoiceModel.findById(inv._id))?.ocr_status).toBe('NEEDS_REVIEW');
    });

    it('should recover stuck completed BullMQ job and skip unknown states conservatively', async () => {
        const user = await createUser('9500000003');
        const old = new Date(Date.now() - 30 * 60 * 1000);
        const invCompleted = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/comp.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            processing_generation: 1,
            enqueue_state: 'ENQUEUED',
            enqueued_at: old,
        });

        mockQueueGetJob.mockResolvedValueOnce({ getState: async () => 'unknown' });
        const unknownSweep = await reconcileStuckProcessingInvoices({ staleAfterMs: 15 * 60 * 1000 });
        expect(unknownSweep.skippedUnknown).toBe(1);
        expect(unknownSweep.transitioned).toBe(0);

        mockQueueGetJob.mockResolvedValueOnce({ getState: async () => 'completed' });
        const completedSweep = await reconcileStuckProcessingInvoices({ staleAfterMs: 15 * 60 * 1000 });
        expect(completedSweep.transitioned).toBe(1);
        expect((await InvoiceModel.findById(invCompleted._id))?.failure_code).toBe('JOB_STALLED');
    });

    it('should reconcile legacy missing-generation pending records and swallow Mongo bookkeeping failure after Redis accepts', async () => {
        const user = await createUser('9500000004');
        const { insertedId } = await InvoiceModel.collection.insertOne({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/leg-pend.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            enqueue_state: 'PENDING',
            payment_id: null,
        });

        const recon = await reconcilePendingInvoiceEnqueues({ batchSize: 5 });
        expect(recon).toEqual({ claimed: 1, enqueued: 1, failed: 0 });
        expect((await InvoiceModel.findById(insertedId))?.enqueue_state).toBe('ENQUEUED');

        // Bookkeeping failure after Redis accepts job must not throw
        const updateSpy = jest
            .spyOn(InvoiceModel, 'updateOne')
            .mockRejectedValueOnce(new Error('Mongo transient write failure'));

        const res = await tryEnqueueInvoiceJob({ invoiceId: String(insertedId), generation: 1 });
        updateSpy.mockRestore();
        expect(res.enqueued).toBe(true);
        expect(res.bookkeepingError).toContain('Mongo transient write failure');
    });

    it('should destroy and reject oversized streams without Content-Length and stalled streams on timeout', async () => {
        // Oversized stream without Content-Length
        let oversizeDestroyed = false;
        const oversizeStream = new Readable({
            read() {
                this.push(Buffer.alloc(1024));
            },
        });
        const origDestroy = oversizeStream.destroy.bind(oversizeStream);
        oversizeStream.destroy = ((err?: Error) => {
            oversizeDestroyed = true;
            return origDestroy(err);
        }) as typeof oversizeStream.destroy;

        await expect(realS3.readS3BodyWithBounds(oversizeStream, 512)).rejects.toThrow(
            /exceeds maximum allowed size/i
        );
        expect(oversizeDestroyed).toBe(true);

        // Stalled stream aborted by timeout
        let stalledDestroyed = false;
        const stalledStream = new Readable({
            read() {
                // Intentionally never pushes data
            },
        });
        const origStallDestroy = stalledStream.destroy.bind(stalledStream);
        stalledStream.destroy = ((err?: Error) => {
            stalledDestroyed = true;
            return origStallDestroy(err);
        }) as typeof stalledStream.destroy;

        const controller = new AbortController();
        setTimeout(() => controller.abort(), 30);

        await expect(
            realS3.readS3BodyWithBounds(stalledStream, 1024, controller.signal)
        ).rejects.toThrow(/timed out/i);
        expect(stalledDestroyed).toBe(true);
    });

    it('should recycle only the exact failed Queue instance on closed-connection error', async () => {
        const user = await createUser('9500000005');
        const inv = await InvoiceModel.create({
            user_id: user._id,
            image_url: `users/${user._id}/invoices/recycle.png`,
            status: 'PROCESSING',
            ocr_status: 'PROCESSING',
            payment_status: 'NOT_APPLICABLE',
            processing_generation: 1,
            enqueue_state: 'PENDING',
        });

        mockQueueAdd.mockRejectedValueOnce(new Error('Connection is closed.'));
        const res = await tryEnqueueInvoiceJob({
            invoiceId: String(inv._id),
            generation: 1,
        });
        expect(res.enqueued).toBe(false);
        expect(mockCloseInvoiceQueue).toHaveBeenCalledTimes(1);
        expect(mockCloseInvoiceQueue).toHaveBeenCalledWith(mockQueueInstance);
    });
});
