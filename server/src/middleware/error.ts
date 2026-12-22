import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { Prisma } from "@prisma/client";
import { logger } from "../utils/logger.js";

export class AppError extends Error {
  statusCode: number;
  details?: unknown;

  constructor(statusCode: number, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new AppError(404, `Route not found: ${req.method} ${req.path}`));
}

export function errorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (error instanceof ZodError) {
    return res.status(400).json({
      message: "Validation failed",
      issues: error.issues
    });
  }

  if (error instanceof AppError) {
    return res.status(error.statusCode).json({
      message: error.message,
      details: error.details
    });
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2025") return res.status(404).json({message: "Record not found for this account."});
    if (error.code === "P2002") {
      const kiosk = /kiosk_?code/i.test(String(error.meta?.target || ""));
      return res.status(409).json({message: kiosk
        ? "This kiosk ID is already in use. Choose another ID."
        : "That entry already exists. Choose a different name or email."});
    }
    if (error.code === "P2003") return res.status(409).json({message: "This change conflicts with a linked record."});
  }
  logger.error("Unhandled API error", error);
  return res.status(500).json({ message: "Internal server error" });
}
