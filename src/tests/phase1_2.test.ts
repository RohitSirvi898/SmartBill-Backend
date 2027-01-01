import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';

const mockGetFileViewUrl = jest.fn<(...args: unknown[]) => Promise<string>>();

jest.unstable_mockModule('../utils/AWS_S3.js', () => ({
    buildUserScopedS3Key: (userId: string, category: string, mimeType: string) => {
        const ext = mimeType === 'application/pdf' ? '.pdf' : '.png';
        return `users/${userId}/${category}/${new mongoose.Types.ObjectId().toString()}${ext}`;
    },
    uploadFileToS3: jest.fn(async () => ({ ETag: '"mock"' })),
    getFileViewUrl: mockGetFileViewUrl,
    deleteFileFromS3: jest.fn(async () => ({})),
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
    getInvoiceQueue: () => ({ add: jest.fn(async () => ({ id: 'job-1' })) }),
}));

const { default: app } = await import('../app.js');
const { UserModel } = await import('../models/User/index.js');
const { SupplierModel } = await import('../models/Supplier/index.js');
const { InvoiceModel } = await import('../models/Invoice/index.js');
const { PaymentModel } = await import('../models/Payment/index.js');
const {
    detectLifecycleConflict,
    isInvoicePayable,
    isInvoiceNeedsReview,
    isInvoiceProcessing,
    getPayableInvoiceFilter,
    getNeedsReviewInvoiceFilter,
    getProcessingInvoiceFilter,
    payableInvoiceAggExpr,
} = await import('../utils/invoiceLifecycle.js');
const {
    MAX_SAFE_RUPEES,
    parseMonetaryAmount,
    computeUpdatedBalance,
    sumAmounts,
    parseRequiredDate,
    toPaise,
} = await import('../utils/validation.js');

const createUserWithToken = async (phone: string) => {
    const user = await UserModel.create({ phone, user_name: `User ${phone}` });
    const token = user.generateAccessToken(`device-${phone}`);
    return { user, token };
};

describe('Phase 1.2 — Final Review Corrections', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockGetFileViewUrl.mockImplementation(async (key) => `https://signed.local/${String(key)}`);
    });

    describe('1. Table-driven lifecycle consistency matrix', () => {
        const fakePaymentId = new mongoose.Types.ObjectId();

        const cases: Array<{
            label: string;
            doc: Record<string, unknown>;
            expectConflict: boolean;
            expectPayable: boolean;
            expectNeedsReview: boolean;
            expectProcessing: boolean;
        }> = [
            {
                label: 'new PROCESSING',
                doc: { status: 'PROCESSING', ocr_status: 'PROCESSING', payment_status: 'NOT_APPLICABLE', payment_id: null },
                expectConflict: false,
                expectPayable: false,
                expectNeedsReview: false,
                expectProcessing: true,
            },
            {
                label: 'new NEEDS_REVIEW',
                doc: { status: 'NEEDS_REVIEW', ocr_status: 'NEEDS_REVIEW', payment_status: 'NOT_APPLICABLE', payment_id: null },
                expectConflict: false,
                expectPayable: false,
                expectNeedsReview: true,
                expectProcessing: false,
            },
            {
                label: 'new VERIFIED + UNPAID',
                doc: { status: 'VERIFIED', ocr_status: 'VERIFIED', payment_status: 'UNPAID', payment_id: null },
                expectConflict: false,
                expectPayable: true,
                expectNeedsReview: false,
                expectProcessing: false,
            },
            {
                label: 'settled VERIFIED + PAID',
                doc: { status: 'paid', ocr_status: 'VERIFIED', payment_status: 'PAID', payment_id: fakePaymentId },
                expectConflict: false,
                expectPayable: false,
                expectNeedsReview: false,
                expectProcessing: false,
            },
            {
                label: 'legacy unpaid status-only',
                doc: { status: 'unpaid', payment_id: null },
                expectConflict: false,
                expectPayable: true,
                expectNeedsReview: false,
                expectProcessing: false,
            },
            {
                label: 'legacy NEEDS_REVIEW status-only',
                doc: { status: 'NEEDS_REVIEW', payment_id: null },
                expectConflict: false,
                expectPayable: false,
                expectNeedsReview: true,
                expectProcessing: false,
            },
            {
                label: 'legacy paid status-only',
                doc: { status: 'paid', payment_id: fakePaymentId },
                expectConflict: false,
                expectPayable: false,
                expectNeedsReview: false,
                expectProcessing: false,
            },
            {
                label: 'contradictory: status PROCESSING + ocr_status VERIFIED + payment_status missing',
                doc: { status: 'PROCESSING', ocr_status: 'VERIFIED', payment_id: null },
                expectConflict: true,
                expectPayable: false,
                expectNeedsReview: false,
                expectProcessing: false,
            },
            {
                label: 'contradictory: status NEEDS_REVIEW + ocr_status NEEDS_REVIEW + payment_status PAID',
                doc: { status: 'NEEDS_REVIEW', ocr_status: 'NEEDS_REVIEW', payment_status: 'PAID', payment_id: null },
                expectConflict: true,
                expectPayable: false,
                expectNeedsReview: false,
                expectProcessing: false,
            },
            {
                label: 'contradictory: status paid + payment_status UNPAID',
                doc: { status: 'paid', ocr_status: 'VERIFIED', payment_status: 'UNPAID', payment_id: null },
                expectConflict: true,
                expectPayable: false,
                expectNeedsReview: false,
                expectProcessing: false,
            },
            {
                label: 'contradictory: payment_id set + payment_status UNPAID',
                doc: { status: 'VERIFIED', ocr_status: 'VERIFIED', payment_status: 'UNPAID', payment_id: fakePaymentId },
                expectConflict: true,
                expectPayable: false,
                expectNeedsReview: false,
                expectProcessing: false,
            },
        ];

        it.each(cases)(
            'consistent across resolver, query filters, and aggregation: $label',
            async ({ doc, expectConflict, expectPayable, expectNeedsReview, expectProcessing }) => {
                const { user } = await createUserWithToken(`92${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`);
                const supplier = await SupplierModel.create({
                    user_id: user._id,
                    supplier_name: 'Matrix Supplier',
                    total_due: 100,
                });

                const { insertedId } = await InvoiceModel.collection.insertOne({
                    user_id: user._id,
                    supplier_id: supplier._id,
                    total_amount: 100,
                    image_url: `users/${user._id}/invoices/m.png`,
                    ...doc,
                });

                const hydrated = await InvoiceModel.findById(insertedId);
                const lean = await InvoiceModel.findById(insertedId).lean();

                expect(Boolean(detectLifecycleConflict(hydrated!))).toBe(expectConflict);
                expect(Boolean(detectLifecycleConflict(lean!))).toBe(expectConflict);
                expect(isInvoicePayable(hydrated!)).toBe(expectPayable);
                expect(isInvoicePayable(lean!)).toBe(expectPayable);
                expect(isInvoiceNeedsReview(hydrated!)).toBe(expectNeedsReview);
                expect(isInvoiceProcessing(hydrated!)).toBe(expectProcessing);

                const [payableMatch, reviewMatch, procMatch] = await Promise.all([
                    InvoiceModel.findOne({ _id: insertedId, ...getPayableInvoiceFilter() }),
                    InvoiceModel.findOne({ _id: insertedId, ...getNeedsReviewInvoiceFilter() }),
                    InvoiceModel.findOne({ _id: insertedId, ...getProcessingInvoiceFilter() }),
                ]);

                expect(Boolean(payableMatch)).toBe(expectPayable);
                expect(Boolean(reviewMatch)).toBe(expectNeedsReview);
                expect(Boolean(procMatch)).toBe(expectProcessing);

                const agg = await SupplierModel.aggregate([
                    { $match: { _id: supplier._id } },
                    {
                        $lookup: {
                            from: InvoiceModel.collection.name,
                            localField: '_id',
                            foreignField: 'supplier_id',
                            as: 'invoices',
                        },
                    },
                    {
                        $project: {
                            unpaid_bills: {
                                $size: {
                                    $filter: {
                                        input: '$invoices',
                                        as: 'invoice',
                                        cond: payableInvoiceAggExpr('$$invoice'),
                                    },
                                },
                            },
                        },
                    },
                ]);

                expect(agg[0].unpaid_bills).toBe(expectPayable ? 1 : 0);
            }
        );
    });

    describe('2. Strict S3 presign authorization', () => {
        it('should reject unknown namespaces and wrong categories on invoice/payment detail endpoints', async () => {
            const { user, token } = await createUserWithToken('9200000001');
            const supplier = await SupplierModel.create({ user_id: user._id, supplier_name: 'S3 Sup', total_due: 0 });

            const invUnknownNs = await InvoiceModel.create({
                user_id: user._id,
                image_url: 'legacy-bucket/untrusted.png',
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
            });
            const invWrongCat = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/payments/wrong.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
            });
            const invValid = await InvoiceModel.create({
                user_id: user._id,
                image_url: `users/${user._id}/invoices/good.png`,
                status: 'NEEDS_REVIEW',
                ocr_status: 'NEEDS_REVIEW',
                payment_status: 'NOT_APPLICABLE',
            });

            expect((await request(app).get(`/api/v1/invoices/${invUnknownNs._id}`).set('Authorization', `Bearer ${token}`)).status).toBe(403);
            expect((await request(app).get(`/api/v1/invoices/${invWrongCat._id}`).set('Authorization', `Bearer ${token}`)).status).toBe(403);
            expect((await request(app).get(`/api/v1/invoices/${invValid._id}`).set('Authorization', `Bearer ${token}`)).status).toBe(200);

            // Review list must still return valid pending invoices even when one doc has a bad key
            const listRes = await request(app)
                .get('/api/v1/invoices?status=NEEDS_REVIEW')
                .set('Authorization', `Bearer ${token}`);
            expect(listRes.status).toBe(200);
            const items = listRes.body.data as Array<{ _id: string; fileUrl: string | null }>;
            expect(items).toHaveLength(3);
            expect(items.find((i) => i._id === String(invValid._id))?.fileUrl).toContain('good.png');
            expect(items.find((i) => i._id === String(invUnknownNs._id))?.fileUrl).toBeNull();
            expect(items.find((i) => i._id === String(invWrongCat._id))?.fileUrl).toBeNull();

            const payUnknownNs = await PaymentModel.create({
                user_id: user._id,
                supplier_id: supplier._id,
                amount: 100,
                date: new Date(),
                method: 'UPI',
                proof_image_url: 'other/proof.png',
                invoice_ids: [invValid._id],
            });
            const payWrongCat = await PaymentModel.create({
                user_id: user._id,
                supplier_id: supplier._id,
                amount: 100,
                date: new Date(),
                method: 'UPI',
                proof_image_url: `users/${user._id}/invoices/not-a-proof.png`,
                invoice_ids: [invValid._id],
            });
            const payValid = await PaymentModel.create({
                user_id: user._id,
                supplier_id: supplier._id,
                amount: 100,
                date: new Date(),
                method: 'UPI',
                proof_image_url: `users/${user._id}/payments/good-proof.png`,
                invoice_ids: [invValid._id],
            });

            expect((await request(app).get(`/api/v1/payments/${payUnknownNs._id}`).set('Authorization', `Bearer ${token}`)).status).toBe(403);
            expect((await request(app).get(`/api/v1/payments/${payWrongCat._id}`).set('Authorization', `Bearer ${token}`)).status).toBe(403);
            expect((await request(app).get(`/api/v1/payments/${payValid._id}`).set('Authorization', `Bearer ${token}`)).status).toBe(200);
        });
    });

    describe('3. Monetary round-trip boundary & strict date formats', () => {
        it('should preserve exact paise round-trip at boundary and reject overflow', () => {
            const maxVal = parseMonetaryAmount(MAX_SAFE_RUPEES);
            expect(maxVal).toBe(MAX_SAFE_RUPEES);
            expect(toPaise(maxVal)).toBe(Math.round(MAX_SAFE_RUPEES * 100));

            expect(() => parseMonetaryAmount(MAX_SAFE_RUPEES + 0.01)).toThrow();
            expect(() => computeUpdatedBalance(MAX_SAFE_RUPEES, 0.01)).toThrow();
            expect(() => sumAmounts([MAX_SAFE_RUPEES, 1])).toThrow();

            let running = 0;
            for (let i = 0; i < 10; i++) {
                running = computeUpdatedBalance(running, 0.1);
            }
            expect(running).toBe(1);
        });

        it('should accept only valid YYYY-MM-DD and ISO 8601 timestamps and reject non-ISO dates', () => {
            expect(parseRequiredDate('2026-10-01').toISOString()).toBe('2026-10-01T00:00:00.000Z');
            expect(parseRequiredDate('2024-02-29').toISOString()).toBe('2024-02-29T00:00:00.000Z');
            expect(parseRequiredDate('2026-10-01T14:30:00.000Z').toISOString()).toBe('2026-10-01T14:30:00.000Z');

            for (const badDate of ['02/31/2026', 'March 45, 2026', '2026-13-01', '2026-02-31', 'not-a-date', '10-01-2026']) {
                expect(() => parseRequiredDate(badDate)).toThrow();
            }
        });
    });
});
