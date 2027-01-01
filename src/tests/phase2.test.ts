import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';

const mockUploadFileToS3 = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetFileViewUrl = jest.fn<(...args: unknown[]) => Promise<string>>();
const mockDeleteFileFromS3 = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetInvoiceObjectBuffer = jest.fn<(...args: unknown[]) => Promise<{ buffer: Buffer; contentType?: string }>>();
const mockQueueAdd = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueueCounts = jest.fn<(...args: unknown[]) => Promise<Record<string, number>>>();
const mockExtractInvoice = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
const mockFirebaseSend = jest.fn<(...args: unknown[]) => Promise<string>>();

jest.unstable_mockModule('../utils/AWS_S3.js', () => ({
    buildUserScopedS3Key: (userId: string, category: string, mimeType: string) => {
        const ext = mimeType === 'application/pdf' ? '.pdf' : '.png';
        return `users/${userId}/${category}/${new mongoose.Types.ObjectId().toString()}${ext}`;
    },
    uploadFileToS3: mockUploadFileToS3,
    getFileViewUrl: mockGetFileViewUrl,
    deleteFileFromS3: mockDeleteFileFromS3,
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
    getQueueDiagnostics: jest.fn(async () => {
        try {
            const counts = await mockQueueCounts();
            return { available: true, name: 'invoice-processing', counts };
        } catch {
            return { available: false, name: 'invoice-processing', error: 'Redis down' };
        }
    }),
    redisConnection: {},
    workerRedisConnection: {},
    producerRedisConnection: {},
    getInvoiceQueue: () => ({
        add: mockQueueAdd,
        getJob: jest.fn(async () => null),
    }),
}));

jest.unstable_mockModule('../utils/firebase.js', () => ({
    default: () => ({
        messaging: () => ({
            send: mockFirebaseSend,
        }),
    }),
}));

const realGemini = await import('../utils/gemini.js');
jest.unstable_mockModule('../utils/gemini.js', () => ({
    OcrExtractionError: realGemini.OcrExtractionError,
    parseAndValidateOcrResponse: realGemini.parseAndValidateOcrResponse,
    extractedInvoiceData: mockExtractInvoice,
}));

const { default: app } = await import('../app.js');
const { UserModel } = await import('../models/User/index.js');
const { SupplierModel } = await import('../models/Supplier/index.js');
const { InvoiceModel } = await import('../models/Invoice/index.js');
const {
    detectLifecycleConflict,
    isInvoicePayable,
    isInvoiceProcessing,
} = await import('../utils/invoiceLifecycle.js');
const {
    reconcilePendingInvoiceEnqueues,
    reconcileStuckProcessingInvoices,
} = await import('../services/invoiceEnqueue.service.js');
const { processInvoice, handleInvoiceJobFailure } = await import('../workers/invoiceWorker.js');
const { notificationService } = await import('../services/notification.service.js');
const { deriveDueDate } = await import('../utils/dueDate.js');

const createUserWithToken = async (phone: string, extra: Record<string, unknown> = {}) => {
    const user = await UserModel.create({ phone, user_name: `User ${phone}`, ...extra });
    const token = user.generateAccessToken(`device-${phone}`);
    return { user, token };
};

const tinyPngBuffer = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);

describe('Phase 2 — Reliable Asynchronous OCR Pipeline', () => {
    beforeEach(async () => {
        jest.clearAllMocks();
        delete process.env.OPS_ADMIN_TOKEN;
        await SupplierModel.syncIndexes();
        await InvoiceModel.syncIndexes();
        mockUploadFileToS3.mockResolvedValue({ ETag: '"etag"' });
        mockGetFileViewUrl.mockImplementation(async (k) => `https://signed.local/${String(k)}`);
        mockDeleteFileFromS3.mockResolvedValue({});
        mockGetInvoiceObjectBuffer.mockResolvedValue({
            buffer: tinyPngBuffer,
            contentType: 'image/png',
        });
        mockQueueAdd.mockResolvedValue({ id: 'job-1' });
        mockQueueCounts.mockResolvedValue({ waiting: 0, active: 0, delayed: 0, failed: 0, completed: 5 });
        mockFirebaseSend.mockResolvedValue('msg-id-1');
        mockExtractInvoice.mockResolvedValue({
            supplier_name: 'Parsed Supplier',
            invoice_number: 'P-100',
            invoice_date: '2026-10-15',
            total_amount: 2500.5,
        });
    });

    describe('Task 1 — Final lifecycle contradictions', () => {
        it('should reject explicit lifecycle fields that disagree with legacy status', async () => {
            const c1 = { status: 'PROCESSING', ocr_status: 'VERIFIED', payment_status: 'UNPAID', payment_id: null };
            const c2 = { status: 'VERIFIED', ocr_status: 'PROCESSING', payment_status: 'NOT_APPLICABLE', payment_id: null };

            expect(detectLifecycleConflict(c1 as never)).toBeTruthy();
            expect(isInvoicePayable(c1 as never)).toBe(false);
            expect(isInvoiceProcessing(c1 as never)).toBe(false);

            expect(detectLifecycleConflict(c2 as never)).toBeTruthy();
            expect(isInvoicePayable(c2 as never)).toBe(false);
            expect(isInvoiceProcessing(c2 as never)).toBe(false);

            // Worker must not process contradictory record
            const { user } = await createUserWithToken('9300000001');
            const { insertedId } = await InvoiceModel.collection.insertOne({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/bad.png`,
                ...c2,
            });
            const result = await processInvoice({ data: { invoiceId: String(insertedId), generation: 1 } });
            expect(result.updated).toBe(false);
            expect(mockGetInvoiceObjectBuffer).not.toHaveBeenCalled();
        });
    });

    describe('Task 2 — Durable enqueue intent & Redis recovery', () => {
        it('should accept upload as 202 PENDING during Redis outage and reconcile after recovery', async () => {
            const { token } = await createUserWithToken('9300000002');
            mockQueueAdd.mockRejectedValueOnce(new Error('ECONNREFUSED Redis down'));

            const uploadRes = await request(app)
                .post('/api/v1/invoices/create')
                .set('Authorization', `Bearer ${token}`)
                .attach('file', tinyPngBuffer, { filename: 'bill.png', contentType: 'image/png' });

            expect(uploadRes.status).toBe(202);
            expect(uploadRes.body.data.enqueue_state).toBe('PENDING');
            expect(uploadRes.body.data.processing_generation).toBe(1);

            const invoiceId = uploadRes.body.data.invoiceId;
            const persisted = await InvoiceModel.findById(invoiceId);
            expect(persisted?.ocr_status).toBe('PROCESSING');
            expect(persisted?.enqueue_state).toBe('PENDING');
            expect(persisted?.enqueue_attempts).toBe(1);

            // Redis recovers — reconciliation enqueues once with deterministic jobId (no s3Url!)
            mockQueueAdd.mockResolvedValueOnce({ id: `inv_${invoiceId}_g1` });
            const recon = await reconcilePendingInvoiceEnqueues({ batchSize: 10 });
            expect(recon).toEqual({ claimed: 1, enqueued: 1, failed: 0 });
            expect(mockQueueAdd).toHaveBeenLastCalledWith(
                'extract-invoice',
                { invoiceId, generation: 1 },
                { jobId: `inv_${invoiceId}_g1` }
            );

            const after = await InvoiceModel.findById(invoiceId);
            expect(after?.enqueue_state).toBe('ENQUEUED');

            // Second reconciliation pass should find nothing pending (no duplicate enqueue)
            const recon2 = await reconcilePendingInvoiceEnqueues({ batchSize: 10 });
            expect(recon2).toEqual({ claimed: 0, enqueued: 0, failed: 0 });
        });
    });

    describe('Task 3 — Direct S3 SDK retrieval & no expiring URLs', () => {
        it('should fetch via S3 SDK ignoring any legacy job s3Url and handle oversized S3 objects', async () => {
            const { user } = await createUserWithToken('9300000003');
            const inv = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/direct.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                enqueue_state: 'ENQUEUED',
            });

            const res = await processInvoice({
                data: {
                    invoiceId: String(inv._id),
                    s3Url: 'https://evil.example.com/should-never-be-fetched',
                },
            });
            expect(res.updated).toBe(true);
            expect(mockGetInvoiceObjectBuffer).toHaveBeenCalledWith(`users/${user._id}/invoices/direct.png`);

            // Oversized download maps to INVALID_OBJECT on terminal failure
            const inv2 = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/huge.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                enqueue_state: 'ENQUEUED',
            });
            const failed = await handleInvoiceJobFailure(
                { data: { invoiceId: String(inv2._id), generation: 1 }, attemptsMade: 3, opts: { attempts: 3 } },
                new Error('S3 object exceeds maximum allowed size (15728640 bytes)')
            );
            expect(failed).toBe(true);
            const updatedInv2 = await InvoiceModel.findById(inv2._id);
            expect(updatedInv2?.failure_code).toBe('INVALID_OBJECT');
        });
    });

    describe('Task 4 — Gemini response validation', () => {
        it('should reject malformed JSON and never turn null/blank/invalid amounts into zero', () => {
            expect(() => realGemini.parseAndValidateOcrResponse('not json')).toThrow(
                realGemini.OcrExtractionError
            );
            expect(() => realGemini.parseAndValidateOcrResponse('[]')).toThrow(
                realGemini.OcrExtractionError
            );

            expect(() =>
                realGemini.parseAndValidateOcrResponse(
                    JSON.stringify({
                        supplier_name: '   ',
                        invoice_number: null,
                        invoice_date: '2026-02-31',
                        total_amount: '',
                    })
                )
            ).toThrow(realGemini.OcrExtractionError);

            const partial = realGemini.parseAndValidateOcrResponse(
                JSON.stringify({
                    supplier_name: 'Partial Vendor',
                    invoice_number: null,
                    invoice_date: '2026-02-31',
                    total_amount: '',
                })
            );
            expect(partial.supplier_name).toBe('Partial Vendor');
            expect(partial.invoice_number).toBeUndefined();
            expect(partial.invoice_date).toBeUndefined();
            expect(partial.total_amount).toBeUndefined();

            const valid = realGemini.parseAndValidateOcrResponse(
                JSON.stringify({
                    supplier_name: 'Kirana Store',
                    invoice_number: 'K-9',
                    invoice_date: '2026-10-05',
                    total_amount: '₹1,250.75',
                })
            );
            expect(valid).toEqual({
                supplier_name: 'Kirana Store',
                invoice_number: 'K-9',
                invoice_date: '2026-10-05',
                total_amount: 1250.75,
            });
        });
    });

    describe('Task 5 — Retry, manual review, stale generations & stuck reconciliation', () => {
        it('should handle concurrent retries safely and reject stale generation writes', async () => {
            const { user, token } = await createUserWithToken('9300000004');
            const inv = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/fail.png`,
                status: 'FAILED',
                ocr_status: 'FAILED',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                failure_code: 'OCR_TIMEOUT',
                enqueue_state: 'NOT_REQUIRED',
            });

            const [r1, r2] = await Promise.all([
                request(app).post(`/api/v1/invoices/${inv._id}/retry`).set('Authorization', `Bearer ${token}`),
                request(app).post(`/api/v1/invoices/${inv._id}/retry`).set('Authorization', `Bearer ${token}`),
            ]);
            expect([r1.status, r2.status].sort()).toEqual([202, 409]);

            const afterRetry = await InvoiceModel.findById(inv._id);
            expect(afterRetry?.processing_generation).toBe(2);
            expect(afterRetry?.ocr_status).toBe('PROCESSING');

            // Stale generation 1 job must be ignored
            const stale = await processInvoice({ data: { invoiceId: String(inv._id), generation: 1 } });
            expect(stale.updated).toBe(false);

            // Generation 2 succeeds
            const fresh = await processInvoice({ data: { invoiceId: String(inv._id), generation: 2 } });
            expect(fresh.updated).toBe(true);
        });

        it('should move failed invoice to manual review and verify atomically without duplicate records', async () => {
            const { user, token } = await createUserWithToken('9300000005');
            const inv = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/manual.png`,
                status: 'FAILED',
                ocr_status: 'FAILED',
                payment_status: 'NOT_APPLICABLE',
                processing_generation: 1,
                failure_code: 'OCR_UNREADABLE',
            });

            const manualRes = await request(app)
                .post(`/api/v1/invoices/${inv._id}/manual-review`)
                .set('Authorization', `Bearer ${token}`);
            expect(manualRes.status).toBe(200);
            expect(manualRes.body.data.ocr_status).toBe('NEEDS_REVIEW');

            const verifyRes = await request(app)
                .put(`/api/v1/invoices/${inv._id}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send({
                    merchant: 'Manual Entry Co',
                    total: 750,
                    date: '2026-10-10',
                    invoice_number: 'MAN-1',
                });
            expect(verifyRes.status).toBe(200);
            expect(verifyRes.body.data.ocr_status).toBe('VERIFIED');
            expect(await InvoiceModel.countDocuments({ user_id: user._id })).toBe(1);
        });

        it('should transition stuck PROCESSING invoices to FAILED with JOB_STALLED', async () => {
            const { user } = await createUserWithToken('9300000006');
            const oldTime = new Date(Date.now() - 30 * 60 * 1000);
            const stuck = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/stuck.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                enqueue_state: 'ENQUEUED',
                enqueued_at: oldTime,
            });

            const res = await reconcileStuckProcessingInvoices({ staleAfterMs: 15 * 60 * 1000 });
            expect(res.transitioned).toBe(1);

            const after = await InvoiceModel.findById(stuck._id);
            expect(after?.ocr_status).toBe('FAILED');
            expect(after?.failure_code).toBe('JOB_STALLED');
        });
    });

    describe('Task 6 — FCM routing payload, clearing & invalid token handling', () => {
        it('should include routing payload, swallow delivery errors, and clear tokens safely', async () => {
            const { user, token } = await createUserWithToken('9300000007', { fcmToken: 'old-token' });

            await notificationService.sendInvoiceReadyNotification('old-token', 'Acme', 'inv-123', String(user._id));
            expect(mockFirebaseSend).toHaveBeenCalledWith(
                expect.objectContaining({
                    token: 'old-token',
                    notification: {
                        title: 'Invoice ready for review',
                        body: 'Open SmartBill to review your uploaded invoice.',
                    },
                    data: {
                        type: 'INVOICE_READY',
                        screen: 'verification',
                        invoiceId: 'inv-123',
                        accountId: String(user._id),
                    },
                })
            );

            // Permanent invalid token clears only if still equal to stale token
            mockFirebaseSend.mockRejectedValueOnce(
                Object.assign(new Error('Unregistered'), { code: 'messaging/registration-token-not-registered' })
            );
            const result = await notificationService.sendInvoiceReadyNotification(
                'old-token',
                'Acme',
                'inv-123',
                String(user._id)
            );
            expect(result.sent).toBe(false);
            expect(result.invalidTokenCleared).toBe(true);
            expect((await UserModel.findById(user._id))?.fcmToken).toBeNull();

            // updateFcmToken with null clears registered token
            await UserModel.updateOne({ _id: user._id }, { $set: { fcmToken: 'new-token' } });
            const clearRes = await request(app)
                .post('/api/v1/users/update-fcm-token')
                .set('Authorization', `Bearer ${token}`)
                .send({ fcmToken: null });
            expect(clearRes.status).toBe(200);
            expect((await UserModel.findById(user._id))?.fcmToken).toBeNull();
        });
    });

    describe('Task 7 — Independent due_date & eligible reminders', () => {
        it('should derive due_date independently and exclude historical invoices without due_date from reminders', async () => {
            const { user, token } = await createUserWithToken('9300000008', { bill_expiry_days: 15 });

            const invDerived = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/d1.png`,
                merchant: 'Due Sup',
                invoice_date: new Date('2026-10-01'),
                total_amount: 400,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
            });

            const verifyDerived = await request(app)
                .put(`/api/v1/invoices/${invDerived._id}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send({ merchant: 'Due Sup', total: 400, date: '2026-10-01' });
            expect(verifyDerived.status).toBe(200);
            expect(new Date(verifyDerived.body.data.due_date).toISOString()).toBe(
                deriveDueDate(new Date('2026-10-01'), 15).toISOString()
            );

            // Historical unpaid invoice WITHOUT due_date must be excluded from eligible reminders
            await InvoiceModel.collection.insertOne({
                user_id: user._id,
                total_amount: 300,
                image_url: `users/${user._id}/invoices/hist.png`,
                status: 'unpaid',
                payment_id: null,
            });

            const remindersRes = await request(app)
                .get('/api/v1/invoices/reminders/eligible')
                .set('Authorization', `Bearer ${token}`);
            expect(remindersRes.status).toBe(200);
            expect(remindersRes.body.data).toHaveLength(1);
            expect(remindersRes.body.data[0]._id).toBe(String(invDerived._id));
        });
    });

    describe('Task 8 — Protected observability endpoint', () => {
        it('should return queue diagnostics and enforce OPS_ADMIN_TOKEN when configured', async () => {
            const { token } = await createUserWithToken('9300000009');
            process.env.OPS_ADMIN_TOKEN = 'secret-ops-token';

            const denied = await request(app)
                .get('/api/v1/invoices/ops/status')
                .set('Authorization', `Bearer ${token}`);
            expect(denied.status).toBe(403);

            const allowed = await request(app)
                .get('/api/v1/invoices/ops/status')
                .set('Authorization', `Bearer ${token}`)
                .set('x-ops-token', 'secret-ops-token');
            expect(allowed.status).toBe(200);
            expect(allowed.body.data.queue.available).toBe(true);
            expect(allowed.body.data.invoices).toBeDefined();
            expect(allowed.body.data.workerMetrics.available).toBe(false);
        });
    });
});
