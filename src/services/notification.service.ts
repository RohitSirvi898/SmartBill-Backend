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
        console.error("Failed to clear invalid FCM token:", cleanupError);
    }
};

export class NotificationService {
    async sendInvoiceReadyNotification(
        fcmToken: string,
        merchant?: string,
        invoiceId?: string,
        userId?: string
    ): Promise<{ sent: boolean; invalidTokenCleared?: boolean }> {
        try {
            const body = merchant
                ? `Your invoice from ${merchant} is ready for review.`
                : "Your invoice is ready for review.";

            const data: Record<string, string> = {
                type: "INVOICE_READY",
                screen: "verification",
            };
            if (invoiceId) {
                data.invoiceId = String(invoiceId);
            }

            await getFirebaseAdmin().messaging().send({
                notification: {
                    title: "Invoice ready for review",
                    body,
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
            console.error("Error sending invoice-ready message:", error instanceof Error ? error.message : error);
            return { sent: false };
        }
    }
}

export const notificationService = new NotificationService();

export const sendDueBillNotification = async (
    fcmToken: string,
    supplierName: string,
    amount: number,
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

        await getFirebaseAdmin().messaging().send({
            notification: {
                title: "Bill Due Tomorrow!",
                body: `Your payment of ₹${amount} to ${supplierName} is due tomorrow.`,
            },
            data,
            token: fcmToken,
        });
        return { sent: true };
    } catch (error) {
        if (isPermanentInvalidTokenError(error)) {
            await clearStaleFcmTokenIfUnchanged(userId, fcmToken);
        }
        console.error("Error sending due-bill message:", error instanceof Error ? error.message : error);
        return { sent: false };
    }
};
