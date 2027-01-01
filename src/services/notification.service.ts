// src/services/notification.service.ts
import getFirebaseAdmin from "../utils/firebase.js";
import { UserModel } from "../models/User/index.js";

const PERMANENT_INVALID_TOKEN_CODES = new Set([
    "messaging/registration-token-not-registered",
    "messaging/invalid-registration-token",
    "messaging/invalid-argument",
]);

const isPermanentInvalidTokenError = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    const code = (error as { code?: string }).code;
    return typeof code === "string" && PERMANENT_INVALID_TOKEN_CODES.has(code);
};

const clearStaleFcmTokenIfUnchanged = async (userId: string | undefined, staleToken: string) => {
    if (!userId || !staleToken) return;
    try {
        // Conditional clear ensures we never wipe a newer token registered concurrently.
        await UserModel.updateOne(
            { _id: userId, fcmToken: staleToken },
            { $set: { fcmToken: null } }
        );
    } catch (cleanupError) {
        console.error(
            "Failed to clear invalid FCM token:",
            cleanupError instanceof Error ? cleanupError.message : "unknown error"
        );
    }
};

export class NotificationService {
    async sendInvoiceReadyNotification(
        fcmToken: string,
        _merchant?: string,
        invoiceId?: string,
        userId?: string
    ): Promise<{ sent: boolean; invalidTokenCleared?: boolean }> {
        try {
            // Privacy-conscious lock-screen copy: never expose merchant names,
            // amounts, or invoice numbers on the device lock screen.
            const data: Record<string, string> = {
                type: "INVOICE_READY",
                screen: "verification",
            };
            if (invoiceId) {
                data.invoiceId = String(invoiceId);
            }
            if (userId) {
                data.accountId = String(userId);
            }

            await getFirebaseAdmin().messaging().send({
                notification: {
                    title: "Invoice ready for review",
                    body: "Open SmartBill to review your uploaded invoice.",
                },
                data,
                token: fcmToken,
            });
            return { sent: true };
        } catch (error) {
            if (isPermanentInvalidTokenError(error)) {
                await clearStaleFcmTokenIfUnchanged(userId, fcmToken);
                return { sent: false, invalidTokenCleared: true };
            }
            // A transient FCM problem must never re-run expensive OCR work.
            console.error(
                "Error sending invoice-ready message:",
                error instanceof Error ? error.message : "unknown error"
            );
            return { sent: false };
        }
    }
}

export const notificationService = new NotificationService();

export const sendDueBillNotification = async (
    fcmToken: string,
    _supplierName: string,
    _amount: number,
    userId?: string,
    invoiceId?: string
): Promise<{ sent: boolean }> => {
    try {
        const data: Record<string, string> = {
            type: "BILL_DUE",
            screen: "payments",
        };
        if (invoiceId) {
            data.invoiceId = String(invoiceId);
        }
        if (userId) {
            data.accountId = String(userId);
        }

        await getFirebaseAdmin().messaging().send({
            notification: {
                title: "Supplier bill due soon",
                body: "Open SmartBill to review and record your payment.",
            },
            data,
            token: fcmToken,
        });
        return { sent: true };
    } catch (error) {
        if (isPermanentInvalidTokenError(error)) {
            await clearStaleFcmTokenIfUnchanged(userId, fcmToken);
        }
        console.error(
            "Error sending due-bill message:",
            error instanceof Error ? error.message : "unknown error"
        );
        return { sent: false };
    }
};
