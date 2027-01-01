import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';

export const errorHandler = (err: Error, req: Request, res: Response, next: NextFunction) => {
    void next;
    // Log full error for debugging
    console.error('Error caught by errorHandler:', err);
    if (err instanceof ApiError) {
        return res.status(err.statusCode).json(
            new ApiResponse(null, err.message, err.statusCode)
        );
    }

    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json(
                new ApiResponse(null, 'Uploaded file exceeds the maximum allowed size', 413)
            );
        }
        return res.status(400).json(
            new ApiResponse(null, err.message || 'Invalid file upload', 400)
        );
    }

    // For unexpected errors, return a generic message but log stack
    const msg = err?.message || 'Internal Server Error';
    return res.status(500).json(
        new ApiResponse(null, msg, 500)
    );
};