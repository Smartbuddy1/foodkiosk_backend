import { logActivity } from "../services/auditService.js";
import { Router, type Request } from "express";
import { createHash, randomBytes, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { authenticate, authorize } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { asyncHandler } from "../utils/asyncHandler.js";

import {
  profiles,
  assignment,
  checkAssignment,
  codeSchema,
  newPasscode,
  publicCode,
} from "./profiles.js";

export const devicesRouter = Router();
devicesRouter.use(profiles);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export async function device(req: Request) {
  const key = req.header("x-kiosk-key");
  if (!key) throw new AppError(401, "Kiosk pairing required");
  const kiosk = await prisma.kiosk.findUnique({
    where: { keyHash: hash(key) },
    include: { restaurant: true, project: true },
  });
  if (
    !kiosk?.enabled ||
    !kiosk.restaurant.isActive ||
    kiosk.project?.isActive === false
  )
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
      orderBy: { number: "desc" },
      select: {
        id: true,
        name: true,
        number: true,
        kioskCode: true,
        allProducts: true,
        productIds: true,
        setupExpires: true,
        branch: true,
        projectId: true,
        project: { select: { name: true, isActive: true } },
        enabled: true,
        restaurantId: true,
        agentVersion: true,
        updateStatus: true,
        lastSeen: true,
        issue: true,
        restaurant: { select: { name: true, isActive: true } },
      },
    });
    const offlineBefore = Date.now() - 30_000;
    res.json({
      devices: devices.map((k) => ({
        ...k,
        status:
          !k.enabled || !k.restaurant.isActive || k.project?.isActive === false
            ? "Disabled"
            : !k.lastSeen
              ? "No check-in"
              : k.lastSeen.getTime() < offlineBefore ||
                  k.issue === "Internet offline"
                ? "Offline"
                : k.issue === "Printer issue"
                  ? "Printer issue"
                  : "Online",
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
        pairByCode: z.boolean().optional(),
        kioskCode: codeSchema.optional(),
        ...assignment,
        branch: z.string().trim().max(100).optional(),
        projectId: z.string().uuid(),
        name: z.string().trim().min(1).max(100),
      })
      .parse(req.body);
    await requireProject(data.restaurantId, data.projectId);
    const key = randomBytes(32).toString("hex");
    const { pairByCode, kioskCode, ...fields } = data;
    await checkAssignment(data.restaurantId, fields);
    const setup = pairByCode ? await newPasscode() : null;
    const kiosk = await prisma.$transaction(async (db) => {
      const created = await db.kiosk.create({
        data: {
          ...fields,
          keyHash: hash(key),
          setupHash: setup?.setupHash,
          setupExpires: setup?.setupExpires,
        },
      });
      let code = kioskCode || publicCode(created.number);
      if (
        !kioskCode &&
        (await db.kiosk.findUnique({
          where: { kioskCode: code },
          select: { id: true },
        }))
      )
        code += "-" + randomBytes(3).toString("hex").toUpperCase();
      return db.kiosk.update({
        where: { id: created.id },
        data: { kioskCode: code },
      });
    });
    res
      .set("Cache-Control", "no-store")
      .status(201)
      .json(
        setup
          ? {
              id: kiosk.id,
              kioskCode: kiosk.kioskCode,
              passcode: setup.passcode,
              expiresAt: setup.setupExpires,
            }
          : { id: kiosk.id, key },
      );
  }),
);
async function requireProject(restaurantId: string, id: string) {
  if (
    !(await prisma.project.findFirst({
      where: {
        id,
        restaurantId,
        isActive: true,
        restaurant: { isActive: true },
      },
    }))
  )
    throw new AppError(
      400,
      "Select an active project belonging to this client.",
    );
}

devicesRouter.delete(
  "/:id",
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (await prisma.order.findFirst({ where: { kioskId: id } }))
      throw new AppError(
        409,
        "This kiosk has orders. Disable it in Service instead.",
      );
    const removed = await prisma.kiosk.deleteMany({
      where: { id, lastSeen: null, checks: { none: {} } },
    });
    if (!removed.count)
      throw new AppError(
        409,
        "This kiosk has activity. Disable it in Service instead.",
      );
    res.sendStatus(204);
  }),
);
devicesRouter.patch(
  "/:id",
  authenticate,
  authorize("super_admin", "admin"),
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        enabled: z.boolean(),
        ...assignment,
        kioskCode: codeSchema,
        name: z.string().trim().min(1).max(100),
        branch: z.string().trim().max(100),
        projectId: z.string().uuid(),
      })
      .partial()
      .strict()
      .parse(req.body);
    const kiosk = await prisma.kiosk.findUniqueOrThrow({
      where: { id: req.params.id },
    });
    if (
      req.user!.role !== "super_admin" &&
      (req.user!.restaurantId !== kiosk.restaurantId ||
        data.enabled !== undefined ||
        data.projectId !== undefined ||
        data.kioskCode !== undefined)
    )
      throw new AppError(403, "Only Super Admin can change kiosk access.");
    await checkAssignment(kiosk.restaurantId, data);
    if (data.projectId)
      await requireProject(kiosk.restaurantId, data.projectId);
    await prisma.kiosk.update({ where: { id: kiosk.id }, data });
    await logActivity(req.user, "kiosk.edit", {
      kioskId: kiosk.id,
      fields: Object.keys(data),
    });
    res.sendStatus(204);
  }),
);
const eligible = {
  enabled: true,
  restaurant: { isActive: true },
  OR: [{ projectId: null }, { project: { isActive: true } }],
};

const releaseKey = () => process.env.FOOD_RELEASE_PUBLIC_KEY?.trim();
devicesRouter.get(
  "/updates",
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (_req, res) => {
    const history = await prisma.updateCheck.findMany({
      orderBy: { id: "desc" },
      take: 100,
    });
    res.json({ history, canPublish: !!releaseKey() });
  }),
);

// A release notice requests an update check. The agent alone chooses and verifies the executable.
devicesRouter.post(
  "/updates",
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const { ids, release } = z
      .object({
        ids: z.array(z.string().uuid()).min(1).max(500),
        release: z
          .object({
            version: z
              .string()
              .max(40)
              .regex(/^\d+\.\d+\.\d+$/),
            signature: z.string().max(128),
          })
          .strict(),
      })
      .parse(req.body);
    const key = releaseKey();
    if (!key)
      throw new AppError(503, "Configure the Food release public key first.");
    const publicKey = createPublicKey({
      key: Buffer.from(key, "base64"),
      format: "der",
      type: "spki",
    });
    if (
      publicKey.asymmetricKeyType !== "ed25519" ||
      !verify(
        null,
        Buffer.from("food-kiosk:" + release.version),
        publicKey,
        Buffer.from(release.signature, "base64"),
      )
    )
      throw new AppError(400, "Invalid Food release signature.");
    await prisma.$transaction(async (db) => {
      const queued = await db.kiosk.updateMany({
        where: {
          id: { in: ids },
          ...eligible,
          agentVersion: { not: null },
          NOT: { updateStatus: "Development" },
        },
        data: { updateStatus: "Check requested" },
      });
      if (queued.count !== ids.length)
        throw new AppError(
          409,
          "Refresh and select eligible production kiosks.",
        );
      await db.updateCheck.updateMany({
        where: { kioskId: { in: ids }, status: { in: ["Queued", "Checking"] } },
        data: { status: "Superseded" },
      });
      await db.updateCheck.createMany({
        data: ids.map((kioskId) => ({ kioskId, version: release.version })),
      });
    });
    res.sendStatus(204);
  }),
);

devicesRouter.post(
  "/:id/check-update",
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const change = await prisma.kiosk.updateMany({
      where: { id: req.params.id, ...eligible },
      data: { updateStatus: "Check requested" },
    });
    if (!change.count) throw new AppError(404, "Active kiosk required");
    await logActivity(req.user, "kiosk.check-update", {
      kioskId: req.params.id,
    });
    res.sendStatus(204);
  }),
);
devicesRouter.post(
  "/heartbeat",
  asyncHandler(async (req, res) => {
    const kiosk = await device(req);
    const issue = z
      .enum(["Printer issue", "Internet offline"])
      .nullable()
      .parse(req.body.issue);
    const checkForUpdate =
      kiosk.updateStatus === "Check requested" && !!req.body.agentVersion;
    // A new request arriving after the read must survive until the next heartbeat.
    const updated = await prisma.kiosk.updateMany({
      where: { id: kiosk.id, updateStatus: kiosk.updateStatus },
      data: {
        lastSeen: new Date(),
        issue,
        ...z
          .object({
            agentVersion: z.string().max(40).optional(),
            updateStatus: z
              .enum([
                "Checking",
                "Current",
                "Downloading",
                "Ready to install",
                "Update failed",
                "Development",
              ])
              .optional(),
          })
          .parse(req.body),
      },
    });
    if (updated.count && req.body.agentVersion) {
      const latest = await prisma.updateCheck.findFirst({
        where: { kioskId: kiosk.id, status: { in: ["Queued", "Checking"] } },
        orderBy: { id: "desc" },
      });
      if (latest) {
        const status =
          req.body.agentVersion === latest.version
            ? "Version reported"
            : checkForUpdate
              ? "Checking"
              : req.body.updateStatus === "Update failed"
                ? "Failed"
                : req.body.updateStatus === "Current"
                  ? "Different version"
                  : "Checking";
        if (status !== latest.status)
          await prisma.updateCheck.updateMany({
            where: { id: latest.id, status: latest.status },
            data: { status },
          });
      }
    }
    const ticket = issue
      ? null
      : await prisma.order.findFirst({
          where: { kioskId: kiosk.id, paymentStatus: "PAID", printedAt: null },
          orderBy: { id: "asc" },
          select: { id: true, tokenNumber: true, total: true },
        });
    res.json({
      restaurantId: kiosk.restaurantId,
      kioskId: kiosk.id,
      shopName: kiosk.restaurant.name,
      kioskName: kiosk.name,
      ticket,
      checkForUpdate,
    });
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
