import { ApiError } from "./ApiError.js";
import { parseRequiredDate } from "./validation.js";

export const DEFAULT_BILL_EXPIRY_DAYS = 30;
export const MIN_BILL_EXPIRY_DAYS = 0;
export const MAX_BILL_EXPIRY_DAYS = 365;

/**
 * Normalizes a date to UTC start-of-day (00:00:00.000Z) so due dates have
 * consistent, timezone-independent calendar-date semantics.
 */
export const normalizeToUtcCalendarDate = (date: Date): Date => {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
};

export const validateBillExpiryDays = (value: unknown): number => {
    if (value === undefined || value === null) {
        return DEFAULT_BILL_EXPIRY_DAYS;
    }
    const parsed = Number(value);
    if (
        !Number.isInteger(parsed) ||
        parsed < MIN_BILL_EXPIRY_DAYS ||
        parsed > MAX_BILL_EXPIRY_DAYS
    ) {
        return DEFAULT_BILL_EXPIRY_DAYS;
    }
    return parsed;
};

/**
 * Derives an independent due date by adding `billExpiryDays` UTC calendar days
 * to `invoiceDate`.
 */
export const deriveDueDate = (invoiceDate: Date, billExpiryDays?: unknown): Date => {
    const base = normalizeToUtcCalendarDate(invoiceDate);
    const days = validateBillExpiryDays(billExpiryDays);
    return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
};

/**
 * Resolves the authoritative due_date for verification:
 * - If user explicitly supplied `dueDateInput`, strictly validate and normalize to UTC calendar date.
 * - Otherwise derive from `invoiceDate` + user's validated `bill_expiry_days` preference.
 */
export const resolveDueDateForVerification = (
    invoiceDate: Date,
    dueDateInput: unknown,
    userBillExpiryDays?: unknown
): Date => {
    if (dueDateInput !== undefined && dueDateInput !== null) {
        if (typeof dueDateInput === "string" && !dueDateInput.trim()) {
            throw new ApiError(400, "due_date cannot be blank");
        }
        const parsed = parseRequiredDate(dueDateInput, "due_date");
        return normalizeToUtcCalendarDate(parsed);
    }

    return deriveDueDate(invoiceDate, userBillExpiryDays);
};
