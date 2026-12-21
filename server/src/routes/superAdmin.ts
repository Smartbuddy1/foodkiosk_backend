import {
  indiaTime,
  indiaDay,
  startOfIndiaDay,
  dayMs,
} from "../utils/indiaTime.js";
import { disconnectRestaurant } from "../config/socket.js";
import { Router } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { AppError } from "../middleware/error.js";
import { prisma } from "../config/prisma.js";
import { authorize } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const superAdminRouter = Router();

import { displayFields } from "./profiles.js";

const restaurantSchema = z.object({
  name: z.string().trim().min(2).max(100),
  kioskHeading: z.string().trim().max(80).optional(),
  kioskDescription: z.string().trim().max(240).optional(),
  ...displayFields,
  isActive: z.boolean().default(true),
});

const adminUserSchema = z.object({
  name: z.string().min(2),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(6).max(72),
});

// GET all restaurants
superAdminRouter.get(
  "/restaurants",
  authorize("super_admin"),
  asyncHandler(async (_req, res) => {
    const restaurants = await prisma.restaurant.findMany({
      include: {
        projects: {
          orderBy: { createdAt: "desc" },
          include: { _count: { select: { kiosks: true } } },
        },
        _count: { select: { kiosks: true, menuItems: true } },
        users: {
          where: { role: "ADMIN" },
          select: { id: true, name: true, email: true, createdAt: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    const paid = await prisma.order.aggregate({
      where: { paymentStatus: "PAID" },
      _count: true,
      _sum: { total: true },
    });
    const now = new Date();
    const since = new Date(
      startOfIndiaDay(indiaDay(now)).getTime() - 6 * dayMs,
    );
    const recent = await prisma.order.findMany({
      where: { paymentStatus: "PAID", createdAt: { gte: since, lte: now } },
      select: { createdAt: true, total: true },
    });
    const daily = new Map<string, number>();
    for (let i = 0; i < 7; i++)
      daily.set(indiaDay(new Date(since.getTime() + i * dayMs)), 0);
    for (const order of recent) {
      const day = indiaDay(order.createdAt);
      daily.set(day, (daily.get(day) || 0) + Number(order.total));
    }
    res.json({
      restaurants,
      asOf: indiaDay(now),
      trend: Array.from(daily, ([date, revenue]) => ({ date, revenue })),
      paidCount: paid._count,
      revenue: Number(paid._sum.total || 0),
    });
  }),
);

// CREATE restaurant & admin
superAdminRouter.post(
  "/restaurants",
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const restaurantInput = restaurantSchema.parse(req.body.restaurant);
    const adminInput = adminUserSchema.parse(req.body.admin);

    const passwordHash = await bcrypt.hash(adminInput.password, 10);

    const restaurant = await prisma.restaurant.create({
      data: {
        ...restaurantInput,
        categories: { create: { name: "Menu" } },
        users: {
          create: {
            name: adminInput.name,
            email: adminInput.email,
            passwordHash,
            role: "ADMIN",
          },
        },
      },
      include: {
        users: {
          select: { id: true, name: true, email: true, createdAt: true },
        },
      },
    });

    res.status(201).json({ restaurant });
  }),
);

const adminOnly = authorize("super_admin");
superAdminRouter.put(
  "/restaurants/:id",
  adminOnly,
  asyncHandler(async (req, res) => {
    const { admin, ...data } = restaurantSchema
      .partial()
      .extend({
        admin: adminUserSchema
          .omit({ password: true })
          .extend({ id: z.number().int() })
          .optional(),
      })
      .parse(req.body);
    const restaurant = await prisma.$transaction(async (db) => {
      if (admin)
        await db.user.update({
          where: { id: admin.id, restaurantId: req.params.id, role: "ADMIN" },
          data: { name: admin.name, email: admin.email },
        });
      return db.restaurant.update({ where: { id: req.params.id }, data });
    });
    if (!restaurant.isActive || admin) disconnectRestaurant(restaurant.id);
    res.json({ restaurant });
  }),
);

superAdminRouter.delete(
  "/restaurants/:id",
  adminOnly,
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    const removed = await prisma.restaurant.deleteMany({
      where: {
        id,
        projects: { none: {} },
        kiosks: { none: {} },
        menuItems: { none: {} },
        orders: { none: {} },
        categories: { every: { name: "Menu" } },
        promoCodes: { none: {} },
        users: { every: { role: "ADMIN", activityLogs: { none: {} } } },
      },
    });
    if (!removed.count)
      throw new AppError(
        409,
        "This client has linked data. Suspend it in Edit instead.",
      );
    disconnectRestaurant(id);
    res.sendStatus(204);
  }),
);

const projectSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).default(""),
  isActive: z.boolean().default(true),
});
superAdminRouter.post(
  "/projects",
  adminOnly,
  asyncHandler(async (req, res) => {
    const data = projectSchema
      .extend({ restaurantId: z.string().uuid() })
      .parse(req.body);
    const client = await prisma.restaurant.findFirst({
      where: { id: data.restaurantId, isActive: true },
    });
    if (!client) throw new AppError(400, "Select an active client.");
    res.status(201).json(await prisma.project.create({ data }));
  }),
);
superAdminRouter.put(
  "/projects/:id",
  adminOnly,
  asyncHandler(async (req, res) => {
    const data = projectSchema.strict().parse(req.body);
    res.json(
      await prisma.project.update({ where: { id: req.params.id }, data }),
    );
  }),
);
superAdminRouter.delete(
  "/projects/:id",
  adminOnly,
  asyncHandler(async (req, res) => {
    const removed = await prisma.project.deleteMany({
      where: { id: req.params.id, kiosks: { none: {} } },
    });
    if (!removed.count)
      throw new AppError(
        409,
        "Move the project's kiosks first, or deactivate the project.",
      );
    res.sendStatus(204);
  }),
);
