import { GoogleGenerativeAI } from "@google/generative-ai";
import {
    MAX_INVOICE_NUMBER_LENGTH,
    MAX_MERCHANT_LENGTH,
    parseMonetaryAmount,
    parseRequiredDate,
} from "./validation.js";

const DEFAULT_GEMINI_MODEL = "gemini-3.1-flash-lite";
const DEFAULT_GEMINI_TIMEOUT_MS = 30_000;
/**
 * Retries are owned by BullMQ so every actual Gemini API request passes through
 * the shared global 15 requests / 60s queue rate limiter.
 */
const INTERNAL_GEMINI_ATTEMPTS = 1;

export type OcrFailureCode =
    | "OCR_UNREADABLE"
    | "OCR_TIMEOUT"
    | "OCR_RATE_LIMITED"
    | "OCR_PROVIDER_ERROR";

export class OcrExtractionError extends Error {
    public readonly code: OcrFailureCode;
    public readonly retryable: boolean;

    constructor(code: OcrFailureCode, message: string, retryable: boolean) {
        super(message);
        this.name = "OcrExtractionError";
        this.code = code;
        this.retryable = retryable;
    }
}

export interface ExtractedInvoiceFields {
    supplier_name?: string;
    invoice_number?: string;
    invoice_date?: string;
    total_amount?: number;
}

const getGeminiModelName = (): string =>
    (process.env.GEMINI_MODEL || "").trim() || DEFAULT_GEMINI_MODEL;

const getGeminiTimeoutMs = (): number => {
    const parsed = Number(process.env.GEMINI_TIMEOUT_MS);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_GEMINI_TIMEOUT_MS;
};

let cachedClient: GoogleGenerativeAI | undefined;
const getGeminiClient = (): GoogleGenerativeAI => {
    if (!cachedClient) {
        cachedClient = new GoogleGenerativeAI(process.env.GEMINI_API_KEY as string);
    }
    return cachedClient;
};

const isRateLimitError = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    const err = error as { status?: number; message?: string };
    const msg = (err.message || "").toLowerCase();
    return err.status === 429 || msg.includes("429") || msg.includes("rate limit") || msg.includes("quota");
};

const isTimeoutError = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    const err = error as { name?: string; code?: string; message?: string };
    const msg = (err.message || "").toLowerCase();
    return (
        err.name === "AbortError" ||
        err.code === "ETIMEDOUT" ||
        msg.includes("aborted") ||
        msg.includes("timeout") ||
        msg.includes("timed out")
    );
};

const isTransientProviderError = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    const err = error as { status?: number; code?: string; message?: string };
    const msg = (err.message || "").toLowerCase();
    return (
        err.status === 500 ||
        err.status === 502 ||
        err.status === 503 ||
        err.status === 504 ||
        err.code === "ECONNRESET" ||
        msg.includes("temporarily unavailable") ||
        msg.includes("overloaded")
    );
};

const sanitizeOptionalText = (value: unknown, maxLength: number): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.slice(0, maxLength);
};

const normalizeExtractedAmount = (value: unknown): number | undefined => {
    if (value === null || value === undefined) return undefined;
    if (typeof value === "string") {
        // Strip common currency symbols/commas without converting blank strings to 0.
        const cleaned = value.replace(/[₹$,\s]/g, "").trim();
        if (!cleaned) return undefined;
        try {
            return parseMonetaryAmount(cleaned, { fieldName: "total_amount", allowZero: true });
        } catch {
            return undefined;
        }
    }
    if (typeof value === "number") {
        try {
            return parseMonetaryAmount(value, { fieldName: "total_amount", allowZero: true });
        } catch {
            return undefined;
        }
    }
    return undefined;
};

const normalizeExtractedDate = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
        const parsed = parseRequiredDate(trimmed, "invoice_date");
        return parsed.toISOString().slice(0, 10);
    } catch {
        return undefined;
    }
};

/**
 * Strictly validates and normalizes raw Gemini JSON output.
 * Never converts null/blank/invalid amounts to 0 and never invents missing fields.
 */
export const parseAndValidateOcrResponse = (rawText: string): ExtractedInvoiceFields => {
    const cleanedText = rawText.replace(/```json\s*|\s*```/gi, "").trim();
    if (!cleanedText) {
        throw new OcrExtractionError("OCR_UNREADABLE", "OCR returned an empty response", false);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(cleanedText);
    } catch {
        throw new OcrExtractionError(
            "OCR_UNREADABLE",
            "OCR returned malformed JSON response",
            false
        );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new OcrExtractionError(
            "OCR_UNREADABLE",
            "OCR response must be a JSON object",
            false
        );
    }

    const obj = parsed as Record<string, unknown>;
    const extracted: ExtractedInvoiceFields = {
        supplier_name: sanitizeOptionalText(obj.supplier_name, MAX_MERCHANT_LENGTH),
        invoice_number: sanitizeOptionalText(obj.invoice_number, MAX_INVOICE_NUMBER_LENGTH),
        invoice_date: normalizeExtractedDate(obj.invoice_date),
        total_amount: normalizeExtractedAmount(obj.total_amount),
    };

    // Entirely missing/invalid extraction must fail as OCR_UNREADABLE rather than
    // entering manual review with zero useful fields. Partial results are preserved.
    if (
        extracted.supplier_name === undefined &&
        extracted.invoice_number === undefined &&
        extracted.invoice_date === undefined &&
        extracted.total_amount === undefined
    ) {
        throw new OcrExtractionError(
            "OCR_UNREADABLE",
            "No invoice details could be extracted from the image",
            false
        );
    }

    return extracted;
};

export const extractedInvoiceData = async (
    fileBuffer: Buffer,
    mimetype: string
): Promise<ExtractedInvoiceFields> => {
    const modelName = getGeminiModelName();
    const timeoutMs = getGeminiTimeoutMs();

    const prompt = `
        Analyze this invoice image and extract the following details into a JSON object:
        - supplier_name (string)
        - invoice_number (string)
        - invoice_date (string, format YYYY-MM-DD)
        - total_amount (number or string, remove currency symbols)

        Rules:
        - Extract ONLY text that is actually visible in the image. Never guess, invent, or hallucinate values.
        - If the image is blank, unreadable, or does not contain an invoice/receipt, return null for ALL four keys.
        - Return ONLY the raw JSON string. Do not use Markdown formatting (like \`\`\`json).
        - If a specific field is not visibly present, return null for that key.
    `;

    const imagePart = {
        inlineData: {
            data: fileBuffer.toString("base64"),
            mimeType: mimetype,
        },
    };

    const model = getGeminiClient().getGenerativeModel({ model: modelName });

    for (let attempt = 0; attempt < INTERNAL_GEMINI_ATTEMPTS; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();

        try {
            const result = await Promise.race([
                model.generateContent([prompt, imagePart], { signal: controller.signal }),
                new Promise<never>((_, reject) => {
                    controller.signal.addEventListener(
                        "abort",
                        () =>
                            reject(
                                new OcrExtractionError(
                                    "OCR_TIMEOUT",
                                    "Gemini OCR request timed out",
                                    true
                                )
                            ),
                        { once: true }
                    );
                }),
            ]);

            const response = await result.response;
            const text = response.text();
            return parseAndValidateOcrResponse(text);
        } catch (error) {
            if (error instanceof OcrExtractionError && !error.retryable) {
                throw error;
            }

            const rateLimited = isRateLimitError(error);
            const timedOut =
                error instanceof OcrExtractionError
                    ? error.code === "OCR_TIMEOUT"
                    : isTimeoutError(error);
            const transient = rateLimited || timedOut || isTransientProviderError(error);

            if (rateLimited) {
                throw new OcrExtractionError(
                    "OCR_RATE_LIMITED",
                    "OCR provider rate limit exceeded",
                    true
                );
            }
            if (timedOut) {
                throw new OcrExtractionError(
                    "OCR_TIMEOUT",
                    "OCR provider request timed out",
                    true
                );
            }
            if (transient) {
                throw new OcrExtractionError(
                    "OCR_PROVIDER_ERROR",
                    "OCR provider temporarily unavailable",
                    true
                );
            }

            throw new OcrExtractionError(
                "OCR_UNREADABLE",
                "Unable to extract invoice details",
                false
            );
        } finally {
            clearTimeout(timer);
        }
    }

    throw new OcrExtractionError("OCR_PROVIDER_ERROR", "OCR extraction failed", true);
};
