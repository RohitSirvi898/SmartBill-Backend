import mongoose, {Schema, Model} from "mongoose";
import {Invoice} from "./types/index.js";
import {
    ALL_INVOICE_STATUSES,
    OCR_STATUSES,
    PAYMENT_STATUSES,
} from "../../utils/invoiceLifecycle.js";

const InvoiceSchema: Schema<Invoice> = new Schema<Invoice>(
    {
        user_id: {type :mongoose.Types.ObjectId, ref:"User", required:true},
        // These are populated by the OCR worker, then confirmed by the user.
        supplier_id: {type:mongoose.Types.ObjectId, ref:"Supplier"},
        merchant: {type:String},
        invoice_number: {type:String},
        invoice_date: {type:Date},
        total_amount: {type:Number},
        image_url: {type:String, required:true},
        status: {
            type:String,
            enum: ALL_INVOICE_STATUSES,
            default:"PROCESSING",
            required:true,
        },
        ocr_status: {
            type:String,
            enum: OCR_STATUSES,
        },
        payment_status: {
            type:String,
            enum: PAYMENT_STATUSES,
        },
        payment_id: {type:mongoose.Types.ObjectId, ref:"Payment", default:null},
        ledger_applied: {type:Boolean, default:false},
        processing_error: {type:String},
        extracted_at: {type:Date},
    },
    {timestamps:true}
)

InvoiceSchema.index({ user_id: 1, ocr_status: 1, payment_status: 1 });
InvoiceSchema.index({ user_id: 1, supplier_id: 1, payment_status: 1 });

export const InvoiceModel: Model<Invoice> = mongoose.model<Invoice>("Invoice", InvoiceSchema);
