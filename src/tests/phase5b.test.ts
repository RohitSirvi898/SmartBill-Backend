import { describe, it, expect } from '@jest/globals';
import { OcrExtractionError, parseAndValidateOcrResponse } from '../utils/gemini.js';
import { UnrecoverableError } from 'bullmq';
import { InvoiceModel } from '../models/Invoice/index.js';
import { UserModel } from '../models/User/index.js';
import { handleInvoiceJobFailure } from '../workers/invoiceWorker.js';

describe('Phase 5B — Completely Unreadable OCR Handling & Failure Code Preservation', () => {
  it('throws non-retryable OCR_UNREADABLE when all extracted fields are null/empty/invalid', () => {
    expect(() =>
      parseAndValidateOcrResponse(
        JSON.stringify({
          supplier_name: null,
          invoice_number: '   ',
          invoice_date: 'invalid-date',
          total_amount: '',
        }),
      ),
    ).toThrow(OcrExtractionError);

    try {
      parseAndValidateOcrResponse(
        JSON.stringify({
          supplier_name: null,
          invoice_number: null,
          invoice_date: null,
          total_amount: null,
        }),
      );
    } catch (err) {
      expect(err).toBeInstanceOf(OcrExtractionError);
      expect((err as OcrExtractionError).code).toBe('OCR_UNREADABLE');
      expect((err as OcrExtractionError).retryable).toBe(false);
    }
  });

  it('preserves partially valid OCR results for manual review without manufacturing zero amounts', () => {
    const partial = parseAndValidateOcrResponse(
      JSON.stringify({
        supplier_name: 'Partial Store',
        invoice_number: null,
        invoice_date: null,
        total_amount: null,
      }),
    );
    expect(partial.supplier_name).toBe('Partial Store');
    expect(partial.total_amount).toBeUndefined();
  });

  it('preserves OCR_UNREADABLE failure_code on BullMQ UnrecoverableError', async () => {
    const user = await UserModel.create({
      phone: '9500000001',
      user_name: 'Unreadable Test',
      business_name: 'Test Biz',
    });
    const inv = await InvoiceModel.create({
      user_id: user._id,
      image_url: `users/${user._id}/invoices/blur.png`,
      status: 'PROCESSING',
      ocr_status: 'PROCESSING',
      payment_status: 'NOT_APPLICABLE',
      processing_generation: 1,
    });

    const unrec = Object.assign(new UnrecoverableError('No invoice details could be extracted'), {
      code: 'OCR_UNREADABLE',
    });
    const transitioned = await handleInvoiceJobFailure(
      { data: { invoiceId: String(inv._id), generation: 1 }, attemptsMade: 1, opts: { attempts: 3 } },
      unrec,
    );
    expect(transitioned).toBe(true);

    const after = await InvoiceModel.findById(inv._id);
    expect(after?.ocr_status).toBe('FAILED');
    expect(after?.failure_code).toBe('OCR_UNREADABLE');
    expect(after?.ledger_applied).not.toBe(true);
  });
});
