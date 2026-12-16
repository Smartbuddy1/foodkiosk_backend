import {logActivity} from "../services/auditService.js";
import { Router, type Request } from "express";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { authenticate, authorize } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const devicesRouter = Router();
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export async function device(req: Request) {
  const key = req.header("x-kiosk-key");
  if (!key) throw new AppError(401, "Kiosk pairing required");
  const kiosk = await prisma.kiosk.findUnique({
    where: { keyHash: hash(key) },
    include: { restaurant: true },
  });
  if (!kiosk?.enabled || !kiosk.restaurant.isActive)
    throw new AppError(403, "Kiosk disabled");
  return kiosk;
}
devicesRouter.get(
  "/",
  authenticate,
  authorize("super_admin", "admin", "manager"),
  asyncHandler(async (req, res) => {
    const restaurantId =
      req.user!.role === "super_admin"
        ? req.header("x-client-id")
        : (req.user!.restaurantId ?? "");
    const devices = await prisma.kiosk.findMany({
      where: { restaurantId },
      select: {
        id: true,
        name: true,
        enabled: true,
        restaurantId: true,
        agentVersion:true,updateStatus:true,lastSeen: true,
        issue: true,
        restaurant: { select: { name: true, isActive: true } },
      },
    });
    res.json({
      devices: devices.map((k) => ({
        ...k,
        status:
          !k.enabled || !k.restaurant.isActive
            ? "Disabled"
            : !k.lastSeen || Date.now() - k.lastSeen.getTime() > 30000
              ? "Offline"
              : k.issue ? "Offline" : "Online",
      })),
    });
  }),
);
devicesRouter.post(
  "/",
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        restaurantId: z.string().uuid(),
        name: z.string().trim().min(1).max(100),
      })
      .parse(req.body);
    const client = await prisma.restaurant.findFirst({ where: { id: data.restaurantId, isActive: true } });
    if (!client) throw new AppError(400, "Select an active client.");
    const key = randomBytes(32).toString("hex");
    const kiosk = await prisma.kiosk.create({
      data: { ...data, keyHash: hash(key) },
    });
    res.status(201).json({ id: kiosk.id, key });
  }),
);
devicesRouter.patch(
  "/:id",
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    await prisma.kiosk.update({
      where: { id: req.params.id },
      data: z.object({ enabled: z.boolean() }).parse(req.body),
    });
    res.sendStatus(204);
  }),
);
devicesRouter.post(
  "/:id/check-update",
  authenticate,
  authorize("super_admin"),
  asyncHandler(async(req,res)=>{
    const change=await prisma.kiosk.updateMany({
      where:{id:req.params.id,enabled:true,restaurant:{isActive:true}},
      data:{updateStatus:"Check requested"}
    });
    if(!change.count)throw new AppError(404,"Active kiosk required");
    await logActivity(req.user,"kiosk.check-update",{kioskId:req.params.id});
    res.sendStatus(204);
  })
);
devicesRouter.post(
  "/heartbeat",
  asyncHandler(async (req, res) => {
    const kiosk = await device(req);
    const issue = z
      .enum(["Printer issue", "Internet offline"])
      .nullable()
      .parse(req.body.issue);
    const checkForUpdate=kiosk.updateStatus==="Check requested" && !!req.body.agentVersion;
    // A new request arriving after the read must survive until the next heartbeat.
    await prisma.kiosk.updateMany({
      where: { id: kiosk.id, updateStatus:kiosk.updateStatus },
      data: { lastSeen: new Date(), issue, ...z.object({agentVersion:z.string().max(40).optional(),updateStatus:z.enum(["Checking","Current","Downloading","Ready to install","Update failed","Development"]).optional()}).parse(req.body) },
    });
    const ticket = issue
      ? null
      : await prisma.order.findFirst({
          where: { kioskId: kiosk.id, paymentStatus: "PAID", printedAt: null },
          orderBy: { id: "asc" },
          select: { id: true, tokenNumber: true, total: true },
        });
    res.json({ restaurantId: kiosk.restaurantId, ticket, checkForUpdate });
  }),
);
devicesRouter.post(
  "/printed/:id",
  asyncHandler(async (req, res) => {
    const kiosk = await device(req);
    await prisma.order.updateMany({
      where: {
        id: Number(req.params.id),
        kioskId: kiosk.id,
        paymentStatus: "PAID",
      },
      data: { printedAt: new Date() },
    });
    res.sendStatus(204);
  }),
);
