import { checkQr } from "../services/upiQr.js";
import { prisma } from "../config/prisma.js";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../middleware/error.js";
import { settle } from "./payments.js";
export const webhook = asyncHandler(async (req, res) => {
  if (!env.RAZORPAY_WEBHOOK_SECRET)
    throw new AppError(503, "Webhook not configured");
  const sig = req.header("x-razorpay-signature") || "";
  const digest = crypto
    .createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET)
    .update(req.body)
    .digest();
  if (
    !/^[0-9a-f]{64}$/.test(sig) ||
    !crypto.timingSafeEqual(digest, Buffer.from(sig, "hex"))
  )
    throw new AppError(401, "Invalid signature");
  const event = JSON.parse(req.body.toString());
  if (event.event === "qr_code.credited") {
    const id = event.payload?.qr_code?.entity?.id;
    const payment = event.payload?.payment?.entity?.id;
    if (typeof id !== "string" || typeof payment !== "string" || !payment)
      throw new AppError(400, "Missing QR payment");
    if (
      await prisma.order.findUnique({
        where: { razorpayQrId: id },
        select: { id: true },
      })
    )
      await checkQr(id, { creditedPaymentId: payment });
  }
  if (event.event === "payment.captured") {
    const p = event.payload.payment.entity;
    if (
      p.order_id &&
      (await prisma.order.findUnique({
        where: { razorpayOrderId: p.order_id },
        select: { id: true },
      }))
    )
      await settle(p.order_id, p.id);
  }
  res.sendStatus(204);
});
