import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import request from 'supertest';
import fs from 'fs';
import mongoose from 'mongoose';

const mockUploadFileToS3 = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetFileViewUrl = jest.fn<(...args: unknown[]) => Promise<string>>();
const mockDeleteFileFromS3 = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueueAdd = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockExtractInvoice = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
const mockSendReadyNotification = jest.fn<(...args: unknown[]) => Promise<void>>();

jest.unstable_mockModule('../utils/AWS_S3.js', () => ({
    buildUserScopedS3Key: (userId: string, category: string, mimeType: string) => {
        const extMap: Record<string, string> = {
            'image/jpeg': '.jpg',
            'image/png': '.png',
            'image/webp': '.webp',
            'application/pdf': '.pdf',
        };
        const ext = extMap[mimeType] || '';
        return `users/${userId}/${category}/${new mongoose.Types.ObjectId().toString()}${ext}`;
    },
    uploadFileToS3: mockUploadFileToS3,
    getFileViewUrl: mockGetFileViewUrl,
    deleteFileFromS3: mockDeleteFileFromS3,
    getInvoiceObjectBuffer: jest.fn(async () => ({ buffer: tinyPngBuffer, contentType: 'image/png' })),
}));

jest.unstable_mockModule('../queues/invoice.queue.js', () => ({
    INVOICE_QUEUE_NAME: 'invoice-processing',
    INVOICE_QUEUE_RATE_LIMIT: { max: 15, duration: 60_000 },
    INVOICE_ENQUEUE_TIMEOUT_MS: 2500,
    buildInvoiceJobId: (id: string, gen: number) => `inv_${id}_g${gen}`,
    closeInvoiceQueue: jest.fn(async () => undefined),
    isClosedRedisConnectionError: jest.fn(() => false),
    withTimeout: async <T>(p: Promise<T>) => p,
    getQueueDiagnostics: jest.fn(async () => ({ available: true, counts: {} })),
    redisConnection: {},
    workerRedisConnection: {},
    producerRedisConnection: {},
    getInvoiceQueue: () => ({ add: mockQueueAdd }),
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

jest.unstable_mockModule('../services/notification.service.js', () => ({
    notificationService: {
        sendInvoiceReadyNotification: mockSendReadyNotification,
    },
    sendDueBillNotification: jest.fn(),
}));

const { default: app } = await import('../app.js');
const { UserModel } = await import('../models/User/index.js');
const { SupplierModel } = await import('../models/Supplier/index.js');
const { InvoiceModel } = await import('../models/Invoice/index.js');
const { migrateInvoiceLifecycle } = await import('../scripts/migrateInvoiceLifecycle.js');
const {
    PRIVATE_UPLOAD_TEMP_DIR,
    resolvePrivateUploadTempDir,
} = await import('../middleware/multer.middleware.js');
const { processInvoice, handleInvoiceJobFailure } = await import('../workers/invoiceWorker.js');
const {
    isInvoicePayable,
    resolveInvoiceLifecycle,
} = await import('../utils/invoiceLifecycle.js');
const {
    parseRequiredDate,
    parseMonetaryAmount,
    parseInvoiceIdList,
    computeUpdatedBalance,
    MAX_INVOICES_PER_PAYMENT,
} = await import('../utils/validation.js');

const createUserWithToken = async (phone: string, fcmToken?: string) => {
    const user = await UserModel.create({
        phone,
        user_name: `User ${phone}`,
        ...(fcmToken ? { fcmToken } : {}),
    });
    const token = user.generateAccessToken(`device-${phone}`);
    return { user, token };
};

const tinyPngBuffer = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);

const tinyPdfBuffer = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'ascii');

describe('Phase 1.1 — Independent Review Corrections', () => {
    beforeEach(async () => {
        jest.clearAllMocks();
        await SupplierModel.syncIndexes();
        await InvoiceModel.syncIndexes();
        mockUploadFileToS3.mockResolvedValue({ ETag: '"mock-etag"' });
        mockGetFileViewUrl.mockImplementation(async (key) => `https://signed.local/${String(key)}`);
        mockDeleteFileFromS3.mockResolvedValue({});
        mockQueueAdd.mockResolvedValue({ id: 'job-1' });
        mockSendReadyNotification.mockResolvedValue(undefined);
        mockExtractInvoice.mockResolvedValue({
            supplier_name: 'OCR Merchant',
            invoice_number: 'OCR-1',
            invoice_date: '2026-10-10',
            total_amount: 1234.5,
        });
    });

    describe('1. Legacy invoice compatibility (pre-migration raw MongoDB docs)', () => {
        it('should not hydrate historical documents with PROCESSING/NOT_APPLICABLE defaults', async () => {
            const { user, token } = await createUserWithToken('9100000001');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Legacy Co',
                total_due: 2500,
            });

            const { insertedId: unpaidId } = await InvoiceModel.collection.insertOne({
                user_id: user._id,
                supplier_id: supplier._id,
                merchant: 'Legacy Co',
                invoice_number: 'LEG-UNPAID',
                invoice_date: new Date('2026-09-01'),
                total_amount: 2500,
                image_url: `users/${user._id}/invoices/leg-unpaid.png`,
                status: 'unpaid',
                payment_id: null,
                ledger_applied: true,
            });

            const { insertedId: reviewId } = await InvoiceModel.collection.insertOne({
                user_id: user._id,
                merchant: 'Legacy Review',
                invoice_number: 'LEG-REV',
                invoice_date: new Date('2026-09-02'),
                total_amount: 800,
                image_url: `users/${user._id}/invoices/leg-rev.png`,
                status: 'NEEDS_REVIEW',
                payment_id: null,
                ledger_applied: false,
            });

            const { insertedId: paidId } = await InvoiceModel.collection.insertOne({
                user_id: user._id,
                supplier_id: supplier._id,
                total_amount: 900,
                image_url: `users/${user._id}/invoices/leg-paid.png`,
                status: 'paid',
                payment_id: new mongoose.Types.ObjectId(),
            });

            // Hydrated Mongoose docs must NOT overwrite legacy status with PROCESSING
            const hydratedUnpaid = await InvoiceModel.findById(unpaidId);
            expect(hydratedUnpaid?.ocr_status).toBeUndefined();
            expect(hydratedUnpaid?.payment_status).toBeUndefined();
            expect(isInvoicePayable(hydratedUnpaid!)).toBe(true);
            expect(resolveInvoiceLifecycle(hydratedUnpaid!)).toEqual({
                ocr_status: 'VERIFIED',
                payment_status: 'UNPAID',
            });

            const hydratedPaid = await InvoiceModel.findById(paidId);
            expect(isInvoicePayable(hydratedPaid!)).toBe(false);

            // Historical NEEDS_REVIEW remains verifiable without running migration
            const verifyRes = await request(app)
                .put(`/api/v1/invoices/${reviewId}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send({
                    merchant: 'Legacy Review',
                    total: 800,
                    date: '2026-09-02',
                    invoice_number: 'LEG-REV',
                });
            expect(verifyRes.status).toBe(200);
            expect(verifyRes.body.data.ocr_status).toBe('VERIFIED');
            expect(verifyRes.body.data.payment_status).toBe('UNPAID');

            // Historical unpaid remains payable and persists both lifecycle fields on settlement
            const payRes = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${token}`)
                .field('supplier_id', String(supplier._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(unpaidId)]))
                .attach('file', tinyPngBuffer, { filename: 'proof.png', contentType: 'image/png' });
            expect(payRes.status).toBe(200);

            const settled = await InvoiceModel.findById(unpaidId);
            expect(settled?.ocr_status).toBe('VERIFIED');
            expect(settled?.payment_status).toBe('PAID');
            expect(settled?.status).toBe('paid');
        });

        it('should never treat contradictory or linked-payment records as payable', () => {
            expect(
                isInvoicePayable({
                    ocr_status: 'VERIFIED',
                    payment_status: 'UNPAID',
                    status: 'VERIFIED',
                    payment_id: new mongoose.Types.ObjectId(),
                })
            ).toBe(false);

            expect(
                isInvoicePayable({
                    ocr_status: 'VERIFIED',
                    payment_status: 'UNPAID',
                    status: 'paid',
                    payment_id: null,
                })
            ).toBe(false);

            expect(
                isInvoicePayable({
                    ocr_status: 'NEEDS_REVIEW',
                    payment_status: 'UNPAID',
                    status: 'NEEDS_REVIEW',
                    payment_id: null,
                })
            ).toBe(false);
        });
    });

    describe('2. Legacy /invoices/save security', () => {
        it('should reject arbitrary keys, payment keys, and nonexistent uploads', async () => {
            const { user, token } = await createUserWithToken('9100000002');
            const baseBody = {
                supplier_name: 'Sup',
                invoice_number: 'INV-1',
                invoice_date: '2026-10-01',
                total_amount: 500,
            };

            const arbitrary = await request(app)
                .post('/api/v1/invoices/save')
                .set('Authorization', `Bearer ${token}`)
                .send({ ...baseBody, invoice_url: 'other/path/file.png' });
            expect(arbitrary.status).toBe(403);

            const paymentProof = await request(app)
                .post('/api/v1/invoices/save')
                .set('Authorization', `Bearer ${token}`)
                .send({ ...baseBody, invoice_url: `users/${user._id}/payments/proof.png` });
            expect(paymentProof.status).toBe(403);

            const nonexistent = await request(app)
                .post('/api/v1/invoices/save')
                .set('Authorization', `Bearer ${token}`)
                .send({ ...baseBody, invoice_url: `users/${user._id}/invoices/does-not-exist.png` });
            expect(nonexistent.status).toBe(404);
        });

        it('should route existing NEEDS_REVIEW upload through atomic verification and block duplicate use with different invoice_number', async () => {
            const { user, token } = await createUserWithToken('9100000003');
            const uploadKey = `users/${user._id}/invoices/existing-upload.png`;

            await InvoiceModel.create({
                user_id: user._id,
                image_url: uploadKey,
                merchant: 'Upload Sup',
                invoice_date: new Date('2026-10-01'),
                total_amount: 1500,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
                ledger_applied: false,
            });

            const payload = {
                supplier_name: 'Upload Sup',
                invoice_number: 'INV-A',
                invoice_date: '2026-10-01',
                total_amount: 1500,
                invoice_url: uploadKey,
            };

            const [r1, r2] = await Promise.all([
                request(app)
                    .post('/api/v1/invoices/save')
                    .set('Authorization', `Bearer ${token}`)
                    .send(payload),
                request(app)
                    .post('/api/v1/invoices/save')
                    .set('Authorization', `Bearer ${token}`)
                    .send(payload),
            ]);

            expect([r1.status, r2.status].sort()).toEqual([200, 201]);

            const conflict = await request(app)
                .post('/api/v1/invoices/save')
                .set('Authorization', `Bearer ${token}`)
                .send({ ...payload, invoice_number: 'INV-DIFFERENT' });
            expect(conflict.status).toBe(409);

            const invoices = await InvoiceModel.find({ user_id: user._id });
            expect(invoices).toHaveLength(1);

            const supplier = await SupplierModel.findOne({ user_id: user._id, supplier_name: 'Upload Sup' });
            expect(supplier?.total_due).toBe(1500);
        });
    });

    describe('3. Stale worker state protection', () => {
        const originalFetch = global.fetch;

        beforeEach(() => {
            global.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: { get: () => 'image/png' },
                arrayBuffer: async () => tinyPngBuffer.buffer.slice(0),
            })) as unknown as typeof fetch;
        });

        afterEach(() => {
            global.fetch = originalFetch;
        });

        it('should ignore duplicate OCR execution and terminal failure after completion or verification', async () => {
            const { user } = await createUserWithToken('9100000004', 'fcm-token-1');
            const invoice = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/worker.png`,
                status: 'PROCESSING',
                ocr_status: 'PROCESSING',
                payment_status: 'NOT_APPLICABLE',
                ledger_applied: false,
            });

            const job = {
                data: {
                    invoiceId: String(invoice._id),
                    s3Url: 'https://signed.local/test.png',
                    mimeType: 'image/png',
                },
                attemptsMade: 3,
                opts: { attempts: 3 },
            };

            const first = await processInvoice(job);
            expect(first.updated).toBe(true);
            expect(mockSendReadyNotification).toHaveBeenCalledTimes(1);

            // Duplicate OCR run must not overwrite NEEDS_REVIEW or re-notify
            const dup = await processInvoice(job);
            expect(dup.updated).toBe(false);
            expect(mockSendReadyNotification).toHaveBeenCalledTimes(1);

            // Terminal failure after NEEDS_REVIEW must not overwrite to FAILED
            const failedAfterReview = await handleInvoiceJobFailure(job, new Error('Late failure'));
            expect(failedAfterReview).toBe(false);

            const stillReview = await InvoiceModel.findById(invoice._id);
            expect(stillReview?.ocr_status).toBe('NEEDS_REVIEW');

            // Simulate user verification mid-flight before late worker write
            await InvoiceModel.updateOne(
                { _id: invoice._id },
                {
                    $set: {
                        ocr_status: 'VERIFIED',
                        payment_status: 'UNPAID',
                        status: 'VERIFIED',
                        ledger_applied: true,
                    },
                }
            );

            const lateFailure = await handleInvoiceJobFailure(job, new Error('Very late failure'));
            expect(lateFailure).toBe(false);

            const verified = await InvoiceModel.findById(invoice._id);
            expect(verified?.ocr_status).toBe('VERIFIED');
            expect(verified?.ledger_applied).toBe(true);
        });
    });

    describe('4. Supplier invoice list filtering', () => {
        it('should return only verified and historically approved/paid invoices', async () => {
            const { user, token } = await createUserWithToken('9100000005');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Mixed Supplier',
                total_due: 500,
            });

            await InvoiceModel.insertMany([
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 100,
                    image_url: 'u/proc.png',
                    status: 'PROCESSING',
                    ocr_status: 'PROCESSING',
                    payment_status: 'NOT_APPLICABLE',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 200,
                    image_url: 'u/rev.png',
                    status: 'NEEDS_REVIEW',
                    ocr_status: 'NEEDS_REVIEW',
                    payment_status: 'NOT_APPLICABLE',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 300,
                    image_url: 'u/fail.png',
                    status: 'FAILED',
                    ocr_status: 'FAILED',
                    payment_status: 'NOT_APPLICABLE',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 500,
                    image_url: 'u/ver-unpaid.png',
                    status: 'VERIFIED',
                    ocr_status: 'VERIFIED',
                    payment_status: 'UNPAID',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 400,
                    image_url: 'u/ver-paid.png',
                    status: 'VERIFIED',
                    ocr_status: 'VERIFIED',
                    payment_status: 'PAID',
                },
            ]);

            const res = await request(app)
                .get(`/api/v1/invoices/supplier/${supplier._id}`)
                .set('Authorization', `Bearer ${token}`);

            expect(res.status).toBe(200);
            const urls = (res.body.data as Array<{ image_url: string }>).map((i) => i.image_url).sort();
            expect(urls).toEqual(['u/ver-paid.png', 'u/ver-unpaid.png']);
        });
    });

    describe('5. Concurrent new-supplier verification & ambiguous S3 commit cleanup', () => {
        it('should create exactly one supplier when verifying two invoices concurrently for a new supplier', async () => {
            const { user, token } = await createUserWithToken('9100000006');
            const [inv1, inv2] = await InvoiceModel.insertMany([
                {
                    user_id: user._id,
                    merchant: 'Brand New Supplier',
                    invoice_number: 'BN-1',
                    invoice_date: new Date('2026-10-01'),
                    total_amount: 100.1,
                    image_url: `users/${user._id}/invoices/bn1.png`,
                    status: 'NEEDS_REVIEW',
                    ocr_status: 'NEEDS_REVIEW',
                    payment_status: 'NOT_APPLICABLE',
                    ledger_applied: false,
                },
                {
                    user_id: user._id,
                    merchant: 'Brand New Supplier',
                    invoice_number: 'BN-2',
                    invoice_date: new Date('2026-10-02'),
                    total_amount: 200.2,
                    image_url: `users/${user._id}/invoices/bn2.png`,
                    status: 'NEEDS_REVIEW',
                    ocr_status: 'NEEDS_REVIEW',
                    payment_status: 'NOT_APPLICABLE',
                    ledger_applied: false,
                },
            ]);

            const [res1, res2] = await Promise.all([
                request(app)
                    .put(`/api/v1/invoices/${inv1._id}/verify`)
                    .set('Authorization', `Bearer ${token}`)
                    .send({ merchant: 'Brand New Supplier', total: 100.1, date: '2026-10-01', invoice_number: 'BN-1' }),
                request(app)
                    .put(`/api/v1/invoices/${inv2._id}/verify`)
                    .set('Authorization', `Bearer ${token}`)
                    .send({ merchant: 'Brand New Supplier', total: 200.2, date: '2026-10-02', invoice_number: 'BN-2' }),
            ]);

            expect([res1.status, res2.status]).toEqual([200, 200]);

            const suppliers = await SupplierModel.find({
                user_id: user._id,
                supplier_name: 'Brand New Supplier',
            });
            expect(suppliers).toHaveLength(1);
            expect(suppliers[0].total_due).toBe(300.3);
        });

        it('should preserve S3 proof object when transaction commit outcome is uncertain', async () => {
            const { user, token } = await createUserWithToken('9100000007');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Uncertain Supplier',
                total_due: 500,
            });
            const inv = await InvoiceModel.create({
                user_id: user._id,
                supplier_id: supplier._id,
                total_amount: 500,
                image_url: `users/${user._id}/invoices/unc.png`,
                status: 'VERIFIED',
                ocr_status: 'VERIFIED',
                payment_status: 'UNPAID',
                ledger_applied: true,
            });

            const originalStartSession = mongoose.startSession.bind(mongoose);
            const startSessionSpy = jest
                .spyOn(mongoose, 'startSession')
                .mockImplementationOnce(async () => {
                    const realSession = await originalStartSession();
                    jest.spyOn(realSession, 'withTransaction').mockRejectedValueOnce(
                        Object.assign(new Error('Simulated ambiguous commit'), {
                            errorLabels: ['UnknownTransactionCommitResult'],
                        })
                    );
                    return realSession;
                });

            const res = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${token}`)
                .field('supplier_id', String(supplier._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(inv._id)]))
                .attach('file', tinyPngBuffer, { filename: 'proof.png', contentType: 'image/png' });

            startSessionSpy.mockRestore();

            expect(res.status).toBe(500);
            expect(mockDeleteFileFromS3).not.toHaveBeenCalled();
        });
    });

    describe('6. Validation hardening', () => {
        it('should reject invalid calendar dates, case-insensitive duplicates, and unsafe monetary precision', () => {
            expect(() => parseRequiredDate('2026-02-31')).toThrow();
            expect(() => parseRequiredDate('2026-04-31')).toThrow();
            expect(() => parseRequiredDate('2025-02-29')).toThrow();
            expect(parseRequiredDate('2024-02-29').toISOString()).toContain('2024-02-29');

            const oid = new mongoose.Types.ObjectId().toString();
            expect(() => parseInvoiceIdList([oid.toLowerCase(), oid.toUpperCase()])).toThrow();

            const tooMany = Array.from({ length: MAX_INVOICES_PER_PAYMENT + 1 }, () =>
                new mongoose.Types.ObjectId().toString()
            );
            expect(() => parseInvoiceIdList(tooMany)).toThrow();

            expect(() => parseMonetaryAmount('99999999999999999.99')).toThrow();
            expect(computeUpdatedBalance(0.1, 0.2)).toBe(0.3);
        });
    });

    describe('7. Upload signature, PDF separation & static /temp blocking', () => {
        it('should reject spoofed MIME types, invalid PDFs, and invoice PDFs while cleaning temp files', async () => {
            const { token } = await createUserWithToken('9100000008');
            const beforeFiles = fs.existsSync(PRIVATE_UPLOAD_TEMP_DIR)
                ? new Set(fs.readdirSync(PRIVATE_UPLOAD_TEMP_DIR))
                : new Set<string>();

            const spoofedPng = await request(app)
                .post('/api/v1/invoices/create')
                .set('Authorization', `Bearer ${token}`)
                .attach('file', Buffer.from('<html>not a png</html>'), {
                    filename: 'fake.png',
                    contentType: 'image/png',
                });
            expect(spoofedPng.status).toBe(400);

            const pdfInvoice = await request(app)
                .post('/api/v1/invoices/create')
                .set('Authorization', `Bearer ${token}`)
                .attach('file', tinyPdfBuffer, {
                    filename: 'invoice.pdf',
                    contentType: 'application/pdf',
                });
            expect(pdfInvoice.status).toBe(400);

            if (fs.existsSync(PRIVATE_UPLOAD_TEMP_DIR)) {
                const leftover = fs.readdirSync(PRIVATE_UPLOAD_TEMP_DIR).filter((f) => !beforeFiles.has(f));
                expect(leftover).toHaveLength(0);
            }
        });

        it('should accept valid PDF payment proof, refuse public temp dir config, and block /temp route', async () => {
            const { user, token } = await createUserWithToken('9100000009');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'PDF Supplier',
                total_due: 250,
            });
            const inv = await InvoiceModel.create({
                user_id: user._id,
                supplier_id: supplier._id,
                total_amount: 250,
                image_url: `users/${user._id}/invoices/pdf-inv.png`,
                status: 'VERIFIED',
                ocr_status: 'VERIFIED',
                payment_status: 'UNPAID',
                ledger_applied: true,
            });

            const res = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${token}`)
                .field('supplier_id', String(supplier._id))
                .field('method', 'NetBanking')
                .field('invoice_ids', JSON.stringify([String(inv._id)]))
                .attach('file', tinyPdfBuffer, {
                    filename: 'receipt.pdf',
                    contentType: 'application/pdf',
                });
            expect(res.status).toBe(200);

            expect(() => resolvePrivateUploadTempDir('public/temp')).toThrow();
            expect((await request(app).get('/temp/temp.txt')).status).toBe(404);
        });
    });

    describe('8. Migration safety & conflict reporting', () => {
        it('should report conflicts without modifying them and skip concurrently updated docs', async () => {
            const { user } = await createUserWithToken('9100000010');

            await InvoiceModel.collection.insertOne({
                user_id: user._id,
                total_amount: 100,
                image_url: 'u/conflict.png',
                status: 'NEEDS_REVIEW',
                payment_id: new mongoose.Types.ObjectId(),
            });

            const { insertedId: cleanId } = await InvoiceModel.collection.insertOne({
                user_id: user._id,
                total_amount: 200,
                image_url: 'u/clean.png',
                status: 'unpaid',
                payment_id: null,
            });

            const dryRun = await migrateInvoiceLifecycle({ dryRun: true });
            expect(dryRun.conflicts).toHaveLength(1);
            expect(dryRun.needsUpdate).toBe(1);
            expect(dryRun.updated).toBe(0);

            const apply = await migrateInvoiceLifecycle({ dryRun: false });
            expect(apply.conflicts).toHaveLength(1);
            expect(apply.updated).toBe(1);

            const migratedClean = await InvoiceModel.findById(cleanId);
            expect(migratedClean?.ocr_status).toBe('VERIFIED');
            expect(migratedClean?.payment_status).toBe('UNPAID');

            const second = await migrateInvoiceLifecycle({ dryRun: false });
            expect(second.needsUpdate).toBe(0);
        });
    });
});
