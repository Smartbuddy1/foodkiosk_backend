import { env } from "../config/env.js";
import { issueQr, checkQr, watchQr } from "../services/upiQr.js";
import { Router } from "express";
import { z } from "zod";
import { device } from "./devices.js";
import { createOrder, quoteOrder, getOrder } from "../services/orderService.js";
import {
  verifyRazorpaySignature,
  razorpay,
} from "../services/paymentService.js";
import { prisma } from "../config/prisma.js";
import { AppError } from "../middleware/error.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { placeOrderSchema } from "../validators/order.js";
import { broadcastNewOrder } from "../config/socket.js";
import { paymentRateLimiter } from "../middleware/rateLimit.js";

// Reject codes from stale clients before calculating a price or creating an order.
const kioskOrder = placeOrderSchema.extend({
  promoCode: z.never().optional(),
  expectedAmount: z.number().int().positive().safe().optional(),
});
function checkProducts(kiosk: Awaited<ReturnType<typeof device>>, input: z.infer<typeof kioskOrder>) {
  if (!kiosk.allProducts && input.items.some(item => !kiosk.productIds.includes(item.menuItemId)))
    throw new AppError(409,"An item is no longer on this kiosk's menu. Please review your cart.");
}
export const paymentsRouter = Router();
paymentsRouter.post(
  "/quote",
  asyncHandler(async (req, res) => {
    const kiosk = await device(req);
    const input = kioskOrder.parse({
      ...req.body,
      restaurantId: kiosk.restaurantId,
    });
    checkProducts(kiosk, input);
    res.json(await quoteOrder(input));
  }),
);
paymentsRouter.use(
  asyncHandler(async (req, res, next) => {
    res.locals.payingKiosk = await device(req);
    next();
  }),
  paymentRateLimiter,
);
paymentsRouter.post(
  "/create",
  asyncHandler(async (req, res) => {
    const kiosk = res.locals.payingKiosk as Awaited<ReturnType<typeof device>>;
    if (
      !kiosk.lastSeen ||
      Date.now() - kiosk.lastSeen.getTime() > 30000 ||
      kiosk.issue
    )
      throw new AppError(409, kiosk.issue || "Kiosk offline");
    if (!razorpay)
      throw new AppError(503, "Configure Razorpay to accept payments");
    const input = kioskOrder.parse({
      ...req.body,
      restaurantId: kiosk.restaurantId,
    });
    checkProducts(kiosk, input);
    if (env.RAZORPAY_FLOW !== "direct_qr")
      throw new AppError(503, "Direct UPI QR is unavailable. Please contact staff.");
    const order = await createOrder(kiosk.restaurantId, input, {
      kioskId: kiosk.id,
      paymentStatus: "pending",
      expectedAmount: input.expectedAmount,
    });
    res.set("Cache-Control", "no-store").json(await issueQr(order));
  }),
);
for (const path of ["/qr-status", "/qr-cancel"]) {
  paymentsRouter.post(
    path,
    asyncHandler(async (req, res) => {
      const { id, waitForCapture } = z
        .object({
          id: z.string().max(100).regex(/^(?:qr|order)_[a-zA-Z0-9]+$/),
          waitForCapture: z.boolean().optional(),
        })
        .parse(req.body);
      res.set("Cache-Control", "no-store");
      if (path === "/qr-status" && waitForCapture) {
        const disconnect = new AbortController();
        res.once("close", () => disconnect.abort());
        const result = await watchQr(id, res.locals.payingKiosk.id, disconnect.signal);
        if (result && !res.destroyed) res.json(result);
        return;
      }
      res.json(
        await checkQr(id, {
          kioskId: res.locals.payingKiosk.id,
          cancel: path === "/qr-cancel",
        }),
      );
    }),
  );
}

// Allow previously opened Razorpay checkouts to finish after deployment.
export async function settle(orderId: string, paymentId: string) {
  const order = await prisma.order.findUniqueOrThrow({
    where: { razorpayOrderId: orderId },
  });
  if (order.qrExpiresAt && !order.razorpayQrId) {
    const result = await checkQr(orderId, { creditedPaymentId: paymentId });
    if (result.status !== "paid") throw new AppError(409, "Awaiting UPI capture");
    return result.order;
  }
  const payment = await razorpay!.payments.fetch(paymentId);
  if (
    payment.order_id !== orderId ||
    payment.status !== "captured" ||
    payment.currency !== "INR" ||
    Number(payment.amount) !== Math.round(Number(order.total) * 100)
  )
    throw new AppError(409, "Awaiting payment capture");
  const changed = await prisma.order.updateMany({
    where: { id: order.id, paymentStatus: "PENDING" },
    data: {
      paymentStatus: "PAID",
      razorpayPaymentId: paymentId,
      paymentMethod: payment.method === "upi" ? "UPI" : "CARD",
    },
  });
  const dto = await getOrder(order.id, order.restaurantId);
  if (changed.count) broadcastNewOrder(dto);
  return dto;
}
paymentsRouter.post(
  "/verify",
  asyncHandler(async (req, res) => {
    const kiosk = res.locals.payingKiosk as Awaited<ReturnType<typeof device>>;
    const input = z
      .object({
        razorpay_order_id: z.string(),
        razorpay_payment_id: z.string(),
        razorpay_signature: z.string(),
      })
      .parse(req.body);
    await prisma.order.findFirstOrThrow({
      where: { kioskId: kiosk.id, razorpayOrderId: input.razorpay_order_id },
    });
    if (
      !verifyRazorpaySignature({
        razorpayOrderId: input.razorpay_order_id,
        razorpayPaymentId: input.razorpay_payment_id,
        razorpaySignature: input.razorpay_signature,
      })
    )
      throw new AppError(400, "Invalid payment signature");
    res.json({
      order: await settle(input.razorpay_order_id, input.razorpay_payment_id),
    });
  }),
);
