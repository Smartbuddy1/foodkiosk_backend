import crypto from "node:crypto";
import Razorpay from "razorpay";
import { env } from "../config/env.js";
import { AppError } from "../middleware/error.js";

export const razorpay =
  env.PAYMENTS_ENABLED && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET
    ? new Razorpay({
        key_id: env.RAZORPAY_KEY_ID,
        key_secret: env.RAZORPAY_KEY_SECRET
      })
    : null;

export function verifyRazorpaySignature(input: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}) {
  if (!/^[a-f0-9]{64}$/.test(input.razorpaySignature)) return false;
  if (!env.RAZORPAY_KEY_SECRET) throw new AppError(500, "Razorpay is not configured");

  const expected = crypto
    .createHmac("sha256", env.RAZORPAY_KEY_SECRET)
    .update(`${input.razorpayOrderId}|${input.razorpayPaymentId}`)
    .digest("hex");

  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(input.razorpaySignature));
}

export async function refundPayment(paymentId: string, amountRupees?: number) {
  if (!env.PAYMENTS_ENABLED) throw new AppError(503, "Payments are disabled");
  if(!razorpay) throw new AppError(503,"Razorpay credentials required");
  return razorpay.payments.refund(paymentId, {
    amount: amountRupees ? Math.round(amountRupees * 100) : undefined
  });
}
