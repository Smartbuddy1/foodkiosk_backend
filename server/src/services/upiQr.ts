import { env } from "../config/env.js";
import { checkCheckoutQr, issueCheckoutQr } from "./checkoutQr.js";
import { EventEmitter, once } from "node:events";
import { prisma } from "../config/prisma.js";
import { broadcastNewOrder } from "../config/socket.js";
import { AppError } from "../middleware/error.js";
import { getOrder } from "./orderService.js";
import { razorpay } from "./paymentService.js";

// Subscribe before reading the order so a simultaneous webhook cannot be missed.
// Only the owning device can read it. The DB and gateway remain authoritative
// after a timeout, a restart or delivery to a different API process.
const qrChanges = new EventEmitter();
export async function watchQr(id: string, kioskId: string, disconnect: AbortSignal) {
  const done = new AbortController();
  const signal = AbortSignal.any([disconnect, done.signal, AbortSignal.timeout(4000)]);
  const changed = once(qrChanges, id, { signal }).catch((error) => {
    if (error.name !== "AbortError") throw error;
  });
  try {
    const order = await prisma.order.findFirst({
      where: id.startsWith("order_")
        ? { razorpayOrderId: id, kioskId, qrExpiresAt: { not: null }, razorpayQrId: null }
        : { razorpayQrId: id, kioskId },
      select: { paymentStatus: true, qrExpiresAt: true },
    });
    if (!order) throw new AppError(404, "QR payment not found");
    if (order.paymentStatus === "PENDING" && order.qrExpiresAt && order.qrExpiresAt.getTime() > Date.now()) {
      await changed;
    }
  } finally {
    done.abort();
  }
  if (!disconnect.aborted) return checkQr(id, { kioskId });
}

function gateway() {
  if (!razorpay)
    throw new AppError(503, "Razorpay QR payments are not configured");
  return razorpay.qrCode;
}

// A failed or cancelled QR must release its coupon reservation exactly once.
async function failAttempt(id: number) {
  await prisma.$transaction(async (tx) => {
    const changed = await tx.order.updateMany({
      where: { id, paymentStatus: "PENDING" },
      data: { paymentStatus: "FAILED" },
    });
    if (!changed.count) return;
    const order = await tx.order.findUniqueOrThrow({ where: { id } });
    if (order.reservedPromoId)
      await tx.promoCode.updateMany({
        where: {
          id: order.reservedPromoId,
          restaurantId: order.restaurantId,
          usedCount: { gt: 0 },
        },
        data: { usedCount: { decrement: 1 } },
      });
  });
}

export async function issueQr(order: { id: number; total: number }) {
  const amount = Math.round(order.total * 100);
  const closeBy = Math.floor(Date.now() / 1000) + 180;
  try {
    if (amount < 100)
      throw new AppError(400, "UPI payment requires at least ₹1");
    if (env.RAZORPAY_FLOW === "checkout_qr") return await issueCheckoutQr(order);
    const qr = await gateway().create({
      type: "upi_qr",
      name: "Food Kiosk",
      usage: "single_use",
      fixed_amount: true,
      payment_amount: amount,
      close_by: closeBy,
      notes: { food_order: String(order.id) },
    });
    if (
      !/^qr_[A-Za-z0-9]+$/.test(qr.id) ||
      qr.type !== "upi_qr" ||
      qr.status !== "active" ||
      qr.usage !== "single_use" ||
      !qr.fixed_amount ||
      Number(qr.payment_amount) !== amount ||
      !qr.image_url?.startsWith("https://")
    )
      throw new AppError(502, "Invalid QR response. Please try again.");
    const expiresAt = (qr.close_by || closeBy) * 1000;
    await prisma.order.update({
      where: { id: order.id },
      data: { razorpayQrId: qr.id, qrExpiresAt: new Date(expiresAt) },
    });
    return { id: qr.id, amount, imageUrl: qr.image_url, expiresAt };
  } catch (error) {
    await failAttempt(order.id);
    if (error instanceof AppError) throw error;
    throw new AppError(
      502,
      "Could not generate UPI QR. Please check Razorpay QR access.",
    );
  }
}

// A direct UPI QR capture can have no order_id. Resolve its QR through
// Razorpay, then verify the exact payment against that QR's payment list.
// Other apps may share this account. Never infer a match from notes or totals.
export async function handleQrPayment(paymentId: string, failed: boolean) {
  const result = await gateway().all({ payment_id: paymentId }).catch(() => {
    throw new AppError(503, "QR payment lookup is temporarily unavailable");
  });
  if (!Array.isArray(result?.items)) throw new AppError(503, "Invalid QR lookup");
  if (result.items.length !== 1) return;
  const id = result.items[0]?.id;
  if (typeof id !== "string" || !/^qr_[A-Za-z0-9]+$/.test(id)) return;
  const order = await prisma.order.findUnique({
    where: { razorpayQrId: id },
    select: { paymentStatus: true },
  });
  if (!order || order.paymentStatus === "PAID") return;
  if (failed) {
    // A failed payment attempt can be followed by a successful retry on
    // the same active QR. Only ask its waiting kiosk to recheck Razorpay.
    if (order.paymentStatus === "PENDING") qrChanges.emit(id);
    return;
  }
  await checkQr(id, { creditedPaymentId: paymentId });
}

type Options = {
  kioskId?: string;
  cancel?: boolean;
  creditedPaymentId?: string;
};
export async function checkQr(id: string, options: Options = {}) {
  if (id.startsWith("order_")) return checkCheckoutQr(id, options, () => qrChanges.emit(id));
  const order = await prisma.order.findUnique({ where: { razorpayQrId: id } });
  if (!order || (options.kioskId && order.kioskId !== options.kioskId))
    throw new AppError(404, "QR payment not found");
  const paid = async () => ({
    status: "paid" as const,
    order: await getOrder(order.id, order.restaurantId),
  });
  if (order.paymentStatus === "PAID") return paid();
  if (
    order.paymentStatus !== "PENDING" &&
    !(order.paymentStatus === "FAILED" && options.creditedPaymentId)
  )
    return { status: "closed" as const };
  const api = gateway();
  const expired =
    !!order.qrExpiresAt && Date.now() >= order.qrExpiresAt.getTime();
  let qr;
  if (options.cancel || expired) {
    qr = await api.fetch(id);
    if (qr.status === "active" && options.cancel) {
      try {
        qr = await api.close(id);
      } catch {
        qr = await api.fetch(id);
      }
    }
  }
  // The QR payments endpoint associates the capture with this exact QR even when order_id is null.
  const { items } = await api.fetchAllPayments(id, { count: 100 }).catch(() => {
    throw new AppError(503, "UPI confirmation is temporarily unavailable");
  });
  const payment = items.find(
    (p) =>
      !!p.id && p.status === "captured" &&
      p.captured === true &&
      p.method === "upi" &&
      p.currency === "INR" &&
      Number(p.amount) === Math.round(Number(order.total) * 100) &&
      (!options.creditedPaymentId || options.creditedPaymentId === p.id),
  );
  if (payment) {
    const changed = await prisma.$transaction(async (tx) => {
      const won = await tx.order.updateMany({
        where: { id: order.id, paymentStatus: order.paymentStatus },
        data: {
          paymentStatus: "PAID",
          paymentMethod: "UPI",
          razorpayPaymentId: payment.id,
        },
      });
      if (
        won.count &&
        order.paymentStatus === "FAILED" &&
        order.reservedPromoId
      )
        await tx.promoCode.updateMany({
          where: {
            id: order.reservedPromoId,
            restaurantId: order.restaurantId,
          },
          data: { usedCount: { increment: 1 } },
        });
      return won.count;
    });
    const result = await paid();
    if (result.order.paymentStatus !== "paid")
      throw new AppError(409, "Payment confirmation pending");
    if (changed) {
      qrChanges.emit(id);
      broadcastNewOrder(result.order);
    }
    return result;
  }
  if (options.creditedPaymentId)
    throw new AppError(503, "Waiting for verified UPI capture");
  if (
    qr?.status === "closed" &&
    !qr.payments_count_received &&
    qr.close_reason !== "paid" &&
    !items.some((p) => p.status === "captured" || p.status === "authorized")
  ) {
    await failAttempt(order.id);
    qrChanges.emit(id);
    const latest = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    if (latest.paymentStatus === "PAID") return paid();
    return { status: "closed" as const };
  }
  return { status: "pending" as const };
}

// Reconcile abandoned sessions after a kiosk reboot or a lost web callback.
export function startQrReconciliation() {
  if (!razorpay) return;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const expired = await prisma.order.findMany({
        where: {
          paymentStatus: "PENDING",
          OR: [{ razorpayQrId: { not: null } }, { razorpayOrderId: { not: null } }],
          qrExpiresAt: { lte: new Date() },
        },
        orderBy: { qrExpiresAt: "asc" },
        take: 30,
        select: { razorpayQrId: true, razorpayOrderId: true },
      });
      for (const row of expired)
        await checkQr(row.razorpayQrId || row.razorpayOrderId!).catch(() =>
          console.warn("UPI confirmation will retry"),
        );
      const recent = await prisma.order.findMany({
        where: {
          paymentStatus: "FAILED",
          razorpayOrderId: { not: null },
          razorpayQrId: null,
          qrExpiresAt: { gt: new Date(Date.now() - 10 * 60000) },
        },
        orderBy: { qrExpiresAt: "desc" },
        take: 30,
        select: { razorpayOrderId: true },
      });
      for (const row of recent)
        await checkQr(row.razorpayOrderId!).catch(() => console.warn("Checkout reconciliation will retry"));
    } catch {
      console.warn("UPI reconciliation unavailable");
    } finally {
      busy = false;
    }
  }, 60000);
  timer.unref();
}
