import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { authorize } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { dayMs, indiaDay, startOfIndiaDay } from "../utils/indiaTime.js";

const filters = z.object({
  from: z.string().date(),
  to: z.string().date(),
  clientId: z.string().min(1).max(100).optional(),
  kioskId: z.string().min(1).max(100).optional(),
  method: z.enum(["UPI", "CARD", "CASH"]).optional(),
  q: z.string().trim().max(100).default(""),
  view: z
    .enum(["transactions", "dishes", "analytics", "payments"])
    .default("transactions"),
  page: z.coerce.number().int().positive().max(1000000).default(1),
  download: z.literal("1").optional(),
});
const { sql, empty } = Prisma;
export const reportsRouter = Router();
reportsRouter.get(
  "/",
  authorize("super_admin", "admin", "manager"),
  asyncHandler(async (req, res) => {
    const f = filters.parse(req.query);
    const forced =
      req.user!.role === "super_admin"
        ? req.header("x-client-id")
        : req.user!.restaurantId;
    if (
      (!forced && req.user!.role !== "super_admin") ||
      (forced && f.clientId && forced !== f.clientId)
    )
      throw new AppError(403, "Choose an assigned client");
    const client = forced || f.clientId;
    const from = startOfIndiaDay(f.from).getTime(),
      end = startOfIndiaDay(f.to).getTime() + dayMs;
    if (end <= from || end - from > 366 * dayMs)
      throw new AppError(400, "Select a period of 1 to 366 days");
    const kiosks = await prisma.kiosk.findMany({
      where: { restaurantId: client },
      select: { id: true, number:true, kioskCode:true, restaurantId:true, name: true, restaurant: { select: { name: true } } },
      orderBy: { name: "asc" },
    });
    if (f.kioskId && !kiosks.some((k) => k.id === f.kioskId))
      throw new AppError(403, "Unknown kiosk for this client");
    // Match the public kiosk identifier shown by the dashboard and reports.
    const machine = sql`coalesce(k.kiosk_code, 'KIOSK-' || CASE WHEN k.number < 10 THEN '0' ELSE '' END || k.number::text)`;
    const match = f.q
      ? sql` AND (strpos(lower(coalesce(o.razorpay_payment_id,'')||' '||coalesce(o.razorpay_qr_id,'')||' '||coalesce(o.razorpay_order_id,'')||' '||r.name||' '||coalesce(k.name,'')), lower(${f.q}))>0
    OR upper(${f.q})=${machine}
    OR CAST(o.token_number AS TEXT)=${f.q.replace(/^#/, "")}
    OR EXISTS(SELECT 1 FROM order_items s JOIN menu_items m ON m.id=s.menu_item_id WHERE s.order_id=o.id AND strpos(lower(m.name),lower(${f.q}))>0))`
      : empty;
    // Prisma stores UTC timestamps. Scope every aggregation before joining line items.
    const scope = sql`FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
    LEFT JOIN kiosks k ON k.id=o.kiosk_id AND k.restaurant_id=o.restaurant_id
    WHERE o.created_at>=${new Date(from).toISOString()}::timestamp AND o.created_at<${new Date(end).toISOString()}::timestamp
    ${client ? sql`AND o.restaurant_id=${client}` : empty}
    ${f.kioskId ? sql`AND o.kiosk_id=${f.kioskId}` : empty}
    ${f.method ? sql`AND o.payment_method=${f.method}::"PaymentMethod"` : empty}
    ${match}`;
    const paid = sql`${scope} AND o.payment_status='PAID'`;
    const transactions = f.view === "payments" ? scope : paid;
    const items = sql`FROM (SELECT o.id,o.restaurant_id,r.name AS client ${paid}) t
    JOIN order_items i ON i.order_id=t.id JOIN menu_items m ON m.id=i.menu_item_id AND m.restaurant_id=t.restaurant_id
    JOIN categories c ON c.id=m.category_id`;
    const gross = sql`round(sum(i.quantity*round(i.unit_price*100))/100.0,2)::float8`;
    const sales = sql`round(sum(round(o.total*100))/100.0,2)::float8`;
    const dishes = sql`SELECT t.client AS "Client",m.name AS "Dish",c.name AS "Category",sum(i.quantity) AS "Quantity",
    ${gross} AS "Gross" ${items} GROUP BY t.client,m.id,c.name ORDER BY "Quantity" DESC,m.id`;
    const indiaTimestamp = sql`(o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')`;
    const log = sql`SELECT to_char(${indiaTimestamp},'YYYY-MM-DD HH24:MI:SS') AS "IST",
    r.name AS "Client",coalesce(k.name,'Unassigned') AS "Kiosk",${machine} AS "Machine",o.token_number AS "Token",
    coalesce(o.razorpay_qr_id,o.razorpay_order_id) AS "GatewayReference",o.razorpay_payment_id AS "Payment",o.payment_method AS "Method",
    o.payment_status AS "State",round(o.subtotal,2)::float8 AS "Subtotal",round(o.discount,2)::float8 AS "Discount",round(o.tax,2)::float8 AS "Tax",
    round(o.packaging_charge,2)::float8 AS "Packaging",round(o.total,2)::float8 AS "Total",
    (SELECT string_agg(i.quantity || ' x ' || m.name,', ' ORDER BY i.id) FROM order_items i JOIN menu_items m ON m.id=i.menu_item_id WHERE i.order_id=o.id) AS "Items"
    ${transactions} ORDER BY o.created_at DESC,o.id DESC`;
    const pageSize = 20;
    const limit = f.download ? 10001 : pageSize;
    const offset = f.download ? 0 : (f.page - 1) * pageSize;
    const period = end - from > 62 * dayMs ? "YYYY-MM" : "YYYY-MM-DD";
    // A capture during pagination/aggregation must not change the totals within this response.
    const result = await prisma.$transaction(async (db) => {
      const query = (s: Prisma.Sql) =>
        db.$queryRaw<Record<string, unknown>[]>(s);
      const [summary] =
        await query(sql`SELECT count(*) AS orders,coalesce(${sales},0) AS revenue,
      coalesce(round(sum(o.tax),2),0)::float8 AS tax,coalesce(round(sum(o.discount),2),0)::float8 AS discount,
      coalesce(round(sum(o.packaging_charge),2),0)::float8 AS packaging ${paid}`);
      if (f.view === "analytics" || f.view === "dishes") {
        const [dishTotals] = await query(sql`SELECT coalesce(sum(i.quantity),0) AS units,coalesce(${gross},0) AS gross ${items}`);
        Object.assign(summary, dishTotals);
      }
      if (f.view === "analytics") {
        const series = async (key: Prisma.Sql) =>
          query(
            sql`SELECT ${key} AS name,${sales} AS value ${paid} GROUP BY 1 ORDER BY 1`,
          );
        return {
          summary,
          asOf: indiaDay(new Date()),
          interval:period==="YYYY-MM"?"month":"day",
          trend: await series(
            sql`to_char(${indiaTimestamp},${period})`,
          ),
          methods: await series(sql`o.payment_method`),
          fleet: await query(
            sql`SELECT coalesce(${machine}||' · '||k.name,'Unassigned')||' / '||r.name AS name,${sales} AS value ${paid} GROUP BY r.id,k.id ORDER BY value DESC LIMIT 10`,
          ),
          categories: await query(
            sql`SELECT c.name AS name,${gross} AS value ${items} GROUP BY c.name ORDER BY value DESC LIMIT 10`,
          ),
          top: await query(
            sql`SELECT "Dish"||' / '||"Client" AS name,"Quantity" AS value FROM (${dishes}) ranked LIMIT 10`,
          ),
        };
      }
      const [count] = await query(
        f.view === "dishes"
          ? sql`SELECT count(distinct m.id) AS n ${items}`
          : sql`SELECT count(*) AS n ${transactions}`,
      );
      if (f.download && Number(count.n) > 10000)
        throw new AppError(
          400,
          "Narrow the date range to export up to 10,000 rows",
        );
      const rows = await query(
        sql`${f.view === "dishes" ? dishes : log} LIMIT ${limit} OFFSET ${offset}`,
      );
      return { summary, count: count.n, rows, pageSize };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    res.set("Cache-Control", "private, no-store");
    res
      .type("json")
      .send(
        JSON.stringify({ ...result, kiosks }, (_, v) =>
          typeof v === "bigint" ? Number(v) : v,
        ),
      );
  }),
);
