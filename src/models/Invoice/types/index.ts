import type { InvoiceStatus, OcrStatus, PaymentStatus } from "../../../utils/invoiceLifecycle.js";

export type EnqueueState = "PENDING" | "ENQUEUED" | "NOT_REQUIRED" | "FAILED";

export type InvoiceFailureCode =
    | "OCR_UNREADABLE"
    | "OCR_TIMEOUT"
    | "OCR_RATE_LIMITED"
    | "OCR_PROVIDER_ERROR"
    | "S3_FETCH_FAILED"
    | "INVALID_OBJECT"
    | "ENQUEUE_FAILED"
    | "JOB_STALLED"
    | "UNKNOWN";

export interface Invoice {
    user_id: object;
    supplier_id?: object;
    merchant?: string;
    invoice_number?: string;
    invoice_date?: Date;
    due_date?: Date;
    total_amount?: number;
    image_url: string;
    status: InvoiceStatus;
    ocr_status?: OcrStatus;
    payment_status?: PaymentStatus;
    payment_id?: object | null;
    ledger_applied?: boolean;
    processing_error?: string;
    failure_code?: InvoiceFailureCode;
    extracted_at?: Date;
    processing_generation?: number;
    enqueue_state?: EnqueueState;
    enqueue_attempts?: number;
    enqueue_claimed_until?: Date | null;
    enqueue_claim_id?: string | null;
    enqueue_last_error?: string;
    enqueued_at?: Date;
    ocr_attempts?: number;
    ocr_claim_id?: string | null;
    ocr_claimed_until?: Date | null;
    ocr_started_at?: Date;
    ocr_completed_at?: Date;
    ocr_duration_ms?: number;
}
