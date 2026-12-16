import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { Role } from "@food/shared";
import { env } from "../config/env.js";
import { prisma } from "../config/prisma.js";
import { redis } from "../config/redis.js";
import { AppError } from "./error.js";

type JwtPayload = {
  version?: number;
  sub: string;
  email: string;
  role: Role;
  name: string;
  restaurantId: string | null;
};

export function signAccessToken(user: Express.User, version = 0) {
  return jwt.sign(
    {
      version,
      email: user.email,
      role: user.role,
      name: user.name,
      restaurantId: user.restaurantId || null
    },
    env.JWT_SECRET,
    {
      subject: String(user.id),
      expiresIn: env.JWT_EXPIRES_IN as any
    }
  );
}

export async function resolveSession(token: string): Promise<Express.User> {
  let claims: JwtPayload;
  try {
    claims = jwt.verify(token, env.JWT_SECRET) as JwtPayload;
  } catch {
    throw new AppError(401, "Invalid or expired token");
  }
  const id = Number(claims.sub);
  if (!Number.isSafeInteger(id) || id < 1) throw new AppError(401, "Invalid account");
  if (redis && await redis.get(`jwt:blacklist:${token}`)) throw new AppError(401, "Token has been revoked");

  const user = await prisma.user.findUnique({
    where: { id },
    select: { sessionVersion: true, email: true, name: true, role: true, restaurantId: true, restaurant: { select: { isActive: true } } }
  });
  if (!user || user.sessionVersion !== (claims.version ?? 0) || user.email !== claims.email || user.role.toLowerCase() !== claims.role)
    throw new AppError(401, "Please sign in again");
  if (user.role !== "SUPER_ADMIN" && !user.restaurant?.isActive)
    throw new AppError(403, "Client suspended or unassigned");
  return { id, email: user.email, name: user.name, role: claims.role, restaurantId: user.restaurantId };
}

export async function blacklistToken(token: string) {
  if (!redis) return;
  const decoded = jwt.decode(token) as { exp?: number } | null;
  const ttl = decoded?.exp ? Math.max(decoded.exp - Math.floor(Date.now() / 1000), 1) : 60 * 60;
  await redis.set(`jwt:blacklist:${token}`, "1", "EX", ttl);
}

export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
  if (!token) return next(new AppError(401, "Missing bearer token"));

  try {
    req.user = await resolveSession(token);
    req.token = token;
    return next();
  } catch (error) {
    return next(error);
  }
}

export function authorize(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new AppError(401, "Authentication required"));
    if (roles.includes(req.user.role)) return next();
    return next(new AppError(403, "Insufficient permissions"));
  };
}
