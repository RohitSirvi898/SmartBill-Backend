import mongoose, { Schema, Model } from "mongoose";
import { Invoice } from "./types/index.js";
import {
    ALL_INVOICE_STATUSES,
    OCR_STATUSES,
    PAYMENT_STATUSES,
} from "../../utils/invoiceLifecycle.js";

const InvoiceSchema: Schema<Invoice> = new Schema<Invoice>(
    {
        user_id: { type: mongoose.Types.ObjectId, ref: "User", required: true },
        // These are populated by the OCR worker, then confirmed by the user.
        supplier_id: { type: mongoose.Types.ObjectId, ref: "Supplier" },
        merchant: { type: String },
        invoice_number: { type: String },
        invoice_date: { type: Date },
        due_date: { type: Date },
        total_amount: { type: Number },
        image_url: { type: String, required: true },
        status: {
            type: String,
            enum: ALL_INVOICE_STATUSES,
            default: "PROCESSING",
            required: true,
        },
        // Intentionally NO defaults so historical documents missing these fields
        // keep their legacy lifecycle semantics until migrated.
        ocr_status: {
            type: String,
            enum: OCR_STATUSES,
        },
        payment_status: {
            type: String,
            enum: PAYMENT_STATUSES,
        },
        payment_id: { type: mongoose.Types.ObjectId, ref: "Payment", default: null },
        ledger_applied: { type: Boolean, default: false },
        processing_error: { type: String },
        failure_code: {
            type: String,
            enum: [
                "OCR_UNREADABLE",
                "OCR_TIMEOUT",
                "OCR_RATE_LIMITED",
                "OCR_PROVIDER_ERROR",
                "S3_FETCH_FAILED",
                "INVALID_OBJECT",
                "ENQUEUE_FAILED",
                "JOB_STALLED",
                "UNKNOWN",
            ],
        },
        extracted_at: { type: Date },
        processing_generation: { type: Number },
        enqueue_state: {
            type: String,
            enum: ["PENDING", "ENQUEUED", "NOT_REQUIRED", "FAILED"],
        },
        enqueue_attempts: { type: Number },
        enqueue_claimed_until: { type: Date, default: null },
        enqueue_claim_id: { type: String, default: null },
        enqueue_last_error: { type: String },
        enqueued_at: { type: Date },
        ocr_attempts: { type: Number },
        ocr_claim_id: { type: String, default: null },
        ocr_claimed_until: { type: Date, default: null },
        ocr_started_at: { type: Date },
        ocr_completed_at: { type: Date },
        ocr_duration_ms: { type: Number },
    },
    { timestamps: true }
);

InvoiceSchema.index({ user_id: 1, ocr_status: 1, payment_status: 1 });
InvoiceSchema.index({ user_id: 1, supplier_id: 1, payment_status: 1 });
InvoiceSchema.index({ enqueue_state: 1, enqueue_claimed_until: 1 });
InvoiceSchema.index({ user_id: 1, due_date: 1, payment_status: 1 });

export const InvoiceModel: Model<Invoice> = mongoose.model<Invoice>("Invoice", InvoiceSchema);
