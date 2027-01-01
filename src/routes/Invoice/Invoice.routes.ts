import { invoiceUpload } from "../../middleware/multer.middleware.js";
import {
    createInvoice,
    getEligibleReminders,
    getInvoice,
    getInvoiceOpsStatus,
    getOutstandingAndPaidAmount,
    getSupplierInvoice,
    moveInvoiceToManualReview,
    retryInvoice,
    saveInvoiceData,
    verifyInvoice,
} from "../../controllers/Invoice/Invoice.controller.js";
import { verifyJWT } from "../../middleware/Auth.middleware.js";
import express from "express";

const router = express.Router();

router.post("/create", verifyJWT, invoiceUpload.single("file"), createInvoice);
router.post("/save", verifyJWT, saveInvoiceData);
router.get("/reminders/eligible", verifyJWT, getEligibleReminders);
router.get("/ops/status", verifyJWT, getInvoiceOpsStatus);
router.post("/:id/retry", verifyJWT, invoiceUpload.single("file"), retryInvoice);
router.post("/:id/manual-review", verifyJWT, moveInvoiceToManualReview);
router.put("/:id/verify", verifyJWT, verifyInvoice);
router.get("/supplier/:supplier_id", verifyJWT, getSupplierInvoice);
router.get("/:invoice_id", verifyJWT, getInvoice);
router.get("/", verifyJWT, getOutstandingAndPaidAmount);

export default router;
