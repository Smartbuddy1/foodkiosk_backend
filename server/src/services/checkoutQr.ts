import { prisma } from "../config/prisma.js";
import { AppError } from "../middleware/error.js";
import { razorpay } from "./paymentService.js";
import { env } from "../config/env.js";
import { getOrder } from "./orderService.js";
import { broadcastNewOrder } from "../config/socket.js";

export async function issueCheckoutQr(order: { id: number; total: number }) {
  const amount = Math.round(order.total * 100);
  if (
    !razorpay ||
    !env.RAZORPAY_KEY_ID ||
    amount < 100 ||
    !Number.isSafeInteger(amount)
  )
    throw new AppError(400, "Check the UPI amount and merchant setup.");
  const paymentOrder = await razorpay.orders
    .create({
      amount,
      currency: "INR",
      partial_payment: false,
      receipt: "food-" + order.id,
      notes: { food_order: String(order.id) },
    })
    .catch(() => {
      throw new AppError(
        502,
        "Could not create the Razorpay order. Check Orders access.",
      );
    });
  if (
    !/^order_[A-Za-z0-9]+$/.test(paymentOrder.id) ||
    paymentOrder.status !== "created" ||
    Number(paymentOrder.amount) !== amount ||
    paymentOrder.currency !== "INR"
  )
    throw new AppError(502, "Invalid Razorpay order response.");
  const expiresAt = Date.now() + 180000;
  await prisma.order.update({
    where: { id: order.id },
    data: {
      razorpayOrderId: paymentOrder.id,
      qrExpiresAt: new Date(expiresAt),
    },
  });
  // Checkout needs the public key ID. Both secrets stay on the API host.
  return {
    id: paymentOrder.id,
    amount,
    expiresAt,
    checkoutKeyId: env.RAZORPAY_KEY_ID,
  };
}

type Options = {
  kioskId?: string;
  cancel?: boolean;
  creditedPaymentId?: string;
};

// Only the server can settle a kiosk order. Polls, callbacks, and webhook
// retries can race. A conditional transition elects a single kitchen event.
export async function checkCheckoutQr(
  id: string,
  options: Options,
  notify: () => void,
) {
  const order = await prisma.order.findFirst({
    where: {
      razorpayOrderId: id,
      kioskId: options.kioskId,
      razorpayQrId: null,
      qrExpiresAt: { not: null },
    },
  });
  if (!order?.qrExpiresAt || !order.kioskId)
    throw new AppError(404, "Checkout unavailable");
  const paid = async () => {
    const dto = await getOrder(order.id, order.restaurantId);
    if (dto.paymentStatus !== "paid")
      throw new AppError(409, "Payment confirmation pending");
    return { status: "paid" as const, order: dto };
  };
  if (order.paymentStatus === "PAID") return paid();
  if (order.paymentStatus !== "PENDING" && order.paymentStatus !== "FAILED")
    return { status: "closed" as const };
  if (!razorpay) throw new AppError(503, "Payments unavailable");
  const unavailable = () =>
    new AppError(503, "Unable to confirm the UPI payment. Please wait.");
  const items = options.creditedPaymentId
    ? [
        await razorpay.payments.fetch(options.creditedPaymentId).catch(() => {
          throw unavailable();
        }),
      ]
    : (
        await razorpay.orders.fetchPayments(id).catch(() => {
          throw unavailable();
        })
      ).items;
  if (!Array.isArray(items)) throw unavailable();
  const payment = items.find(
    (p) =>
      p.order_id === id &&
      /^pay_[A-Za-z0-9_]+$/.test(p.id) &&
      (!options.creditedPaymentId || p.id === options.creditedPaymentId) &&
      p.status === "captured" &&
      p.captured === true &&
      p.method === "upi" &&
      p.currency === "INR" &&
      Number(p.amount) === Math.round(Number(order.total) * 100),
  );
  if (payment) {
    const won = await prisma.order.updateMany({
      where: {
        id: order.id,
        razorpayOrderId: id,
        paymentStatus: { in: ["PENDING", "FAILED"] },
      },
      data: {
        paymentStatus: "PAID",
        razorpayPaymentId: payment.id,
        paymentMethod: "UPI",
      },
    });
    const result = await paid();
    if (won.count) {
      notify();
      broadcastNewOrder(result.order);
    }
    return result;
  }
  if (options.creditedPaymentId || items.some((p) => p.status === "captured"))
    throw new AppError(409, "Awaiting a matching UPI capture");
  if (order.paymentStatus === "FAILED") return { status: "closed" as const };
  // Closing Checkout only closes the local UI. A bank can still complete
  // an in-flight payment. Webhooks and reconciliation continue for this ID.
  const sinceExpiry = Date.now() - order.qrExpiresAt.getTime();
  // A created attempt can be abandoned indefinitely. Allow it to finish
  // during the session plus a short grace period. Never discard an authorization.
  const inFlight = items.some(
    (p) =>
      p.status === "authorized" ||
      (p.status === "created" && sinceExpiry < 15000),
  );
  if ((options.cancel || sinceExpiry >= 0) && !inFlight) {
    const changed = await prisma.order.updateMany({
      where: { id: order.id, paymentStatus: "PENDING" },
      data: { paymentStatus: "FAILED", qrExpiresAt: new Date() },
    });
    if (changed.count) notify();
    const latest = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    if (latest.paymentStatus === "PAID") return paid();
    return { status: "closed" as const };
  }
  return { status: "pending" as const };
}
