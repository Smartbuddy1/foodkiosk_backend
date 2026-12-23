import { Prisma } from "@prisma/client";
import type { z } from "zod";
import {
  STATUS_TRANSITIONS,
  getStationForCategory,
  type OrderDto,
  type OrderStatus,
  type PaymentMethod,
  type PaymentStatus
} from "@food/shared";
import { prisma } from "../config/prisma.js";
import { AppError } from "../middleware/error.js";
import type { placeOrderSchema } from "../validators/order.js";
import { cacheActiveOrder, removeActiveOrder } from "./kdsQueue.js";
import { logActivity } from "./auditService.js";

export type PlaceOrderInput = z.infer<typeof placeOrderSchema>;

type CreateOrderOptions = {
  kioskId?: string;
  expectedAmount?: number;
  paymentStatus?: PaymentStatus;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
};

type OrderWithItems = Prisma.OrderGetPayload<{
  include: {
    items: {
      include: {
        menuItem: {
          include: {
            category: true;
          };
        };
      };
    };
  };
}>;

const money = (value: number) => new Prisma.Decimal(value.toFixed(2));
const decimalNumber = (value: Prisma.Decimal | number | null | undefined) => Number(value ?? 0);

function toPrismaOrderType(type: string) {
  return type === "dine_in" ? "DINE_IN" : "TAKEAWAY";
}

function toPrismaPaymentMethod(method: string) {
  if (method === "upi") return "UPI";
  if (method === "cash") return "CASH";
  return "CARD";
}

function toPrismaPaymentStatus(status: PaymentStatus) {
  return status.toUpperCase() as "PENDING" | "PAID" | "FAILED" | "REFUNDED" | "PENDING_CASH";
}

function toPrismaStatus(status: OrderStatus) {
  return status.toUpperCase() as "NEW" | "PREPARING" | "READY" | "COLLECTED" | "CANCELLED";
}

const lower = <T extends string>(value: string) => value.toLowerCase() as T;

export function serializeOrder(order: OrderWithItems): OrderDto {
  return {
    id: order.id,
    restaurantId: order.restaurantId, kioskId:order.kioskId,
    tokenNumber: order.tokenNumber,
    orderType: lower(order.orderType),
    status: lower(order.status),
    subtotal: decimalNumber(order.subtotal),
    tax: decimalNumber(order.tax),
    packagingCharge: decimalNumber(order.packagingCharge),
    discount: decimalNumber(order.discount),
    total: decimalNumber(order.total),
    paymentMethod: lower(order.paymentMethod),
    paymentStatus: lower(order.paymentStatus),
    notes: order.notes,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    items: order.items.map((item) => {
      const category = item.menuItem.category.name;
      const customisations =
        typeof item.customisations === "object" && item.customisations !== null
          ? (item.customisations as OrderDto["items"][number]["customisations"])
          : {};
      return {
        id: item.id,
        menuItemId: item.menuItemId,
        name: item.menuItem.name,
        category,
        station: getStationForCategory(category),
        variant: item.variant,
        quantity: item.quantity,
        unitPrice: decimalNumber(item.unitPrice),
        customisations
      };
    })
  };
}

async function buildOrderPricing(input: PlaceOrderInput) {
  const ids = [...new Set(input.items.map((item) => item.menuItemId))];
  const menuItems = await prisma.menuItem.findMany({
    where: { restaurantId:input.restaurantId, category:{isActive:true}, id: { in: ids } },
    include: { category: true, variants: true, addons: true }
  });
  const menuMap = new Map(menuItems.map((item) => [item.id, item]));

  let subtotalPaise = 0;
  const orderItems: Prisma.OrderItemCreateWithoutOrderInput[] = [];

  for (const line of input.items) {
    const menuItem = menuMap.get(line.menuItemId);
    if (!menuItem) throw new AppError(404, `Menu item ${line.menuItemId} not found`);
    if (!menuItem.isAvailable) throw new AppError(409, `${menuItem.name} is out of stock`);

    const variant = line.variantId
      ? menuItem.variants.find((candidate) => candidate.id === line.variantId)
      : menuItem.variants.find((candidate) => candidate.label.toLowerCase() === "regular");
    if (line.variantId && !variant) {
      throw new AppError(400, `Variant ${line.variantId} does not belong to ${menuItem.name}`);
    }

    const addonIds = new Set(line.addonIds);
    const addons = menuItem.addons.filter((addon) => addonIds.has(addon.id));
    if (addons.length !== addonIds.size) {
      throw new AppError(400, `One or more add-ons do not belong to ${menuItem.name}`);
    }

    const unitPrice =
      decimalNumber(menuItem.price) +
      decimalNumber(variant?.priceDelta) +
      addons.reduce((sum, addon) => sum + decimalNumber(addon.price), 0);
    subtotalPaise += Math.round(unitPrice * 100) * line.quantity;

    orderItems.push({
      menuItem: { connect: { id: menuItem.id } },
      variant: variant?.label,
      quantity: line.quantity,
      unitPrice: money(unitPrice),
      customisations: {
        addons: addons.map((addon) => addon.label),
        removeIngredients: line.removeIngredients,
        spiceLevel: line.spiceLevel,
        specialInstructions: line.specialInstructions
      }
    });
  }

  return { subtotal: subtotalPaise / 100, orderItems };
}

// Menu prices are final for both dine-in and takeaway. Keep the legacy
// columns for reports and older receipts, without adding anything to the bill.
function totals(subtotal: number, discount: number) {
  const total = Math.max(0, Math.round((subtotal - discount) * 100)) / 100;
  return { subtotal, tax: 0, discount, packagingCharge: 0, total };
}

async function calculateDiscount(tx: Prisma.TransactionClient, code: string | undefined, subtotal: number, restaurantId: string) {
  if (!code) return { discount: 0, promoId: null as number | null };

  const promo = await tx.promoCode.findUnique({ where: { restaurantId_code: { restaurantId, code } } });
  const now = new Date();
  if (!promo) throw new AppError(404, "Promo code not found");
  if (promo.validFrom > now || promo.validTo < now) throw new AppError(400, "Promo code is expired");
  if (promo.maxUses > 0 && promo.usedCount >= promo.maxUses) {
    throw new AppError(400, "Promo code usage limit reached");
  }
  if (subtotal < decimalNumber(promo.minOrder)) {
    throw new AppError(400, `Minimum order value is ₹${decimalNumber(promo.minOrder).toFixed(2)}`);
  }

  const rawDiscount =
    promo.discountType === "FLAT"
      ? decimalNumber(promo.discountValue)
      : subtotal * (decimalNumber(promo.discountValue) / 100);
  return { discount: Math.min(rawDiscount, subtotal), promoId: promo.id };
}

export async function quoteOrder(input:PlaceOrderInput) {
  const {subtotal} = await buildOrderPricing(input);
  const {discount}=await calculateDiscount(prisma,input.promoCode,subtotal,input.restaurantId);
  return totals(subtotal, discount);
}

export async function createOrder(
  restaurantId: string,
  input: PlaceOrderInput,
  options: CreateOrderOptions = {}
) {
  const pricing = await buildOrderPricing(input);
  const paymentStatus =
    options.paymentStatus ?? "pending";

  const order = await prisma.$transaction(async (tx) => {
    // Serialize token allocation and coupon reservation across kiosks at one restaurant.
    await tx.$queryRaw`SELECT id FROM restaurants WHERE id = ${restaurantId} FOR UPDATE`;
    const { discount, promoId } = await calculateDiscount(tx, input.promoCode, pricing.subtotal, restaurantId);

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const ordersToday = await tx.order.count({
      where: { restaurantId, createdAt: { gte: startOfDay } }
    });
    const { total, tax, packagingCharge } = totals(pricing.subtotal, discount);
    if (options.expectedAmount !== undefined && Math.round(total * 100) !== options.expectedAmount)
      throw new AppError(409, "Menu prices changed. Review your order again.");

    const created = await tx.order.create({
      data: {
        restaurantId,
        kioskId:options.kioskId,
        tokenNumber: ordersToday + 1,
        orderType: toPrismaOrderType(input.orderType),
        status: "NEW",
        subtotal: money(pricing.subtotal),
        tax: money(tax),
        packagingCharge: money(packagingCharge),
        discount: money(discount),
        total: money(total),
        paymentMethod: toPrismaPaymentMethod(input.paymentMethod),
        paymentStatus: toPrismaPaymentStatus(paymentStatus),
        reservedPromoId: promoId,
        notes: input.notes,
        razorpayOrderId: options.razorpayOrderId,
        razorpayPaymentId: options.razorpayPaymentId,
        items: { create: pricing.orderItems }
      },
      include: {
        items: {
          include: {
            menuItem: { include: { category: true } }
          }
        }
      }
    });

    if (promoId) {
      await tx.promoCode.update({
        where: { id: promoId },
        data: { usedCount: { increment: 1 } }
      });
    }

    return created;
  });

  const dto = serializeOrder(order);
  if(dto.paymentStatus === "paid") await cacheActiveOrder(dto);
  return dto;
}

export async function getOrder(orderId: number, restaurantId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId, restaurantId },
    include: {
      items: {
        include: {
          menuItem: { include: { category: true } }
        }
      }
    }
  });
  if (!order) throw new AppError(404, "Order not found");
  return serializeOrder(order);
}

export async function listOrders(options: {
  restaurantId: string;
  kioskId?:string;
  status?: OrderStatus;
  paymentMethod?: PaymentMethod;
  activeOnly?: boolean;
  dateFrom?: Date;
  dateTo?: Date;
}) {
  const orders = await prisma.order.findMany({
    where: {
      kioskId:options.kioskId, restaurantId: options.restaurantId, paymentStatus:"PAID",
      status: options.activeOnly
        ? { in: ["NEW", "PREPARING", "READY"] }
        : options.status
          ? toPrismaStatus(options.status)
          : undefined,
      paymentMethod: options.paymentMethod ? toPrismaPaymentMethod(options.paymentMethod) : undefined,
      createdAt:
        options.dateFrom || options.dateTo
          ? {
              gte: options.dateFrom,
              lte: options.dateTo
            }
          : undefined
    },
    include: {
      items: {
        include: {
          menuItem: { include: { category: true } }
        }
      }
    },
    orderBy: { createdAt: "desc" },

  });
  return orders.map(serializeOrder);
}

export async function updateOrderStatus(
  orderId: number,
  restaurantId: string,
  nextStatus: OrderStatus,
  user: Express.User | undefined,
  override = false
) {
  const current = await getOrder(orderId, restaurantId);
  if(current.paymentStatus!=="paid")throw new AppError(409,"Payment required");
  const allowed = STATUS_TRANSITIONS[current.status].includes(nextStatus);
  const canOverride = override && user?.role === "super_admin" && user.restaurantId === restaurantId &&
    nextStatus === "collected" && (current.status === "new" || current.status === "preparing");
  if (!allowed && !canOverride) {
    throw new AppError(409, `Cannot move order from ${current.status} to ${nextStatus}`);
  }

  const updated = await prisma.order.update({
    // A competing kitchen action or a refund must not be overwritten.
    where: { id: orderId, restaurantId, status: toPrismaStatus(current.status), paymentStatus: "PAID" },
    data: { status: toPrismaStatus(nextStatus) },
    include: {
      items: {
        include: {
          menuItem: { include: { category: true } }
        }
      }
    }
  }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025")
      throw new AppError(409, "Order changed. Refresh the order list and try again.");
    throw error;
  });
  const dto = serializeOrder(updated);

  if (["collected", "cancelled"].includes(dto.status)) {
    await removeActiveOrder(dto.id);
  } else {
    await cacheActiveOrder(dto);
  }

  await logActivity(user, "order.status_update", {
    orderId,
    from: current.status,
    to: nextStatus,
    override: canOverride
  });
  return dto;
}

export async function getReadyTokens(restaurantId:string) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const orders = await prisma.order.findMany({
    where: {
      restaurantId, paymentStatus:"PAID", status: "READY",
      createdAt: { gte: startOfDay }
    },
    orderBy: { updatedAt: "desc" },
    take: 12,
    include: {
      items: {
        include: {
          menuItem: { include: { category: true } }
        }
      }
    }
  });
  return orders.map(serializeOrder);
}

export function ordersToCsv(orders: OrderDto[]) {
  const header = [
    "id",
    "kiosk_id",
    "token_number",
    "status",
    "order_type",
    "payment_method",
    "payment_status",
    "subtotal",
    "tax",
    "discount",
    "total",
    "created_at"
  ];
  const rows = orders.map((order) =>
    [
      order.id,
      order.kioskId || "",
      order.tokenNumber,
      order.status,
      order.orderType,
      order.paymentMethod,
      order.paymentStatus,
      order.subtotal,
      order.tax,
      order.discount,
      order.total,
      order.createdAt
    ]
      .map((value) => `"${String(value).replaceAll('"', '""')}"`)
      .join(",")
  );
  return [header.join(","), ...rows].join("\n");
}
