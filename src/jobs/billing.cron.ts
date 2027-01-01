import cron from "node-cron";
import { InvoiceModel } from "../models/Invoice/index.js";
import { sendDueBillNotification } from "../services/notification.service.js";
import { getPayableInvoiceFilter } from "../utils/invoiceLifecycle.js";

// Runs daily at 02:30 UTC (~08:00 IST) checking invoices whose independent due_date is tomorrow.
export const startBillingCronJobs = () => {
    cron.schedule("30 2 * * *", async () => {
        console.log("Running daily due-bill check...");

        try {
            const now = new Date();
            const startOfTomorrowUtc = new Date(
                Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
            );
            const endOfTomorrowUtc = new Date(
                Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2)
            );

            // Only query verified unpaid invoices with an explicit independent due_date.
            // Historical invoices without due_date are excluded conservatively so invoice_date
            // is never mistaken for the payment due date.
            const dueInvoices = await InvoiceModel.find({
                ...getPayableInvoiceFilter(),
                due_date: {
                    $gte: startOfTomorrowUtc,
                    $lt: endOfTomorrowUtc,
                },
            }).populate("user_id supplier_id");

            console.log(`Found ${dueInvoices.length} invoices due tomorrow!`);

            if (dueInvoices.length === 0) {
                return;
            }

            for (const invoice of dueInvoices) {
                const user = invoice.user_id as { _id?: unknown; fcmToken?: string } | null;
                const supplier = invoice.supplier_id as { supplier_name?: string } | null;

                if (user?.fcmToken && supplier?.supplier_name) {
                    await sendDueBillNotification(
                        user.fcmToken,
                        supplier.supplier_name,
                        Number(invoice.total_amount || 0),
                        user._id ? String(user._id) : undefined,
                        String(invoice._id)
                    );
                }
            }
        } catch (error) {
            console.error("CRON ERROR:", error);
        }
    });
};
