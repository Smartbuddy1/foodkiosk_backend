import { logActivity } from "../services/auditService.js";
import { mountRc } from "./rc.js";
import { Router, type Request } from "express";
import { createHash, randomBytes, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { authenticate, authorize } from "../middleware/auth.js";
import { authRateLimiter } from "../middleware/rateLimit.js";
import { AppError } from "../middleware/error.js";
import { asyncHandler } from "../utils/asyncHandler.js";

import {
  profiles,
  assignment,
  checkAssignment,
  codeSchema,
  newPasscode,
  passcodeSchema,
} from "./profiles.js";

export const devicesRouter = Router();
devicesRouter.use(profiles);
mountRc(devicesRouter, device);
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
// Reopen an existing, still-authorized Windows profile. Never issue a new
// key or accept an expired setup code as proof of device identity here.
devicesRouter.post(
  "/resume",
  authRateLimiter,
  asyncHandler(async (req, res) => {
    const { kioskCode } = z.object({ kioskCode: codeSchema }).strict().parse(req.body);
    const kiosk = await device(req);
    if (kiosk.kioskCode !== kioskCode)
      throw new AppError(403, "Saved pairing does not match this kiosk.");
    res.set("Cache-Control", "no-store").json({ resumed: true, kioskCode });
  }),
);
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
        rcHash: true,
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
  ["/", "/register"],
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        restaurantId: z.string().uuid(),
        kioskCode: codeSchema,
        passcode: passcodeSchema,
        ...assignment,
        branch: z.string().trim().max(100).optional(),
        projectId: z.string().uuid(),
        name: z.string().trim().min(1).max(100),
      })
      .parse(req.body);
    await requireProject(data.restaurantId, data.projectId);
    const { passcode, ...fields } = data;
    await checkAssignment(data.restaurantId, fields);
    const setup = await newPasscode(passcode);
    const kiosk = await prisma.kiosk.create({
      data: {
        ...fields,
        ...setup,
        // No usable device key exists until the Windows app redeems the passcode.
        keyHash: randomBytes(32).toString("hex"),
      },
      select: { id: true, kioskCode: true },
    });
    res.set("Cache-Control", "no-store").status(201).json({
      ...kiosk, expiresAt: setup.setupExpires,
    });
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
    const pending = ["Offered", "Ready", "Paused", "Applying"];
    const include = {rcRelease:{select:{fromVersion:true,notes:true}}};
    const [open,recent] = await prisma.$transaction([
      prisma.updateCheck.findMany({
        where:{status:{in:pending}},include,orderBy:{id:"desc"},
      }),
      prisma.updateCheck.findMany({
        where:{status:{notIn:pending}},include,orderBy:{id:"desc"},take:100,
      }),
    ]);
    const history=[...open,...recent];
    res.json({ history, canPublish: !!releaseKey(), rcEnabled: true });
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
          rcHash: null,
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
        where: { kioskId: { in: ids }, rcVersion:null, status: { in: ["Queued", "Checking"] } },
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
      where: { id: kiosk.id, keyHash: kiosk.keyHash, enabled: true, updateStatus: kiosk.updateStatus },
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
    // A late heartbeat must not undo a reset or fetch tickets with a revoked key.
    if (!updated.count) await device(req);
    if (updated.count && req.body.agentVersion) {
      const latest = await prisma.updateCheck.findFirst({
        where: { kioskId: kiosk.id, rcVersion:null, status: { in: ["Queued", "Checking"] } },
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
