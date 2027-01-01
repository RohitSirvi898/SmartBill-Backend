import crypto from "crypto";
import {S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand} from "@aws-sdk/client-s3";
import {getSignedUrl} from "@aws-sdk/s3-request-presigner";
import {getSafeExtensionFromMime} from "../middleware/multer.middleware.js";

const s3Client = new S3Client({
    region: process.env.AWS_REGION,
    credentials:{
        accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    }
});

const BUCKET_NAME = process.env.AWS_S3_BUCKET_NAME!;

export const buildUserScopedS3Key = (
    userId: string,
    category: "invoices" | "payments",
    mimeType: string
): string => {
    const safeExt = getSafeExtensionFromMime(mimeType);
    return `users/${userId}/${category}/${crypto.randomUUID()}${safeExt}`;
};

export const uploadFileToS3 = async (fileBuffer: Buffer, fileName: string, mimeType: string)=>{
    const params = {
        Bucket: BUCKET_NAME,
        Key: fileName,
        Body: fileBuffer,
        ContentType: mimeType
    };

    const command = new PutObjectCommand(params);
    return await s3Client.send(command);
};

export const getFileViewUrl = async (fileName: string, expiresIn = 900) => {
    const command = new GetObjectCommand({
        Bucket: BUCKET_NAME,
        Key: fileName
    });

    return await getSignedUrl(s3Client, command, {expiresIn});
};

export const deleteFileFromS3 = async (fileName: string) => {
    const command = new DeleteObjectCommand({
        Bucket: BUCKET_NAME,
        Key: fileName,
    });

    return await s3Client.send(command);
};
