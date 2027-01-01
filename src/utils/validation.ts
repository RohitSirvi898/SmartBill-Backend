import { ApiError } from "./ApiError.js";

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;
const MONETARY_STRING_REGEX = /^\d+(\.\d{1,2})?$/;

/**
 * Strict date formats supported for API inputs:
 * - Date-only ISO: `YYYY-MM-DD`
 * - ISO 8601 timestamp: `YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:mm)?`
 */
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_REGEX =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?$/;

/**
 * Maximum supported monetary value compatible with MongoDB Number (IEEE-754 double).
 * At <= 999,999,999,999.99 INR (99,999,999,999,999 paise, ~47 bits), rupee<->paise
 * conversion round-trips with zero IEEE-754 precision loss.
 */
export const MAX_SAFE_PAISE = 99_999_999_999_999; // 999,999,999,999.99 INR
export const MAX_SAFE_RUPEES = MAX_SAFE_PAISE / 100;

export const MAX_MERCHANT_LENGTH = 200;
export const MAX_INVOICE_NUMBER_LENGTH = 100;
export const MAX_INVOICE_URL_LENGTH = 1024;
export const MAX_INVOICES_PER_PAYMENT = 100;

export const isStrictObjectId = (value: unknown): value is string => {
    return typeof value === "string" && OBJECT_ID_HEX_REGEX.test(value.trim());
};

/**
 * Validates and normalizes a MongoDB ObjectId string to lowercase 24-hex form.
 */
export const assertValidObjectId = (value: unknown, fieldName = "id"): string => {
    if (!isStrictObjectId(value)) {
        throw new ApiError(400, `Invalid ${fieldName}`);
    }
    return value.trim().toLowerCase();
};

export interface MonetaryValidationOptions {
    fieldName?: string;
    allowZero?: boolean;
}

const parseIntegerPaiseFromString = (normalized: string, fieldName: string): number => {
    const [wholePart, fracPart = ""] = normalized.split(".");
    const paddedFrac = (fracPart + "00").slice(0, 2);
    const paiseBigInt = BigInt(wholePart) * 100n + BigInt(paddedFrac);

    if (paiseBigInt > BigInt(MAX_SAFE_PAISE)) {
        throw new ApiError(
            400,
            `${fieldName} exceeds maximum supported monetary amount (${MAX_SAFE_RUPEES.toFixed(2)})`
        );
    }

    return Number(paiseBigInt);
};

/**
 * Strictly validates monetary amounts:
 * - Rejects blank strings, nulls, undefined, booleans, objects, arrays, NaN, Infinity
 * - Rejects negative values
 * - Rejects more than 2 decimal places
 * - Rejects scientific notation or trailing garbage characters
 * - Enforces exact IEEE-754 rupee<->paise round-trip bound (MAX_SAFE_PAISE)
 */
export const parseMonetaryAmount = (
    value: unknown,
    options: MonetaryValidationOptions = {}
): number => {
    const fieldName = options.fieldName || "amount";
    const allowZero = options.allowZero ?? true;

    if (value === null || value === undefined) {
        throw new ApiError(400, `${fieldName} is required and must be a valid monetary amount`);
    }

    let paise: number;

    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            throw new ApiError(400, `${fieldName} must be a finite number`);
        }
        if (value < 0) {
            throw new ApiError(400, `${fieldName} cannot be negative`);
        }
        const asString = value.toString();
        const normalized =
            asString.includes("e") || asString.includes("E")
                ? value.toFixed(10).replace(/0+$/, "").replace(/\.$/, "")
                : asString;
        if (!MONETARY_STRING_REGEX.test(normalized)) {
            throw new ApiError(400, `${fieldName} must have at most 2 decimal places`);
        }
        paise = parseIntegerPaiseFromString(normalized, fieldName);
    } else if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) {
            throw new ApiError(400, `${fieldName} cannot be blank`);
        }
        if (trimmed.startsWith("-")) {
            throw new ApiError(400, `${fieldName} cannot be negative`);
        }
        if (!MONETARY_STRING_REGEX.test(trimmed)) {
            throw new ApiError(
                400,
                `${fieldName} must be a valid non-negative number with at most 2 decimal places`
            );
        }
        paise = parseIntegerPaiseFromString(trimmed, fieldName);
    } else {
        throw new ApiError(400, `${fieldName} must be a valid monetary amount`);
    }

    if (!Number.isSafeInteger(paise) || paise < 0 || paise > MAX_SAFE_PAISE) {
        throw new ApiError(400, `${fieldName} exceeds maximum supported monetary precision`);
    }

    if (!allowZero && paise === 0) {
        throw new ApiError(400, `${fieldName} must be greater than zero`);
    }

    const rupees = fromPaise(paise);
    if (toPaise(rupees, fieldName) !== paise) {
        throw new ApiError(400, `${fieldName} cannot be represented with exact paise precision`);
    }
    return rupees;
};

export const toPaise = (amount: number, fieldName = "amount"): number => {
    if (!Number.isFinite(amount)) {
        throw new ApiError(400, `${fieldName} must be a finite number`);
    }
    const paise = Math.round(amount * 100);
    if (!Number.isSafeInteger(paise) || Math.abs(paise) > MAX_SAFE_PAISE) {
        throw new ApiError(400, `${fieldName} exceeds maximum supported monetary precision`);
    }
    return paise;
};

export const fromPaise = (paise: number): number => {
    if (!Number.isSafeInteger(paise) || Math.abs(paise) > MAX_SAFE_PAISE) {
        throw new ApiError(400, "Aggregate amount exceeds maximum supported monetary precision");
    }
    return paise / 100;
};

export const sumAmounts = (amounts: number[], fieldName = "total"): number => {
    let totalPaise = 0n;
    for (const amount of amounts) {
        const paise = toPaise(amount, fieldName);
        totalPaise += BigInt(paise);
        if (totalPaise > BigInt(MAX_SAFE_PAISE) || totalPaise < BigInt(-MAX_SAFE_PAISE)) {
            throw new ApiError(400, `${fieldName} exceeds maximum supported monetary precision`);
        }
    }
    return fromPaise(Number(totalPaise));
};

export const computeUpdatedBalance = (currentBalance: number, delta: number): number => {
    const currentPaise = BigInt(toPaise(currentBalance, "total_due"));
    const deltaPaise = BigInt(toPaise(delta, "amount"));
    const nextPaise = currentPaise + deltaPaise;
    if (nextPaise > BigInt(MAX_SAFE_PAISE) || nextPaise < BigInt(-MAX_SAFE_PAISE)) {
        throw new ApiError(400, "Updated supplier balance exceeds safe precision");
    }
    return fromPaise(Number(nextPaise));
};

const assertValidCalendarDay = (year: number, month: number, day: number, fieldName: string) => {
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        throw new ApiError(400, `${fieldName} is not a valid calendar date`);
    }
    const calendarCheck = new Date(Date.UTC(year, month - 1, day));
    if (
        calendarCheck.getUTCFullYear() !== year ||
        calendarCheck.getUTCMonth() !== month - 1 ||
        calendarCheck.getUTCDate() !== day
    ) {
        throw new ApiError(400, `${fieldName} is not a valid calendar date`);
    }
};

/**
 * Strictly validates date inputs.
 * Accepts only:
 * - `YYYY-MM-DD` (valid calendar date)
 * - ISO 8601 timestamp (`YYYY-MM-DDTHH:mm(:ss(.sss)?)?(Z|±HH:mm)?`)
 * - `Date` instance or finite epoch number
 * Rejects permissive non-ISO strings (e.g. `"02/31/2026"`, `"March 45, 2026"`, `"foo"`).
 */
export const parseRequiredDate = (value: unknown, fieldName = "date"): Date => {
    if (value === null || value === undefined) {
        throw new ApiError(400, `${fieldName} is required`);
    }

    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) {
            throw new ApiError(400, `${fieldName} cannot be blank`);
        }

        const dateOnlyMatch = DATE_ONLY_REGEX.exec(trimmed);
        if (dateOnlyMatch) {
            const year = Number(dateOnlyMatch[1]);
            const month = Number(dateOnlyMatch[2]);
            const day = Number(dateOnlyMatch[3]);
            assertValidCalendarDay(year, month, day, fieldName);
            return new Date(Date.UTC(year, month - 1, day));
        }

        const isoMatch = ISO_TIMESTAMP_REGEX.exec(trimmed);
        if (isoMatch) {
            const year = Number(isoMatch[1]);
            const month = Number(isoMatch[2]);
            const day = Number(isoMatch[3]);
            const hour = Number(isoMatch[4]);
            const minute = Number(isoMatch[5]);
            const second = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;

            assertValidCalendarDay(year, month, day, fieldName);
            if (hour > 23 || minute > 59 || second > 59) {
                throw new ApiError(400, `${fieldName} contains an invalid time component`);
            }

            const parsed = new Date(trimmed);
            if (Number.isNaN(parsed.getTime())) {
                throw new ApiError(400, `${fieldName} must be a valid ISO date`);
            }
            return parsed;
        }

        throw new ApiError(
            400,
            `${fieldName} must be in YYYY-MM-DD or ISO 8601 timestamp format`
        );
    }

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
            throw new ApiError(400, `${fieldName} must be a valid date`);
        }
        return new Date(value.getTime());
    }

    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            throw new ApiError(400, `${fieldName} must be a valid date`);
        }
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) {
            throw new ApiError(400, `${fieldName} must be a valid date`);
        }
        return parsed;
    }

    throw new ApiError(400, `${fieldName} must be a valid date`);
};

export const parseRequiredString = (
    value: unknown,
    fieldName: string,
    maxLength = MAX_MERCHANT_LENGTH
): string => {
    if (typeof value !== "string") {
        throw new ApiError(400, `${fieldName} must be a non-empty string`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new ApiError(400, `${fieldName} cannot be blank`);
    }
    if (trimmed.length > maxLength) {
        throw new ApiError(400, `${fieldName} must not exceed ${maxLength} characters`);
    }
    return trimmed;
};

export const parseOptionalString = (
    value: unknown,
    fieldName: string,
    maxLength = MAX_INVOICE_NUMBER_LENGTH
): string | undefined => {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "string") {
        throw new ApiError(400, `${fieldName} must be a string`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.length > maxLength) {
        throw new ApiError(400, `${fieldName} must not exceed ${maxLength} characters`);
    }
    return trimmed;
};

export const parseInvoiceIdList = (input: unknown): string[] => {
    let rawList: unknown = input;

    if (typeof input === "string") {
        const trimmed = input.trim();
        if (!trimmed) {
            throw new ApiError(400, "invoice_ids cannot be empty");
        }
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                rawList = parsed;
            } else {
                rawList = trimmed.split(",").map((s) => s.trim());
            }
        } catch {
            rawList = trimmed.split(",").map((s) => s.trim());
        }
    }

    if (!Array.isArray(rawList) || rawList.length === 0) {
        throw new ApiError(400, "invoice_ids must be a non-empty array of valid invoice IDs");
    }

    if (rawList.length > MAX_INVOICES_PER_PAYMENT) {
        throw new ApiError(
            400,
            `Cannot settle more than ${MAX_INVOICES_PER_PAYMENT} invoices in a single payment`
        );
    }

    const seen = new Set<string>();
    const normalized: string[] = [];

    for (const item of rawList) {
        const id = assertValidObjectId(item, "invoice_id");
        if (seen.has(id)) {
            throw new ApiError(400, `Duplicate invoice ID supplied: ${id}`);
        }
        seen.add(id);
        normalized.push(id);
    }

    return normalized;
};

export const isDuplicateKeyError = (error: unknown): boolean => {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: number }).code === 11000
    );
};
