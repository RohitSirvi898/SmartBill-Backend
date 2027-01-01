import mongoose from "mongoose";

export const OCR_STATUSES = [
    "PROCESSING",
    "NEEDS_REVIEW",
    "VERIFIED",
    "FAILED",
] as const;

export type OcrStatus = (typeof OCR_STATUSES)[number];

export const PAYMENT_STATUSES = [
    "NOT_APPLICABLE",
    "UNPAID",
    "PAID",
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const LEGACY_INVOICE_STATUSES = [
    "pending",
    "unpaid",
    "paid",
    "overdue",
] as const;

export type LegacyInvoiceStatus = (typeof LEGACY_INVOICE_STATUSES)[number];

export type InvoiceStatus = OcrStatus | LegacyInvoiceStatus;

export const ALL_INVOICE_STATUSES = [
    ...OCR_STATUSES,
    ...LEGACY_INVOICE_STATUSES,
] as const;

export const LEGACY_PAYABLE_STATUSES: readonly InvoiceStatus[] = [
    "VERIFIED",
    "unpaid",
    "pending",
    "overdue",
];

export const LEGACY_VISIBLE_SUPPLIER_STATUSES: readonly InvoiceStatus[] = [
    "VERIFIED",
    "unpaid",
    "pending",
    "overdue",
    "paid",
];

export const NON_PAYABLE_OCR_STATUSES: readonly InvoiceStatus[] = [
    "PROCESSING",
    "NEEDS_REVIEW",
    "FAILED",
];

export interface InvoiceLifecycleFields {
    ocr_status?: OcrStatus | null;
    payment_status?: PaymentStatus | null;
    status?: string | null;
    payment_id?: unknown;
}

export const hasExplicitOcrStatus = (invoice: InvoiceLifecycleFields): boolean =>
    invoice.ocr_status !== undefined && invoice.ocr_status !== null;

export const hasExplicitPaymentStatus = (invoice: InvoiceLifecycleFields): boolean =>
    invoice.payment_status !== undefined && invoice.payment_status !== null;

/**
 * Detects contradictory or partially populated lifecycle states that cannot be
 * safely resolved without manual review.
 */
export const detectLifecycleConflict = (invoice: InvoiceLifecycleFields): string | null => {
    const hasOcr = hasExplicitOcrStatus(invoice);
    const hasPayment = hasExplicitPaymentStatus(invoice);
    const hasLinkedPayment = Boolean(invoice.payment_id);
    const legacyStatus = invoice.status;

    if (!legacyStatus || !ALL_INVOICE_STATUSES.includes(legacyStatus as InvoiceStatus)) {
        return `unknown legacy status '${String(legacyStatus)}'`;
    }

    if (hasOcr && !OCR_STATUSES.includes(invoice.ocr_status as OcrStatus)) {
        return `unknown ocr_status '${String(invoice.ocr_status)}'`;
    }
    if (hasPayment && !PAYMENT_STATUSES.includes(invoice.payment_status as PaymentStatus)) {
        return `unknown payment_status '${String(invoice.payment_status)}'`;
    }

    // When both explicit lifecycle fields exist, legacy status must not contradict them.
    if (hasOcr && hasPayment) {
        if (
            invoice.ocr_status === "VERIFIED" &&
            invoice.payment_status === "UNPAID" &&
            !LEGACY_PAYABLE_STATUSES.includes(legacyStatus as InvoiceStatus)
        ) {
            return `explicit lifecycle (VERIFIED, UNPAID) conflicts with legacy status '${legacyStatus}'`;
        }
        if (
            invoice.ocr_status === "VERIFIED" &&
            invoice.payment_status === "PAID" &&
            NON_PAYABLE_OCR_STATUSES.includes(legacyStatus as InvoiceStatus)
        ) {
            return `explicit lifecycle (VERIFIED, PAID) conflicts with legacy status '${legacyStatus}'`;
        }
        if (
            invoice.ocr_status !== "VERIFIED" &&
            invoice.payment_status === "NOT_APPLICABLE" &&
            legacyStatus !== invoice.ocr_status
        ) {
            return `explicit lifecycle (${invoice.ocr_status}, NOT_APPLICABLE) conflicts with legacy status '${legacyStatus}'`;
        }
    }

    // Partially populated explicit lifecycle fields are ambiguous unless legacy status agrees.
    if (hasOcr !== hasPayment) {
        if (hasOcr && invoice.ocr_status === "VERIFIED" && !LEGACY_VISIBLE_SUPPLIER_STATUSES.includes(legacyStatus as InvoiceStatus)) {
            return `ocr_status 'VERIFIED' without payment_status conflicts with legacy status '${legacyStatus}'`;
        }
        if (hasOcr && invoice.ocr_status !== "VERIFIED" && LEGACY_VISIBLE_SUPPLIER_STATUSES.includes(legacyStatus as InvoiceStatus)) {
            return `ocr_status '${invoice.ocr_status}' without payment_status conflicts with legacy status '${legacyStatus}'`;
        }
        if (hasPayment && invoice.payment_status === "UNPAID" && !LEGACY_PAYABLE_STATUSES.includes(legacyStatus as InvoiceStatus)) {
            return `payment_status 'UNPAID' without ocr_status conflicts with legacy status '${legacyStatus}'`;
        }
        if (hasPayment && invoice.payment_status === "PAID" && NON_PAYABLE_OCR_STATUSES.includes(legacyStatus as InvoiceStatus)) {
            return `payment_status 'PAID' without ocr_status conflicts with legacy status '${legacyStatus}'`;
        }
        if (hasPayment && invoice.payment_status === "NOT_APPLICABLE" && LEGACY_VISIBLE_SUPPLIER_STATUSES.includes(legacyStatus as InvoiceStatus)) {
            return `payment_status 'NOT_APPLICABLE' without ocr_status conflicts with legacy status '${legacyStatus}'`;
        }
    }

    // Linked payment / paid contradictions
    if (hasLinkedPayment && hasPayment && invoice.payment_status !== "PAID") {
        return "payment_id is set while payment_status is not PAID";
    }
    if (legacyStatus === "paid" && hasPayment && invoice.payment_status !== "PAID") {
        return "legacy status is 'paid' while payment_status is not PAID";
    }
    if (hasPayment && invoice.payment_status === "PAID" && hasOcr && invoice.ocr_status !== "VERIFIED") {
        return `ocr_status '${invoice.ocr_status}' conflicts with payment_status 'PAID'`;
    }

    // Unverified OCR state cannot carry payable/paid state or linked payment
    if (
        hasOcr &&
        invoice.ocr_status !== "VERIFIED" &&
        (invoice.payment_status === "UNPAID" ||
            invoice.payment_status === "PAID" ||
            hasLinkedPayment ||
            legacyStatus === "paid")
    ) {
        return `ocr_status '${invoice.ocr_status}' conflicts with payment state`;
    }

    // Verified OCR state cannot be NOT_APPLICABLE
    if (hasOcr && invoice.ocr_status === "VERIFIED" && hasPayment && invoice.payment_status === "NOT_APPLICABLE") {
        return "ocr_status is VERIFIED while payment_status is NOT_APPLICABLE";
    }

    // Legacy-only records with unverified status cannot have a linked payment
    if (!hasOcr && !hasPayment && NON_PAYABLE_OCR_STATUSES.includes(legacyStatus as InvoiceStatus) && hasLinkedPayment) {
        return `legacy status '${legacyStatus}' conflicts with linked payment_id`;
    }

    return null;
};

/**
 * Resolves effective independent OCR and payment lifecycle states for both
 * current documents and historical documents that only carry `status`.
 * Works identically for hydrated Mongoose documents and `.lean()` objects.
 */
export const resolveInvoiceLifecycle = (
    invoice: InvoiceLifecycleFields
): { ocr_status: OcrStatus; payment_status: PaymentStatus } => {
    const hasOcr = hasExplicitOcrStatus(invoice);
    const hasPayment = hasExplicitPaymentStatus(invoice);
    const legacyStatus = invoice.status || "PROCESSING";
    const hasLinkedPayment = Boolean(invoice.payment_id);

    let derivedOcr: OcrStatus;
    let derivedPayment: PaymentStatus;

    switch (legacyStatus) {
        case "PROCESSING":
            derivedOcr = "PROCESSING";
            derivedPayment = hasLinkedPayment ? "PAID" : "NOT_APPLICABLE";
            break;
        case "NEEDS_REVIEW":
            derivedOcr = "NEEDS_REVIEW";
            derivedPayment = hasLinkedPayment ? "PAID" : "NOT_APPLICABLE";
            break;
        case "FAILED":
            derivedOcr = "FAILED";
            derivedPayment = hasLinkedPayment ? "PAID" : "NOT_APPLICABLE";
            break;
        case "paid":
            derivedOcr = "VERIFIED";
            derivedPayment = "PAID";
            break;
        case "VERIFIED":
        case "unpaid":
        case "pending":
        case "overdue":
            derivedOcr = "VERIFIED";
            derivedPayment = hasLinkedPayment ? "PAID" : "UNPAID";
            break;
        default:
            derivedOcr = "PROCESSING";
            derivedPayment = hasLinkedPayment ? "PAID" : "NOT_APPLICABLE";
            break;
    }

    const ocr_status: OcrStatus = hasOcr ? (invoice.ocr_status as OcrStatus) : derivedOcr;
    let payment_status: PaymentStatus = hasPayment
        ? (invoice.payment_status as PaymentStatus)
        : derivedPayment;

    if (hasLinkedPayment || legacyStatus === "paid") {
        payment_status = "PAID";
    }

    return { ocr_status, payment_status };
};

export const isInvoiceNeedsReview = (invoice: InvoiceLifecycleFields): boolean => {
    if (detectLifecycleConflict(invoice)) return false;
    const lifecycle = resolveInvoiceLifecycle(invoice);
    return lifecycle.ocr_status === "NEEDS_REVIEW" && lifecycle.payment_status === "NOT_APPLICABLE";
};

export const isInvoiceProcessing = (invoice: InvoiceLifecycleFields): boolean => {
    if (detectLifecycleConflict(invoice)) return false;
    const lifecycle = resolveInvoiceLifecycle(invoice);
    return lifecycle.ocr_status === "PROCESSING" && lifecycle.payment_status === "NOT_APPLICABLE";
};

export const isInvoiceVerified = (invoice: InvoiceLifecycleFields): boolean => {
    if (detectLifecycleConflict(invoice)) return false;
    const lifecycle = resolveInvoiceLifecycle(invoice);
    return lifecycle.ocr_status === "VERIFIED";
};

export const isInvoicePaid = (invoice: InvoiceLifecycleFields): boolean => {
    if (detectLifecycleConflict(invoice)) return false;
    const lifecycle = resolveInvoiceLifecycle(invoice);
    return lifecycle.payment_status === "PAID";
};

export const isInvoicePayable = (invoice: InvoiceLifecycleFields): boolean => {
    if (detectLifecycleConflict(invoice)) {
        return false;
    }
    const lifecycle = resolveInvoiceLifecycle(invoice);
    return (
        lifecycle.ocr_status === "VERIFIED" &&
        lifecycle.payment_status === "UNPAID" &&
        !invoice.payment_id &&
        invoice.status !== "paid"
    );
};

/**
 * MongoDB filter matching strictly valid, non-contradictory payable invoices
 * (verified and unpaid). Matches `isInvoicePayable()` semantics exactly.
 */
export const getPayableInvoiceFilter = (): mongoose.FilterQuery<unknown> => ({
    payment_id: null,
    status: { $in: LEGACY_PAYABLE_STATUSES },
    $or: [
        { ocr_status: "VERIFIED", payment_status: "UNPAID" },
        {
            $and: [
                { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
            ],
        },
        {
            $and: [
                { ocr_status: "VERIFIED" },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
            ],
        },
        {
            $and: [
                { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                { payment_status: "UNPAID" },
            ],
        },
    ],
});

/**
 * MongoDB filter matching strictly valid, non-contradictory NEEDS_REVIEW invoices.
 * Matches `isInvoiceNeedsReview()` semantics exactly.
 */
export const getNeedsReviewInvoiceFilter = (): mongoose.FilterQuery<unknown> => ({
    payment_id: null,
    status: { $ne: "paid" },
    $or: [
        { ocr_status: "NEEDS_REVIEW", payment_status: "NOT_APPLICABLE" },
        {
            $and: [
                { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                { status: "NEEDS_REVIEW" },
            ],
        },
        {
            $and: [
                { ocr_status: "NEEDS_REVIEW" },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                { status: { $in: NON_PAYABLE_OCR_STATUSES } },
            ],
        },
        {
            $and: [
                { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                { payment_status: "NOT_APPLICABLE" },
                { status: "NEEDS_REVIEW" },
            ],
        },
    ],
});

/**
 * MongoDB filter matching strictly valid, non-contradictory PROCESSING invoices.
 * Matches `isInvoiceProcessing()` semantics exactly.
 */
export const getProcessingInvoiceFilter = (): mongoose.FilterQuery<unknown> => ({
    payment_id: null,
    status: { $ne: "paid" },
    $or: [
        { ocr_status: "PROCESSING", payment_status: "NOT_APPLICABLE" },
        {
            $and: [
                { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                { status: "PROCESSING" },
            ],
        },
        {
            $and: [
                { ocr_status: "PROCESSING" },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                { status: { $in: NON_PAYABLE_OCR_STATUSES } },
            ],
        },
        {
            $and: [
                { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                { payment_status: "NOT_APPLICABLE" },
                { status: "PROCESSING" },
            ],
        },
    ],
});

/**
 * MongoDB filter matching verified (unpaid or paid) invoices and historically
 * approved/paid invoices for payment-oriented supplier views.
 * Excludes PROCESSING, NEEDS_REVIEW, FAILED, and contradictory records.
 */
export const getVerifiedOrPaidInvoiceFilter = (): mongoose.FilterQuery<unknown> => ({
    $or: [
        {
            ocr_status: "VERIFIED",
            payment_status: "UNPAID",
            payment_id: null,
            status: { $in: LEGACY_PAYABLE_STATUSES },
        },
        {
            ocr_status: "VERIFIED",
            payment_status: "PAID",
            status: { $in: ALL_INVOICE_STATUSES },
        },
        {
            $and: [
                { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                { status: { $in: LEGACY_VISIBLE_SUPPLIER_STATUSES } },
            ],
        },
        {
            $and: [
                { ocr_status: "VERIFIED" },
                { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                { status: { $in: LEGACY_VISIBLE_SUPPLIER_STATUSES } },
            ],
        },
    ],
});

/**
 * MongoDB filter matching invoices corresponding to a requested `?status=` query parameter.
 */
export const getInvoiceQueryByStatus = (requestedStatus: string): mongoose.FilterQuery<unknown> => {
    switch (requestedStatus) {
        case "NEEDS_REVIEW":
            return getNeedsReviewInvoiceFilter();
        case "PROCESSING":
            return getProcessingInvoiceFilter();
        case "FAILED":
            return {
                payment_id: null,
                status: { $ne: "paid" },
                $or: [
                    { ocr_status: "FAILED", payment_status: "NOT_APPLICABLE" },
                    {
                        $and: [
                            { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                            { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                            { status: "FAILED" },
                        ],
                    },
                    {
                        $and: [
                            { ocr_status: "FAILED" },
                            { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                            { status: { $in: NON_PAYABLE_OCR_STATUSES } },
                        ],
                    },
                ],
            };
        case "VERIFIED":
            return getVerifiedOrPaidInvoiceFilter();
        case "unpaid":
        case "UNPAID":
        case "pending":
        case "overdue":
            return getPayableInvoiceFilter();
        case "paid":
        case "PAID":
            return {
                $or: [
                    { ocr_status: "VERIFIED", payment_status: "PAID" },
                    {
                        $and: [
                            { $or: [{ ocr_status: { $exists: false } }, { ocr_status: null }] },
                            { $or: [{ payment_status: { $exists: false } }, { payment_status: null }] },
                            { $or: [{ status: "paid" }, { payment_id: { $ne: null } }] },
                            { status: { $in: LEGACY_VISIBLE_SUPPLIER_STATUSES } },
                        ],
                    },
                ],
            };
        default:
            return { status: requestedStatus };
    }
};

/**
 * Aggregation expression evaluating to `true` only when an invoice document
 * (referenced by `invoiceVar`, e.g. `"$$invoice"`) is strictly verified,
 * unpaid, and non-contradictory. Matches `getPayableInvoiceFilter()` and
 * `isInvoicePayable()` semantics exactly.
 */
export const payableInvoiceAggExpr = (invoiceVar = "$$invoice") => ({
    $and: [
        { $eq: [{ $ifNull: [`${invoiceVar}.payment_id`, null] }, null] },
        { $in: [`${invoiceVar}.status`, LEGACY_PAYABLE_STATUSES] },
        {
            $or: [
                {
                    $and: [
                        { $eq: [`${invoiceVar}.ocr_status`, "VERIFIED"] },
                        { $eq: [`${invoiceVar}.payment_status`, "UNPAID"] },
                    ],
                },
                {
                    $and: [
                        { $eq: [{ $ifNull: [`${invoiceVar}.ocr_status`, null] }, null] },
                        { $eq: [{ $ifNull: [`${invoiceVar}.payment_status`, null] }, null] },
                    ],
                },
                {
                    $and: [
                        { $eq: [`${invoiceVar}.ocr_status`, "VERIFIED"] },
                        { $eq: [{ $ifNull: [`${invoiceVar}.payment_status`, null] }, null] },
                    ],
                },
                {
                    $and: [
                        { $eq: [{ $ifNull: [`${invoiceVar}.ocr_status`, null] }, null] },
                        { $eq: [`${invoiceVar}.payment_status`, "UNPAID"] },
                    ],
                },
            ],
        },
    ],
});
