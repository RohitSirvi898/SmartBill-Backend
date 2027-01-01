import crypto from "crypto";
import { Readable } from "stream";
import {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getSafeExtensionFromMime } from "../middleware/multer.middleware.js";

const s3Client = new S3Client({
    region: process.env.AWS_REGION,
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    },
});

const BUCKET_NAME = process.env.AWS_S3_BUCKET_NAME!;

const DEFAULT_S3_DOWNLOAD_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OBJECT_BYTES = 15 * 1024 * 1024; // 15 MB

export const buildUserScopedS3Key = (
    userId: string,
    category: "invoices" | "payments",
    mimeType: string
): string => {
    const safeExt = getSafeExtensionFromMime(mimeType);
    return `users/${userId}/${category}/${crypto.randomUUID()}${safeExt}`;
};

export const uploadFileToS3 = async (fileBuffer: Buffer, fileName: string, mimeType: string) => {
    const params = {
        Bucket: BUCKET_NAME,
        Key: fileName,
        Body: fileBuffer,
        ContentType: mimeType,
    };

    const command = new PutObjectCommand(params);
    return await s3Client.send(command);
};

export const getFileViewUrl = async (fileName: string, expiresIn = 900) => {
    const command = new GetObjectCommand({
        Bucket: BUCKET_NAME,
        Key: fileName,
    });

    return await getSignedUrl(s3Client, command, { expiresIn });
};

export const deleteFileFromS3 = async (fileName: string) => {
    const command = new DeleteObjectCommand({
        Bucket: BUCKET_NAME,
        Key: fileName,
    });

    return await s3Client.send(command);
};

export interface S3ObjectDownloadOptions {
    maxBytes?: number;
    timeoutMs?: number;
}

export interface S3ObjectDownloadResult {
    buffer: Buffer;
    contentType?: string;
}

const destroyStreamSafely = (body: unknown) => {
    if (!body || typeof body !== "object") return;
    const maybeDestroyable = body as {
        destroy?: () => void;
        cancel?: () => Promise<unknown> | void;
    };
    try {
        if (typeof maybeDestroyable.destroy === "function") {
            maybeDestroyable.destroy();
        } else if (typeof maybeDestroyable.cancel === "function") {
            void maybeDestroyable.cancel();
        }
    } catch {
        // Best-effort cleanup
    }
};

/**
 * Reads an S3 response body with incremental stream consumption first (before
 * falling back to `transformToByteArray`), enforcing both byte limits and
 * abort signals across the entire body consumption.
 */
export const readS3BodyWithBounds = async (
    body: unknown,
    maxBytes: number,
    signal?: AbortSignal
): Promise<Buffer> => {
    if (!body) {
        throw new Error("S3 object response body is empty");
    }

    if (signal?.aborted) {
        destroyStreamSafely(body);
        throw new Error("S3 object download timed out");
    }

    if (Buffer.isBuffer(body)) {
        if (body.length > maxBytes) {
            throw new Error(`S3 object exceeds maximum allowed size (${maxBytes} bytes)`);
        }
        return body;
    }

    if (body instanceof Uint8Array) {
        if (body.byteLength > maxBytes) {
            throw new Error(`S3 object exceeds maximum allowed size (${maxBytes} bytes)`);
        }
        return Buffer.from(body);
    }

    // Prefer incremental streaming BEFORE calling transformToByteArray()
    if (
        body instanceof Readable ||
        typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function"
    ) {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        const onAbort = () => {
            destroyStreamSafely(body);
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            const readStream = async () => {
                for await (const chunk of body as AsyncIterable<Uint8Array | Buffer>) {
                    if (signal?.aborted) {
                        destroyStreamSafely(body);
                        throw new Error("S3 object download timed out");
                    }
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    totalBytes += buf.length;
                    if (totalBytes > maxBytes) {
                        destroyStreamSafely(body);
                        throw new Error(
                            `S3 object exceeds maximum allowed size (${maxBytes} bytes)`
                        );
                    }
                    chunks.push(buf);
                }
                return Buffer.concat(chunks, totalBytes);
            };

            if (!signal) {
                return await readStream();
            }

            return await Promise.race([
                readStream(),
                new Promise<never>((_, reject) => {
                    signal.addEventListener(
                        "abort",
                        () => {
                            destroyStreamSafely(body);
                            reject(new Error("S3 object download timed out"));
                        },
                        { once: true }
                    );
                }),
            ]);
        } catch (error) {
            destroyStreamSafely(body);
            throw error;
        } finally {
            signal?.removeEventListener("abort", onAbort);
        }
    }

    if (
        typeof (body as { transformToByteArray?: () => Promise<Uint8Array> })
            .transformToByteArray === "function"
    ) {
        const bytes = await (
            body as { transformToByteArray: () => Promise<Uint8Array> }
        ).transformToByteArray();
        if (bytes.byteLength > maxBytes) {
            throw new Error(`S3 object exceeds maximum allowed size (${maxBytes} bytes)`);
        }
        return Buffer.from(bytes);
    }

    throw new Error("Unsupported S3 object stream type");
};

/**
 * Retrieves an invoice object directly via the S3 SDK with bounded download
 * timeout across the entire body read and strict byte size enforcement.
 */
export const getInvoiceObjectBuffer = async (
    key: string,
    options: S3ObjectDownloadOptions = {}
): Promise<S3ObjectDownloadResult> => {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_OBJECT_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_S3_DOWNLOAD_TIMEOUT_MS;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
        const command = new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: key,
        });

        const response = await s3Client.send(command, {
            abortSignal: controller.signal,
        });

        if (
            typeof response.ContentLength === "number" &&
            response.ContentLength > maxBytes
        ) {
            destroyStreamSafely(response.Body);
            throw new Error(`S3 object exceeds maximum allowed size (${maxBytes} bytes)`);
        }

        const buffer = await readS3BodyWithBounds(response.Body, maxBytes, controller.signal);
        const contentType = response.ContentType?.split(";")[0]?.trim().toLowerCase();

        return { buffer, contentType };
    } finally {
        clearTimeout(timer);
    }
};
