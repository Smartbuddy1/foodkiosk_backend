import { reportsRouter } from "./routes/reports.js";
import { prisma } from "./config/prisma.js";
import { asyncHandler } from "./utils/asyncHandler.js";
import { webhook } from "./routes/webhook.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env.js";
import { authRateLimiter } from "./middleware/rateLimit.js";
import { authenticate } from "./middleware/auth.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { authRouter } from "./routes/auth.js";
import { menuRouter } from "./routes/menu.js";
import { devicesRouter } from "./routes/devices.js";
import { paymentsRouter } from "./routes/payments.js";
import { adminRouter } from "./routes/admin.js";
import { kdsRouter } from "./routes/kds.js";
import { superAdminRouter } from "./routes/superAdmin.js";

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" }
    })
  );
  app.use(
    cors({
      origin: env.CORS_ORIGIN.split(",").map((origin) => origin.trim()),
      credentials: true
    })
  );
  if (env.PAYMENTS_ENABLED) {
    app.post("/api/payments/webhook", express.raw({ type: "application/json" }), webhook);
  } else {
    app.use("/api/payments", (_req, res) => {
      res.status(503).json({ message: "Payments are disabled" });
    });
  }
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", asyncHandler(async (_req, res) => {
    await prisma.$queryRaw`SELECT 1`;
    res.set("Cache-Control", "no-store").json({
      ok: true,
      service: "food-kiosk-api",
      paymentsEnabled: env.PAYMENTS_ENABLED,
      paymentFlow: env.PAYMENTS_ENABLED ? env.RAZORPAY_FLOW : "disabled",
      paymentMode: !env.PAYMENTS_ENABLED ? "disabled"
        : env.RAZORPAY_KEY_ID?.startsWith("rzp_live_") ? "live" : "test",
      time: new Date().toISOString()
    });
  }));

  app.use("/api/reports", authenticate, reportsRouter);
  app.use("/api/auth", authRateLimiter, authRouter);
  app.use("/api/menu", menuRouter);
  app.use("/api/devices", devicesRouter);
  if (env.PAYMENTS_ENABLED) app.use("/api/payments", paymentsRouter);
  app.use("/api/kds", kdsRouter);
  app.use("/api/admin", authenticate, adminRouter);
  app.use("/api/super-admin", authenticate, superAdminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
