import {
  indiaTime,
  indiaDay,
  startOfIndiaDay,
  dayMs,
} from "../utils/indiaTime.js";
import { disconnectAccount, disconnectRestaurant } from "../config/socket.js";
import { logActivity } from "../services/auditService.js";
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

const adminPassword = z
  .string()
  .min(6)
  .max(72)
  .refine(
    (value) => value.trim().length >= 6 && Buffer.byteLength(value) <= 72,
    "Use at least 6 characters and up to 72 bytes.",
  );
const adminUserSchema = z.object({
  name: z.string().trim().min(2),
  email: z.string().trim().toLowerCase().email(),
  password: adminPassword,
});
const adminId = z.number().int().positive();
const editAdminSchema = adminUserSchema
  .extend({
    id: adminId.optional(),
    password: adminPassword.optional(),
  })
  .strict()
  .refine((admin) => admin.id !== undefined || !!admin.password, {
    message: "Set a password to create the client login.",
  })
  .or(z.object({ id: adminId, password: adminPassword }).strict());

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
          orderBy: { id: "asc" },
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

    const passwordHash = await bcrypt.hash(adminInput.password, 12);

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

    await logActivity(req.user, "client.admin-created", {
      restaurantId: restaurant.id,
      userId: restaurant.users[0].id,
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
        admin: editAdminSchema.optional(),
      })
      .parse(req.body);
    const passwordHash = admin?.password
      ? await bcrypt.hash(admin.password, 12)
      : undefined;
    const restaurantId = req.params.id;
    const result = await prisma.$transaction(async (db) => {
      // Lock even on login-only requests, where the profile patch is empty.
      if (admin && admin.id === undefined) {
        await db.$queryRaw`SELECT id FROM restaurants WHERE id = ${restaurantId} FOR UPDATE`;
      }
      const restaurant = Object.keys(data).length
        ? await db.restaurant.update({ where: { id: restaurantId }, data })
        : await db.restaurant.findUniqueOrThrow({
            where: { id: restaurantId },
          });
      if (!admin) return { restaurant };
      if (admin.id === undefined) {
        if (!passwordHash || !("email" in admin))
          throw new AppError(400, "Enter the admin name, email and password.");
        const { name, email } = admin;
        const existing = await db.user.findFirst({
          where: { restaurantId, role: "ADMIN" },
          select: { id: true },
        });
        if (existing)
          throw new AppError(
            409,
            "This client already has a login. Refresh Clients and edit the existing admin.",
          );
        const user = await db.user.create({
          data: { restaurantId, role: "ADMIN", name, email, passwordHash },
          select: { id: true },
        });
        return { restaurant, userId: user.id, created: true };
      }
      const where = { id: admin.id, restaurantId, role: "ADMIN" as const };
      // A password reset must not overwrite a concurrent profile edit.
      const profile =
        "email" in admin ? { name: admin.name, email: admin.email } : {};
      const revoke =
        !!passwordHash ||
        (await db.user.findUniqueOrThrow({ where, select: { email: true } }))
          .email !== profile.email;
      await db.user.update({
        where,
        data: {
          ...profile,
          passwordHash,
          sessionVersion: revoke ? { increment: 1 } : undefined,
        },
        select: { id: true },
      });
      return { restaurant, userId: admin.id, revoke };
    });
    if (!result.restaurant.isActive) disconnectRestaurant(restaurantId);
    if (result.revoke && result.userId) disconnectAccount(result.userId);
    if (result.created || result.revoke) {
      await logActivity(
        req.user,
        result.created
          ? "client.admin-created"
          : passwordHash
            ? "client.admin-password-reset"
            : "client.admin-email-changed",
        { restaurantId, userId: result.userId },
      );
    }
    res.json({ restaurant: result.restaurant, passwordSaved: !!passwordHash });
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
