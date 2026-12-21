import { checkQr, handleQrPayment } from "../services/upiQr.js";
import { prisma } from "../config/prisma.js";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../middleware/error.js";
import { settle } from "./payments.js";
export const webhook = asyncHandler(async (req, res) => {
  if (!env.RAZORPAY_WEBHOOK_SECRET)
    throw new AppError(503, "Webhook not configured");
  if (!Buffer.isBuffer(req.body)) throw new AppError(400, "Expected raw JSON");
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
  let event;
  try {
    event = JSON.parse(req.body.toString("utf8"));
  } catch {
    throw new AppError(400, "Invalid webhook JSON");
  }
  if (typeof event?.event !== "string") throw new AppError(400, "Missing webhook event");
  // A signed configuration check never creates an order or contacts Razorpay.
  if (event.event === "food_kiosk.setup_check") {
    res.set("Cache-Control", "no-store").json({ verified: true, nonce: event.nonce });
    return;
  }
  if (event.event === "qr_code.credited") {
    const id = event.payload?.qr_code?.entity?.id;
    const payment = event.payload?.payment?.entity?.id;
    if (typeof id !== "string" || !/^qr_[a-zA-Z0-9]+$/.test(id) || typeof payment !== "string" || !payment)
      throw new AppError(400, "Missing QR payment");
    if (
      await prisma.order.findUnique({
        where: { razorpayQrId: id },
        select: { id: true },
      })
    )
      await checkQr(id, { creditedPaymentId: payment });
  }
  if (["payment.captured", "payment.failed", "order.paid"].includes(event.event)) {
    const payment = event.payload?.payment?.entity;
    if (typeof payment?.id !== "string" || !/^pay_[A-Za-z0-9_]{1,96}$/.test(payment.id))
      throw new AppError(400, "Missing payment");
    const order = event.payload?.order?.entity?.id;
    if (order && payment.order_id && order !== payment.order_id)
      throw new AppError(400, "Conflicting order IDs");
    const orderId = payment.order_id || order;
    const failed = event.event === "payment.failed";
    const checkout = typeof orderId === "string" && orderId && await prisma.order.findUnique({
      where: { razorpayOrderId: orderId },
      select: { paymentStatus: true },
    });
    if (checkout) {
      if (!failed && (checkout.paymentStatus === "PENDING" || checkout.paymentStatus === "FAILED"))
        await settle(orderId, payment.id);
    } else if (env.RAZORPAY_FLOW === "direct_qr" && (!payment.method || payment.method === "upi")) {
      await handleQrPayment(payment.id, failed);
    }
  }
  res.sendStatus(204);
});
