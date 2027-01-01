import { startWorker } from "./invoiceWorker.js";

startWorker().catch((error) => {
    console.error(
        "Invoice worker failed to start:",
        error instanceof Error ? error.message : error
    );
    process.exit(1);
});
