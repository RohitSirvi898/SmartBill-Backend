import { ApiError } from "../../utils/ApiError.js";
import { Request, Response, NextFunction } from "express";
import { ApiResponse } from "../../utils/ApiResponse.js";
import { SupplierModel } from "../../models/Supplier/index.js";
import { InvoiceModel } from "../../models/Invoice/index.js";
import mongoose from "mongoose";
import { payableInvoiceAggExpr } from "../../utils/invoiceLifecycle.js";

export const getSuppliersSummary = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const user_id = req.user?._id;

        if (!user_id) {
            throw new ApiError(401, "User not found");
        }

        const userObjectId = mongoose.Types.ObjectId.createFromHexString(String(user_id));

        const summary = await SupplierModel.aggregate([
            { $match: { user_id: userObjectId } },
            {
                $lookup: {
                    from: InvoiceModel.collection.name,
                    let: { supplierId: "$_id", userId: "$user_id" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $eq: ["$supplier_id", "$$supplierId"] },
                                        { $eq: ["$user_id", "$$userId"] },
                                    ],
                                },
                            },
                        },
                    ],
                    as: "invoices",
                },
            },
            {
                $project: {
                    _id: 1,
                    supplier_name: 1,
                    total_due: 1,
                    invoice_count: { $size: "$invoices" },
                    unpaid_bills: {
                        $size: {
                            $filter: {
                                input: "$invoices",
                                as: "invoice",
                                cond: payableInvoiceAggExpr("$$invoice"),
                            },
                        },
                    },
                    last_bill_date: {
                        $max: "$invoices.invoice_date",
                    },
                },
            },
            { $sort: { supplier_name: 1 } },
        ]);

        if (!summary || summary.length === 0) {
            return res
                .status(200)
                .json(new ApiResponse([], "No suppliers found"));
        }

        return res
            .status(200)
            .json(new ApiResponse(summary, "Suppliers summary fetched"));
    } catch (error) {
        next(error);
    }
};
