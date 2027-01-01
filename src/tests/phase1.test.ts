import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

// Mock external S3 and BullMQ queue before importing app
const mockUploadFileToS3 = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetFileViewUrl = jest.fn<(...args: unknown[]) => Promise<string>>();
const mockDeleteFileFromS3 = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueueAdd = jest.fn<(...args: unknown[]) => Promise<unknown>>();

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
    getInvoiceObjectBuffer: jest.fn(async () => ({ buffer: Buffer.alloc(0), contentType: 'image/png' })),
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

const { default: app } = await import('../app.js');
const { UserModel } = await import('../models/User/index.js');
const { SupplierModel } = await import('../models/Supplier/index.js');
const { InvoiceModel } = await import('../models/Invoice/index.js');
const { PaymentModel } = await import('../models/Payment/index.js');
const { migrateInvoiceLifecycle } = await import('../scripts/migrateInvoiceLifecycle.js');
const { PRIVATE_UPLOAD_TEMP_DIR } = await import('../middleware/multer.middleware.js');
const { GetSinglePayment } = await import('../controllers/Payment/Payment.controller.js');

const createUserWithToken = async (phone: string) => {
    const user = await UserModel.create({ phone, user_name: `User ${phone}` });
    const token = user.generateAccessToken(`device-${phone}`);
    return { user, token };
};

const tinyPngBuffer = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);

describe('Phase 1 — Data Integrity, Transactions, Ownership & Upload Security', () => {
    beforeEach(async () => {
        jest.clearAllMocks();
        await SupplierModel.syncIndexes();
        await InvoiceModel.syncIndexes();
        mockUploadFileToS3.mockResolvedValue({ ETag: '"mock-etag"' });
        mockGetFileViewUrl.mockImplementation(async (key) => `https://signed.local/${String(key)}`);
        mockDeleteFileFromS3.mockResolvedValue({});
        mockQueueAdd.mockResolvedValue({ id: 'job-1' });
    });

    describe('Invoice verification — transactions, concurrency & idempotency', () => {
        it('should verify a NEEDS_REVIEW invoice atomically and update supplier balance', async () => {
            const { user, token } = await createUserWithToken('9000000001');
            const invoice = await InvoiceModel.create({
                user_id: user._id,
                merchant: 'Acme Traders',
                invoice_number: 'INV-100',
                invoice_date: new Date('2026-10-01T00:00:00.000Z'),
                total_amount: 5000,
                image_url: `users/${user._id}/invoices/a.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
                ledger_applied: false,
            });

            const res = await request(app)
                .put(`/api/v1/invoices/${invoice._id}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send({
                    merchant: 'Acme Traders',
                    total: 5000,
                    date: '2026-10-01T00:00:00.000Z',
                    invoice_number: 'INV-100',
                });

            expect(res.status).toBe(200);
            expect(res.body.data.ocr_status).toBe('VERIFIED');
            expect(res.body.data.payment_status).toBe('UNPAID');
            expect(res.body.data.status).toBe('VERIFIED');
            expect(res.body.data.ledger_applied).toBe(true);

            const supplier = await SupplierModel.findOne({
                user_id: user._id,
                supplier_name: 'Acme Traders',
            });
            expect(supplier?.total_due).toBe(5000);
        });

        it('should increase supplier balance by exactly ₹5,000 under concurrent verification', async () => {
            const { user, token } = await createUserWithToken('9000000002');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Race Supplier',
                total_due: 0,
            });
            const invoice = await InvoiceModel.create({
                user_id: user._id,
                supplier_id: supplier._id,
                merchant: 'Race Supplier',
                invoice_number: 'INV-RACE',
                invoice_date: new Date('2026-10-02T00:00:00.000Z'),
                total_amount: 5000,
                image_url: `users/${user._id}/invoices/race.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
                ledger_applied: false,
            });

            const payload = {
                merchant: 'Race Supplier',
                total: 5000,
                date: '2026-10-02T00:00:00.000Z',
                invoice_number: 'INV-RACE',
            };

            const [res1, res2] = await Promise.all([
                request(app)
                    .put(`/api/v1/invoices/${invoice._id}/verify`)
                    .set('Authorization', `Bearer ${token}`)
                    .send(payload),
                request(app)
                    .put(`/api/v1/invoices/${invoice._id}/verify`)
                    .set('Authorization', `Bearer ${token}`)
                    .send(payload),
            ]);

            expect([res1.status, res2.status]).toEqual([200, 200]);

            const updatedSupplier = await SupplierModel.findById(supplier._id);
            expect(updatedSupplier?.total_due).toBe(5000);
        });

        it('should be idempotent on repeated identical verification and reject conflicting verification with 409', async () => {
            const { user, token } = await createUserWithToken('9000000003');
            const invoice = await InvoiceModel.create({
                user_id: user._id,
                merchant: 'Repeat Corp',
                invoice_number: 'INV-REP',
                invoice_date: new Date('2026-10-03T00:00:00.000Z'),
                total_amount: 1200.5,
                image_url: `users/${user._id}/invoices/rep.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
                ledger_applied: false,
            });

            const payload = {
                merchant: 'Repeat Corp',
                total: 1200.5,
                date: '2026-10-03T00:00:00.000Z',
                invoice_number: 'INV-REP',
            };

            const first = await request(app)
                .put(`/api/v1/invoices/${invoice._id}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send(payload);
            expect(first.status).toBe(200);

            const second = await request(app)
                .put(`/api/v1/invoices/${invoice._id}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send(payload);
            expect(second.status).toBe(200);

            const conflict = await request(app)
                .put(`/api/v1/invoices/${invoice._id}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send({ ...payload, total: 9999 });
            expect(conflict.status).toBe(409);

            const supplier = await SupplierModel.findOne({
                user_id: user._id,
                supplier_name: 'Repeat Corp',
            });
            expect(supplier?.total_due).toBe(1200.5);
        });

        it('should roll back invoice verification if supplier ledger update fails', async () => {
            const { user, token } = await createUserWithToken('9000000004');
            const invoice = await InvoiceModel.create({
                user_id: user._id,
                merchant: 'Rollback Supplier',
                invoice_number: 'INV-RB',
                invoice_date: new Date('2026-10-04T00:00:00.000Z'),
                total_amount: 3000,
                image_url: `users/${user._id}/invoices/rb.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
                ledger_applied: false,
            });

            const updateSpy = jest
                .spyOn(SupplierModel, 'updateOne')
                .mockRejectedValueOnce(new Error('Simulated ledger failure'));

            const res = await request(app)
                .put(`/api/v1/invoices/${invoice._id}/verify`)
                .set('Authorization', `Bearer ${token}`)
                .send({
                    merchant: 'Rollback Supplier',
                    total: 3000,
                    date: '2026-10-04T00:00:00.000Z',
                    invoice_number: 'INV-RB',
                });

            updateSpy.mockRestore();

            expect(res.status).toBe(500);

            const persisted = await InvoiceModel.findById(invoice._id);
            expect(persisted?.ocr_status).toBe('NEEDS_REVIEW');
            expect(persisted?.payment_status).toBe('NOT_APPLICABLE');
            expect(persisted?.ledger_applied).toBe(false);

            const supplier = await SupplierModel.findOne({
                user_id: user._id,
                supplier_name: 'Rollback Supplier',
            });
            expect(supplier).toBeNull();
        });

        it('should reject invalid monetary amounts during verification', async () => {
            const { user, token } = await createUserWithToken('9000000005');
            const invoice = await InvoiceModel.create({
                user_id: user._id,
                merchant: 'Amount Test',
                invoice_date: new Date('2026-10-05T00:00:00.000Z'),
                total_amount: 100,
                image_url: `users/${user._id}/invoices/amt.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
            });

            for (const badAmount of ['', '   ', null, -50, 'abc', 12.345, '10.999']) {
                const res = await request(app)
                    .put(`/api/v1/invoices/${invoice._id}/verify`)
                    .set('Authorization', `Bearer ${token}`)
                    .send({
                        merchant: 'Amount Test',
                        total: badAmount,
                        date: '2026-10-05T00:00:00.000Z',
                    });
                expect(res.status).toBe(400);
            }
        });
    });

    describe('Payment settlement — transactions, concurrency & validation', () => {
        const setupVerifiedInvoice = async (userId: unknown, supplierId: unknown, amount: number) =>
            InvoiceModel.create({
                user_id: userId,
                supplier_id: supplierId,
                merchant: 'Settle Supplier',
                invoice_date: new Date('2026-10-01T00:00:00.000Z'),
                total_amount: amount,
                image_url: `users/${userId}/invoices/${new mongoose.Types.ObjectId()}.png`,
                status: 'VERIFIED',
                ocr_status: 'VERIFIED',
                payment_status: 'UNPAID',
                ledger_applied: true,
            });

        it('should settle verified unpaid invoices atomically while preserving VERIFIED ocr_status', async () => {
            const { user, token } = await createUserWithToken('9000000010');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Settle Supplier',
                total_due: 7500.25,
            });
            const inv1 = await setupVerifiedInvoice(user._id, supplier._id, 5000.1);
            const inv2 = await setupVerifiedInvoice(user._id, supplier._id, 2500.15);

            const res = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${token}`)
                .field('supplier_id', String(supplier._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(inv1._id), String(inv2._id)]))
                .field('amount', '1') // client spoofed amount must be ignored
                .attach('file', tinyPngBuffer, { filename: 'proof.png', contentType: 'image/png' });

            expect(res.status).toBe(200);
            expect(res.body.data.amount).toBe(7500.25);

            const updatedInv1 = await InvoiceModel.findById(inv1._id);
            const updatedInv2 = await InvoiceModel.findById(inv2._id);
            expect(updatedInv1?.ocr_status).toBe('VERIFIED');
            expect(updatedInv1?.payment_status).toBe('PAID');
            expect(updatedInv1?.status).toBe('paid');
            expect(updatedInv2?.ocr_status).toBe('VERIFIED');
            expect(updatedInv2?.payment_status).toBe('PAID');

            const updatedSupplier = await SupplierModel.findById(supplier._id);
            expect(updatedSupplier?.total_due).toBeCloseTo(0, 2);
        });

        it('should prevent double subtraction under concurrent payment settlement', async () => {
            const { user, token } = await createUserWithToken('9000000011');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Concurrent Pay Supplier',
                total_due: 4000,
            });
            const inv = await setupVerifiedInvoice(user._id, supplier._id, 4000);

            const [res1, res2] = await Promise.all([
                request(app)
                    .post('/api/v1/payments')
                    .set('Authorization', `Bearer ${token}`)
                    .field('supplier_id', String(supplier._id))
                    .field('method', 'Cash')
                    .field('invoice_ids', JSON.stringify([String(inv._id)]))
                    .attach('file', tinyPngBuffer, { filename: 'p1.png', contentType: 'image/png' }),
                request(app)
                    .post('/api/v1/payments')
                    .set('Authorization', `Bearer ${token}`)
                    .field('supplier_id', String(supplier._id))
                    .field('method', 'Cash')
                    .field('invoice_ids', JSON.stringify([String(inv._id)]))
                    .attach('file', tinyPngBuffer, { filename: 'p2.png', contentType: 'image/png' }),
            ]);

            const statuses = [res1.status, res2.status].sort();
            expect(statuses).toEqual([200, 409]);

            const payments = await PaymentModel.find({ user_id: user._id });
            expect(payments.length).toBe(1);

            const updatedSupplier = await SupplierModel.findById(supplier._id);
            expect(updatedSupplier?.total_due).toBe(0);
            expect(mockDeleteFileFromS3).toHaveBeenCalledTimes(1);
        });

        it('should reject repeated payment request for already paid invoice', async () => {
            const { user, token } = await createUserWithToken('9000000012');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Repeat Pay Supplier',
                total_due: 1000,
            });
            const inv = await setupVerifiedInvoice(user._id, supplier._id, 1000);

            const first = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${token}`)
                .field('supplier_id', String(supplier._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(inv._id)]))
                .attach('file', tinyPngBuffer, { filename: 'proof.png', contentType: 'image/png' });
            expect(first.status).toBe(200);

            const second = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${token}`)
                .field('supplier_id', String(supplier._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(inv._id)]))
                .attach('file', tinyPngBuffer, { filename: 'proof.png', contentType: 'image/png' });
            expect(second.status).toBe(409);

            const updatedSupplier = await SupplierModel.findById(supplier._id);
            expect(updatedSupplier?.total_due).toBe(0);
        });

        it('should reject duplicate invoice IDs, unverified invoices, cross-user invoices, and wrong supplier', async () => {
            const { user: userA, token: tokenA } = await createUserWithToken('9000000013');
            const { user: userB } = await createUserWithToken('9000000014');

            const supplierA1 = await SupplierModel.create({ user_id: userA._id, supplier_name: 'A1', total_due: 500 });
            const supplierA2 = await SupplierModel.create({ user_id: userA._id, supplier_name: 'A2', total_due: 500 });
            const supplierB = await SupplierModel.create({ user_id: userB._id, supplier_name: 'B1', total_due: 500 });

            const invValidA1 = await setupVerifiedInvoice(userA._id, supplierA1._id, 500);
            const invValidA2 = await setupVerifiedInvoice(userA._id, supplierA2._id, 500);
            const invValidB = await setupVerifiedInvoice(userB._id, supplierB._id, 500);
            const invNeedsReview = await InvoiceModel.create({
                user_id: userA._id,
                supplier_id: supplierA1._id,
                total_amount: 500,
                image_url: `users/${userA._id}/invoices/unv.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
            });

            // Duplicate IDs
            const dupRes = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${tokenA}`)
                .field('supplier_id', String(supplierA1._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(invValidA1._id), String(invValidA1._id)]))
                .attach('file', tinyPngBuffer, { filename: 'p.png', contentType: 'image/png' });
            expect(dupRes.status).toBe(400);

            // Unverified invoice
            const unvRes = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${tokenA}`)
                .field('supplier_id', String(supplierA1._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(invNeedsReview._id)]))
                .attach('file', tinyPngBuffer, { filename: 'p.png', contentType: 'image/png' });
            expect(unvRes.status).toBe(409);

            // Cross-user invoice reference
            const crossUserRes = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${tokenA}`)
                .field('supplier_id', String(supplierA1._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(invValidB._id)]))
                .attach('file', tinyPngBuffer, { filename: 'p.png', contentType: 'image/png' });
            expect(crossUserRes.status).toBe(404);

            // Mismatched supplier/invoice combination
            const mismatchRes = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${tokenA}`)
                .field('supplier_id', String(supplierA1._id))
                .field('method', 'UPI')
                .field('invoice_ids', JSON.stringify([String(invValidA2._id)]))
                .attach('file', tinyPngBuffer, { filename: 'p.png', contentType: 'image/png' });
            expect(mismatchRes.status).toBe(400);

            // None of these should have uploaded to S3
            expect(mockUploadFileToS3).not.toHaveBeenCalled();
        });
    });

    describe('Resource ownership & legacy endpoint security', () => {
        it('should deny cross-user access to invoices, supplier invoices, and payments with 404', async () => {
            const { user: userA } = await createUserWithToken('9000000020');
            const { token: tokenB } = await createUserWithToken('9000000021');

            const supplierA = await SupplierModel.create({ user_id: userA._id, supplier_name: 'Private Sup', total_due: 200 });
            const invoiceA = await InvoiceModel.create({
                user_id: userA._id,
                supplier_id: supplierA._id,
                total_amount: 200,
                image_url: `users/${userA._id}/invoices/secret.png`,
                status: 'VERIFIED',
                ocr_status: 'VERIFIED',
                payment_status: 'UNPAID',
            });
            const paymentA = await PaymentModel.create({
                user_id: userA._id,
                supplier_id: supplierA._id,
                amount: 200,
                date: new Date(),
                method: 'UPI',
                proof_image_url: `users/${userA._id}/payments/secret.png`,
                invoice_ids: [invoiceA._id],
            });

            expect((await request(app).get(`/api/v1/invoices/${invoiceA._id}`).set('Authorization', `Bearer ${tokenB}`)).status).toBe(404);
            expect((await request(app).get(`/api/v1/invoices/supplier/${supplierA._id}`).set('Authorization', `Bearer ${tokenB}`)).status).toBe(404);
            expect((await request(app).get(`/api/v1/payments/${paymentA._id}`).set('Authorization', `Bearer ${tokenB}`)).status).toBe(404);
            expect(mockGetFileViewUrl).not.toHaveBeenCalled();

            // Direct check for GetSinglePayment controller ownership enforcement
            const nextMock = jest.fn();
            const userB = await UserModel.findOne({ phone: '9000000021' });
            await GetSinglePayment(
                { user: userB, params: { id: String(paymentA._id) } } as never,
                {} as never,
                nextMock
            );
            expect(nextMock).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
        });

        it('should enforce idempotency and reject cross-user S3 keys on legacy /invoices/save', async () => {
            const { user: userA, token: tokenA } = await createUserWithToken('9000000022');
            const { user: userB } = await createUserWithToken('9000000023');

            const forbidden = await request(app)
                .post('/api/v1/invoices/save')
                .set('Authorization', `Bearer ${tokenA}`)
                .send({
                    supplier_name: 'Legacy Sup',
                    invoice_number: 'LEG-1',
                    invoice_date: '2026-10-01',
                    total_amount: 1000,
                    invoice_url: `users/${userB._id}/invoices/stolen.png`,
                });
            expect(forbidden.status).toBe(403);

            const uploadKey = `users/${userA._id}/invoices/own.png`;
            await InvoiceModel.create({
                user_id: userA._id,
                image_url: uploadKey,
                merchant: 'Legacy Sup',
                invoice_date: new Date('2026-10-01'),
                total_amount: 1000,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
                ledger_applied: false,
            });

            const body = {
                supplier_name: 'Legacy Sup',
                invoice_number: 'LEG-1',
                invoice_date: '2026-10-01',
                total_amount: 1000,
                invoice_url: uploadKey,
            };

            const first = await request(app)
                .post('/api/v1/invoices/save')
                .set('Authorization', `Bearer ${tokenA}`)
                .send(body);
            expect(first.status).toBe(201);
            expect(first.body.data.ocr_status).toBe('VERIFIED');
            expect(first.body.data.payment_status).toBe('UNPAID');

            const replay = await request(app)
                .post('/api/v1/invoices/save')
                .set('Authorization', `Bearer ${tokenA}`)
                .send(body);
            expect(replay.status).toBe(200);

            const sup = await SupplierModel.findOne({ user_id: userA._id, supplier_name: 'Legacy Sup' });
            expect(sup?.total_due).toBe(1000);
        });
    });

    describe('Financial calculations & legacy migration', () => {
        it('should exclude PROCESSING, NEEDS_REVIEW, FAILED, and PAID invoices from outstanding balance and unpaid_bills', async () => {
            const { user, token } = await createUserWithToken('9000000030');
            const supplier = await SupplierModel.create({
                user_id: user._id,
                supplier_name: 'Summary Supplier',
                total_due: 3000,
            });

            await InvoiceModel.insertMany([
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 1000,
                    image_url: 'u/1.png',
                    status: 'PROCESSING',
                    ocr_status: 'PROCESSING',
                    payment_status: 'NOT_APPLICABLE',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 2000,
                    image_url: 'u/2.png',
                    status: 'NEEDS_REVIEW',
                    ocr_status: 'NEEDS_REVIEW',
                    payment_status: 'NOT_APPLICABLE',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 3000,
                    image_url: 'u/3.png',
                    status: 'FAILED',
                    ocr_status: 'FAILED',
                    payment_status: 'NOT_APPLICABLE',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 4000,
                    image_url: 'u/4.png',
                    status: 'VERIFIED',
                    ocr_status: 'VERIFIED',
                    payment_status: 'PAID',
                },
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 1500,
                    image_url: 'u/5.png',
                    status: 'VERIFIED',
                    ocr_status: 'VERIFIED',
                    payment_status: 'UNPAID',
                },
                // Legacy unpaid document without split lifecycle fields
                {
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 1500,
                    image_url: 'u/6.png',
                    status: 'unpaid',
                    payment_id: null,
                },
            ]);
            // Remove split defaults from the legacy doc to truly simulate historical data
            await InvoiceModel.collection.updateOne(
                { image_url: 'u/6.png' },
                { $unset: { ocr_status: '', payment_status: '' } }
            );

            const balanceRes = await request(app)
                .get('/api/v1/invoices')
                .set('Authorization', `Bearer ${token}`);
            expect(balanceRes.status).toBe(200);
            expect(balanceRes.body.data.totalOutstandingAmount).toBe(3000);

            const summaryRes = await request(app)
                .get('/api/v1/suppliers')
                .set('Authorization', `Bearer ${token}`);
            expect(summaryRes.status).toBe(200);
            expect(summaryRes.body.data[0].unpaid_bills).toBe(2);

            // Migration dry-run does not mutate documents
            const dryRunSummary = await migrateInvoiceLifecycle({ dryRun: true });
            expect(dryRunSummary.needsUpdate).toBe(1);
            expect(dryRunSummary.updated).toBe(0);

            // Apply migration and verify idempotency
            const applySummary = await migrateInvoiceLifecycle({ dryRun: false });
            expect(applySummary.updated).toBe(1);

            const migrated = await InvoiceModel.findOne({ image_url: 'u/6.png' });
            expect(migrated?.ocr_status).toBe('VERIFIED');
            expect(migrated?.payment_status).toBe('UNPAID');

            const secondRun = await migrateInvoiceLifecycle({ dryRun: false });
            expect(secondRun.needsUpdate).toBe(0);
        });
    });

    describe('Upload security', () => {
        it('should handle concurrent uploads with identical filenames without collision and store outside public/', async () => {
            const { token } = await createUserWithToken('9000000040');

            const [res1, res2] = await Promise.all([
                request(app)
                    .post('/api/v1/invoices/create')
                    .set('Authorization', `Bearer ${token}`)
                    .attach('file', tinyPngBuffer, { filename: 'invoice.png', contentType: 'image/png' }),
                request(app)
                    .post('/api/v1/invoices/create')
                    .set('Authorization', `Bearer ${token}`)
                    .attach('file', tinyPngBuffer, { filename: 'invoice.png', contentType: 'image/png' }),
            ]);

            expect(res1.status).toBe(202);
            expect(res2.status).toBe(202);

            const uploadedKeys = mockUploadFileToS3.mock.calls.map((call) => String(call[1]));
            expect(uploadedKeys).toHaveLength(2);
            expect(uploadedKeys[0]).not.toBe(uploadedKeys[1]);
            expect(PRIVATE_UPLOAD_TEMP_DIR.includes(`${path.sep}public`)).toBe(false);

            // Temp files should be cleaned up
            if (fs.existsSync(PRIVATE_UPLOAD_TEMP_DIR)) {
                expect(fs.readdirSync(PRIVATE_UPLOAD_TEMP_DIR)).toHaveLength(0);
            }
        });

        it('should reject unsupported file types with 400 and oversized files with 413', async () => {
            const { token } = await createUserWithToken('9000000041');

            const badTypeRes = await request(app)
                .post('/api/v1/invoices/create')
                .set('Authorization', `Bearer ${token}`)
                .attach('file', Buffer.from('<svg></svg>'), {
                    filename: 'evil.svg',
                    contentType: 'image/svg+xml',
                });
            expect(badTypeRes.status).toBe(400);

            const oversizedBuffer = Buffer.alloc(10 * 1024 * 1024 + 1024, 0x01);
            const oversizedRes = await request(app)
                .post('/api/v1/invoices/create')
                .set('Authorization', `Bearer ${token}`)
                .attach('file', oversizedBuffer, {
                    filename: 'huge.png',
                    contentType: 'image/png',
                });
            expect(oversizedRes.status).toBe(413);
        });
    });
});
