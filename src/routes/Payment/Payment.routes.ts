import { GetPaymentById, GetPaymentsData, SavePayment } from "../../controllers/Payment/Payment.controller.js";
import { verifyJWT } from "../../middleware/Auth.middleware.js";
import { paymentProofUpload } from "../../middleware/multer.middleware.js";
import { Router } from "express";

const router = Router();

router.post('/', verifyJWT, paymentProofUpload.single("file"), SavePayment);
router.get('/', verifyJWT, GetPaymentsData)
router.get('/:payment_id', verifyJWT, GetPaymentById)

export default router;