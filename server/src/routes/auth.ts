import { Router } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import type { Role } from "@food/shared";
import { prisma } from "../config/prisma.js";
import { disconnectAccount } from "../config/socket.js";
import { authenticate, blacklistToken, signAccessToken } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { loginSchema } from "../validators/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { logActivity } from "../services/auditService.js";

export const authRouter = Router();

const toRole = (role: string) => role.toLowerCase() as Role;

authRouter.post(
  "/login",
  asyncHandler(async (req, res) => {
    const input = loginSchema.parse(req.body);
    const email = input.email.toLowerCase();
    const exact = await prisma.user.findUnique({ where: { email: input.email } });
    const user = exact ?? (email !== input.email
      ? await prisma.user.findUnique({ where: { email } })
      : null);
    if (!user) throw new AppError(401, "Invalid email or password");

    const isValid = await bcrypt.compare(input.password, user.passwordHash);
    if (!isValid) throw new AppError(401, "Invalid email or password");

    if(user.role!=="SUPER_ADMIN" && (!user.restaurantId || !await prisma.restaurant.findFirst({where:{id:user.restaurantId,isActive:true}}))) throw new AppError(403,"Client suspended or unassigned");
    const payload = {
      id: user.id,
      email: user.email,
      name: user.name,
      restaurantId: user.restaurantId,
      role: toRole(user.role)
    };
    const token = signAccessToken(payload, user.sessionVersion);
    await logActivity(payload, "auth.login");

    res.json({ token, user: payload });
  })
);

authRouter.post(
  "/password",
  authenticate,
  asyncHandler(async (req, res) => {
    const input = z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(6).max(72).refine(p => p.trim().length >= 6 && Buffer.byteLength(p) <= 72,
        "Use at least 6 characters and up to 72 bytes.")
    }).parse(req.body);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
    if (!(await bcrypt.compare(input.currentPassword, user.passwordHash)))
      throw new AppError(403, "Current password is incorrect.");
    if (await bcrypt.compare(input.newPassword, user.passwordHash))
      throw new AppError(400, "Choose a different password.");
    const passwordHash = await bcrypt.hash(input.newPassword, 12);
    const result = await prisma.user.updateMany({
      where: { id: user.id, sessionVersion: user.sessionVersion },
      data: { passwordHash, sessionVersion: { increment: 1 } }
    });
    if (!result.count) throw new AppError(409, "Account changed. Sign in again.");
    disconnectAccount(user.id);
    await logActivity(req.user, "auth.password_changed");
    res.status(204).end();
  })
);

authRouter.post(
  "/logout",
  authenticate,
  asyncHandler(async (req, res) => {
    if (req.token) await blacklistToken(req.token);
    await logActivity(req.user, "auth.logout");
    res.status(204).send();
  })
);

authRouter.get(
  "/me",
  authenticate,
  asyncHandler(async (req, res) => {
    res.json({ user: req.user });
  })
);
