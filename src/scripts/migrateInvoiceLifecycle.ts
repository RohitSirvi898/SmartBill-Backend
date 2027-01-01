import "../config/env.js";
import mongoose from "mongoose";
import { InvoiceModel } from "../models/Invoice/index.js";
import {
    detectLifecycleConflict,
    resolveInvoiceLifecycle,
    type OcrStatus,
    type PaymentStatus,
} from "../utils/invoiceLifecycle.js";

export interface MigrationConflict {
    invoiceId: string;
    status: string;
    ocr_status?: string | null;
    payment_status?: string | null;
    reason: string;
}

export interface MigrationSummary {
    scanned: number;
    needsUpdate: number;
    updated: number;
    skipped: number;
    skippedConcurrent: number;
    dryRun: boolean;
    transitions: Record<string, number>;
    conflicts: MigrationConflict[];
}

const buildExactFieldMatch = (fieldValue: unknown) => {
    if (fieldValue === undefined) {
        return { $exists: false };
    }
    return fieldValue;
};

/**
 * Idempotently backfills independent `ocr_status` and `payment_status` fields
 * on historical Invoice documents using strict conditional updates so concurrent
 * lifecycle transitions are never overwritten.
 *
 * - Never modifies legacy `status`.
 * - Never recalculates supplier ledger balances.
 * - Reports contradictory/inconsistent records in `conflicts` for manual review.
 */
export const migrateInvoiceLifecycle = async (options: {
    dryRun?: boolean;
    batchSize?: number;
} = {}): Promise<MigrationSummary> => {
    const dryRun = options.dryRun ?? true;
    const batchSize = options.batchSize ?? 200;

    const query = {
        $or: [
            { ocr_status: { $exists: false } },
            { ocr_status: null },
            { payment_status: { $exists: false } },
            { payment_status: null },
        ],
    };

    const summary: MigrationSummary = {
        scanned: 0,
        needsUpdate: 0,
        updated: 0,
        skipped: 0,
        skippedConcurrent: 0,
        dryRun,
        transitions: {},
        conflicts: [],
    };

    const cursor = InvoiceModel.find(query).lean().cursor({ batchSize });

    for await (const doc of cursor) {
        summary.scanned += 1;

        const conflictReason = detectLifecycleConflict({
            ocr_status: doc.ocr_status,
            payment_status: doc.payment_status,
            status: doc.status,
            payment_id: doc.payment_id,
        });

        if (conflictReason) {
            summary.conflicts.push({
                invoiceId: String(doc._id),
                status: doc.status,
                ocr_status: doc.ocr_status ?? null,
                payment_status: doc.payment_status ?? null,
                reason: conflictReason,
            });
            continue;
        }

        const target: { ocr_status: OcrStatus; payment_status: PaymentStatus } =
            resolveInvoiceLifecycle({
                ocr_status: doc.ocr_status,
                payment_status: doc.payment_status,
                status: doc.status,
                payment_id: doc.payment_id,
            });

        const updates: Record<string, unknown> = {};
        if (doc.ocr_status === undefined || doc.ocr_status === null) {
            updates.ocr_status = target.ocr_status;
        }
        if (doc.payment_status === undefined || doc.payment_status === null) {
            updates.payment_status = target.payment_status;
        }

        if (Object.keys(updates).length === 0) {
            summary.skipped += 1;
            continue;
        }

        summary.needsUpdate += 1;
        const transitionKey = `${doc.status} -> (${target.ocr_status}, ${target.payment_status})`;
        summary.transitions[transitionKey] = (summary.transitions[transitionKey] || 0) + 1;

        if (dryRun) {
            continue;
        }

        // Conditional update guarantees we never overwrite a document whose
        // source status, payment link, or lifecycle fields changed after read.
        const result = await InvoiceModel.updateOne(
            {
                _id: doc._id,
                status: doc.status,
                payment_id: doc.payment_id ?? null,
                ocr_status: buildExactFieldMatch(doc.ocr_status),
                payment_status: buildExactFieldMatch(doc.payment_status),
            },
            { $set: updates }
        );

        if (result.modifiedCount === 1) {
            summary.updated += 1;
        } else {
            summary.skippedConcurrent += 1;
        }
    }

    return summary;
};

const runCli = async () => {
    const args = new Set(process.argv.slice(2));
    const apply = args.has("--apply");
    const dryRun = !apply || args.has("--dry-run");

    if (!process.env.MONGODB_URL) {
        throw new Error("MONGODB_URL is required to run the migration script");
    }

    await mongoose.connect(process.env.MONGODB_URL);
    try {
        const summary = await migrateInvoiceLifecycle({ dryRun });
        console.log(JSON.stringify(summary, null, 2));
    } finally {
        await mongoose.disconnect();
    }
};

const isDirectExecution =
    typeof process.argv[1] === "string" &&
    (process.argv[1].endsWith("migrateInvoiceLifecycle.ts") ||
        process.argv[1].endsWith("migrateInvoiceLifecycle.js"));

if (isDirectExecution) {
    runCli().catch((err) => {
        console.error("Invoice lifecycle migration failed:", err);
        process.exit(1);
    });
}
