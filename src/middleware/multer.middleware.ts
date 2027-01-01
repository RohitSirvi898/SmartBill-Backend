import crypto from "crypto";
import fs from "fs";
import path from "path";
import multer from "multer";
import { ApiError } from "../utils/ApiError.js";

const DEFAULT_MAX_UPLOAD_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_UPLOAD_FIELDS = 20;
const DEFAULT_MAX_UPLOAD_PARTS = 25;
const DEFAULT_MAX_FIELD_SIZE_BYTES = 64 * 1024; // 64 KB

const parsePositiveIntEnv = (value: string | undefined, fallback: number): number => {
    if (!value) return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

export const getMaxUploadSizeBytes = (): number =>
    parsePositiveIntEnv(process.env.MAX_UPLOAD_SIZE_BYTES, DEFAULT_MAX_UPLOAD_SIZE_BYTES);

export const getMaxUploadFields = (): number =>
    parsePositiveIntEnv(process.env.MAX_UPLOAD_FIELDS, DEFAULT_MAX_UPLOAD_FIELDS);

export const getMaxUploadParts = (): number =>
    parsePositiveIntEnv(process.env.MAX_UPLOAD_PARTS, DEFAULT_MAX_UPLOAD_PARTS);

const PUBLIC_ROOT_DIR = path.resolve(process.cwd(), "public");

export const resolvePrivateUploadTempDir = (configuredDir?: string): string => {
    const target = path.resolve(
        process.cwd(),
        configuredDir ?? process.env.UPLOAD_TEMP_DIR ?? "tmp/uploads"
    );
    const relativeToPublic = path.relative(PUBLIC_ROOT_DIR, target);
    const isInsidePublic =
        relativeToPublic === "" ||
        (!relativeToPublic.startsWith("..") && !path.isAbsolute(relativeToPublic));

    if (isInsidePublic) {
        throw new Error(
            `UPLOAD_TEMP_DIR (${target}) must not be inside the publicly served directory (${PUBLIC_ROOT_DIR})`
        );
    }

    return target;
};

export const PRIVATE_UPLOAD_TEMP_DIR = resolvePrivateUploadTempDir();

const ALLOWED_EXTENSIONS_BY_MIME: Record<string, string[]> = {
    "image/jpeg": [".jpg", ".jpeg"],
    "image/png": [".png"],
    "image/webp": [".webp"],
    "image/heic": [".heic"],
    "image/heif": [".heif"],
    "application/pdf": [".pdf"],
};

const CANONICAL_EXTENSION_BY_MIME: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "application/pdf": ".pdf",
};

export const INVOICE_ALLOWED_MIME_TYPES = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
] as const;

export const PAYMENT_PROOF_ALLOWED_MIME_TYPES = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
    "application/pdf",
] as const;

const HEIF_BRANDS = new Set([
    "heic",
    "heix",
    "hevc",
    "hevx",
    "heim",
    "heis",
    "hevm",
    "hevs",
    "mif1",
    "msf1",
]);

export const getSafeExtensionFromMime = (mimeType: string): string => {
    return CANONICAL_EXTENSION_BY_MIME[mimeType.toLowerCase()] || "";
};

const ensureTempDir = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
};

export const removeTempFile = async (filePath?: string): Promise<void> => {
    if (!filePath) return;
    try {
        await fs.promises.unlink(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            console.error(`Failed to remove temp upload file ${filePath}:`, error);
        }
    }
};

/**
 * Inspects actual file header bytes (magic numbers) to confirm the uploaded
 * payload matches the declared MIME type. Prevents MIME/extension spoofing.
 */
export const matchesFileSignature = (header: Buffer, mimeType: string): boolean => {
    const mime = mimeType.toLowerCase();

    switch (mime) {
        case "image/jpeg":
            return (
                header.length >= 3 &&
                header[0] === 0xff &&
                header[1] === 0xd8 &&
                header[2] === 0xff
            );
        case "image/png":
            return (
                header.length >= 8 &&
                header[0] === 0x89 &&
                header[1] === 0x50 &&
                header[2] === 0x4e &&
                header[3] === 0x47 &&
                header[4] === 0x0d &&
                header[5] === 0x0a &&
                header[6] === 0x1a &&
                header[7] === 0x0a
            );
        case "image/webp":
            return (
                header.length >= 12 &&
                header.subarray(0, 4).toString("ascii") === "RIFF" &&
                header.subarray(8, 12).toString("ascii") === "WEBP"
            );
        case "image/heic":
        case "image/heif":
            return (
                header.length >= 12 &&
                header.subarray(4, 8).toString("ascii") === "ftyp" &&
                HEIF_BRANDS.has(header.subarray(8, 12).toString("ascii").toLowerCase())
            );
        case "application/pdf":
            return header.length >= 5 && header.subarray(0, 5).toString("ascii") === "%PDF-";
        default:
            return false;
    }
};

export const validateUploadedFileSignature = async (
    filePath: string,
    mimeType: string,
    allowedMimeTypes: readonly string[]
): Promise<void> => {
    const normalizedMime = (mimeType || "").toLowerCase();
    if (!allowedMimeTypes.includes(normalizedMime)) {
        throw new ApiError(400, "Unsupported file type");
    }

    const handle = await fs.promises.open(filePath, "r");
    try {
        const buffer = Buffer.alloc(16);
        const { bytesRead } = await handle.read(buffer, 0, 16, 0);
        const header = buffer.subarray(0, bytesRead);

        if (!matchesFileSignature(header, normalizedMime)) {
            throw new ApiError(
                400,
                "Uploaded file contents do not match the declared file type"
            );
        }
    } finally {
        await handle.close();
    }
};

export const createUploadMiddleware = (options: {
    allowedMimeTypes?: readonly string[];
    maxFileSizeBytes?: number;
} = {}) => {
    const allowedSet = new Set(
        (options.allowedMimeTypes || PAYMENT_PROOF_ALLOWED_MIME_TYPES).map((m) =>
            m.toLowerCase()
        )
    );
    const maxFileSizeBytes = options.maxFileSizeBytes ?? getMaxUploadSizeBytes();

    const storage = multer.diskStorage({
        destination: function (_req, _file, cb) {
            try {
                const targetDir = resolvePrivateUploadTempDir();
                ensureTempDir(targetDir);
                cb(null, targetDir);
            } catch (error) {
                cb(error as Error, PRIVATE_UPLOAD_TEMP_DIR);
            }
        },
        filename: function (_req, file, cb) {
            const ext = getSafeExtensionFromMime(file.mimetype);
            cb(null, `${crypto.randomUUID()}${ext}`);
        },
    });

    const fileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
        const mime = (file.mimetype || "").toLowerCase();
        if (!allowedSet.has(mime)) {
            return cb(
                new ApiError(
                    400,
                    `Unsupported file type. Allowed types: ${Array.from(allowedSet).join(", ")}`
                )
            );
        }

        const allowedExts = ALLOWED_EXTENSIONS_BY_MIME[mime] || [];
        const originalExt = path.extname(file.originalname || "").toLowerCase();
        if (originalExt && !allowedExts.includes(originalExt)) {
            return cb(
                new ApiError(400, "File extension does not match its declared MIME type")
            );
        }

        cb(null, true);
    };

    return multer({
        storage,
        fileFilter,
        limits: {
            fileSize: maxFileSizeBytes,
            files: 1,
            fields: getMaxUploadFields(),
            parts: getMaxUploadParts(),
            fieldSize: DEFAULT_MAX_FIELD_SIZE_BYTES,
        },
    });
};

export const invoiceUpload = createUploadMiddleware({
    allowedMimeTypes: INVOICE_ALLOWED_MIME_TYPES,
});

export const paymentProofUpload = createUploadMiddleware({
    allowedMimeTypes: PAYMENT_PROOF_ALLOWED_MIME_TYPES,
});

// Default export kept for backward compatibility
export const upload = paymentProofUpload;
