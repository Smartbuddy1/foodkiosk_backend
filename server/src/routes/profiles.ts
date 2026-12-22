import { Router, type Request } from "express";
import bcrypt from "bcryptjs";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { authenticate, authorize } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { authRateLimiter } from "../middleware/rateLimit.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { logActivity } from "../services/auditService.js";

const secureUrl = z
  .string()
  .url()
  .max(2048)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  }, "Use an HTTPS media URL");
const image = z.union([
  z.string().regex(/^\/menu\/display\/[a-f0-9-]{36}$/),
  secureUrl,
]);
export const displayFields = {
  logoUrl: image.nullable().optional(),
  idleMediaMode: z.enum(["none", "images", "video"]).optional(),
  idleImageUrls: z.array(image).max(10).optional(),
  idleVideoUrl: secureUrl.nullable().optional(),
  idleTimeoutSeconds: z.number().int().min(15).max(600).optional(),
  sessionSeconds: z.number().int().min(30).max(600).optional(),
};
export const displaySelect = {
  name: true,
  kioskHeading: true,
  kioskDescription: true,
  logoUrl: true,
  idleMediaMode: true,
  idleImageUrls: true,
  idleVideoUrl: true,
  idleTimeoutSeconds: true,
  sessionSeconds: true,
} as const;

export const assignment = {
  allProducts: z.boolean().optional(),
  productIds: z.array(z.number().int().positive()).max(5000).optional(),
};
export async function checkAssignment(
  restaurantId: string,
  data: { allProducts?: boolean; productIds?: number[] },
) {
  if (data.allProducts === undefined && data.productIds === undefined) return;
  if (data.allProducts === undefined || !data.productIds)
    throw new AppError(400, "Specify the product selection and mode together.");
  const ids = data.productIds;
  if (
    ids.length &&
    (await prisma.menuItem.count({
      where: { restaurantId, id: { in: ids } },
    })) !== ids.length
  )
    throw new AppError(400, "Select products from this restaurant only.");
}

export const codeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^[A-Z0-9][A-Z0-9_-]{2,31}$/,
    "Use 3 to 32 letters, digits, hyphens or underscores.",
  );
export const passcodeSchema = z.string().trim().regex(/^\d{10}$/, "Use a 10-digit kiosk passcode.");
export async function newPasscode(passcode: string) {
  return {
    setupHash: await bcrypt.hash(passcode, 10),
    setupExpires: new Date(Date.now() + 86400000),
  };
}

export const profiles = Router();
const owners = authorize("super_admin", "admin");
function client(req: Request) {
  const id =
    req.user!.role === "super_admin"
      ? req.header("x-client-id")
      : req.user!.restaurantId;
  if (!id) throw new AppError(403, "Select a client");
  return id;
}

profiles.get(
  "/display",
  authenticate,
  owners,
  asyncHandler(async (req, res) => {
    res.json(
      await prisma.restaurant.findUniqueOrThrow({
        where: { id: client(req) },
        select: displaySelect,
      }),
    );
  }),
);
profiles.put(
  "/display",
  authenticate,
  owners,
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        name: z.string().trim().min(2).max(100),
        kioskHeading: z.string().trim().max(80),
        kioskDescription: z.string().trim().max(240),
        ...displayFields,
      })
      .strict()
      .parse(req.body);
    const id = client(req);
    await prisma.restaurant.update({ where: { id }, data });
    await logActivity(req.user, "client.display", { restaurantId: id });
    res.sendStatus(204);
  }),
);

// The admin resizes images to WebP before transport. Never serve arbitrary HTML or SVG.
profiles.post(
  "/images",
  authenticate,
  owners,
  asyncHandler(async (req, res) => {
    const data = z
      .string()
      .max(820000)
      .regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/)
      .parse(req.body.image);
    const bytes = Buffer.from(data.split(",")[1], "base64");
    if (
      bytes.length < 20 ||
      bytes.toString("ascii", 0, 4) !== "RIFF" ||
      bytes.toString("ascii", 8, 12) !== "WEBP"
    )
      throw new AppError(400, "Invalid display image");
    const { id } = await prisma.displayImage.create({
      data: { webp: bytes },
      select: { id: true },
    });
    res.status(201).json({ url: "/menu/display/" + id });
  }),
);

profiles.post(
  ["/:id/passcode", "/:id/setup"],
  authenticate,
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const { kioskCode, passcode } = z.object({
      kioskCode: codeSchema, passcode: passcodeSchema,
    }).strict().parse(req.body);
    const id = req.params.id;
    const setup = await newPasscode(passcode);
    // Changing setup credentials revokes the previous machine immediately.
    // Keep the existing credentials intact if any order still needs the device.
    await prisma.$transaction(async db => {
      const active = await db.kiosk.findUniqueOrThrow({
        where: { id },
        select: {
          enabled: true,
          restaurant: { select: { isActive: true } },
          project: { select: { isActive: true } },
        },
      });
      if (!active.restaurant.isActive || active.project?.isActive === false)
        throw new AppError(409, "Activate this client and project before reconnecting the Mini PC.");
      if (!active.enabled)
        throw new AppError(409, "Enable the kiosk in Service before reconnecting the Mini PC.");
      const changed = await db.kiosk.updateMany({
        where: {
          id, enabled: true,
          restaurant: { isActive: true },
          AND: [{ OR: [{ projectId: null }, { project: { isActive: true } }] }],
          OR: [{ lastSeen: null }, { lastSeen: { lt: new Date(Date.now() - 30000) } }],
        },
        data: {
          kioskCode, ...setup, keyHash: randomBytes(32).toString("hex"),
          lastSeen: null, agentVersion: null, rcHash:null, updateStatus: null, issue: null,
        },
      });
      if (!changed.count)
        throw new AppError(409, "Close the previous kiosk for 30 seconds before setting a new passcode.");
      await db.updateCheck.updateMany({
        where:{kioskId:id,status:{in:["Queued","Checking","Offered","Ready","Paused","Applying"]}},
        data:{status:"Cancelled"},
      });
      const busy = await db.order.findFirst({
        where: { kioskId: id, OR: [
          { paymentStatus: "PENDING" }, { paymentStatus: "PAID", printedAt: null },
        ] },
        select: { id: true },
      });
      if (busy) throw new AppError(409, "Finish the pending payment or print the receipt before resetting.");
    });
    await logActivity(req.user, "kiosk.setup-issued", { kioskId: id });
    res
      .set("Cache-Control", "no-store")
      .json({ kioskCode, expiresAt: setup.setupExpires });
  }),
);

profiles.post(
  "/pair",
  authRateLimiter,
  asyncHandler(async (req, res) => {
    const { kioskCode, passcode } = z
      .object({
        kioskCode: codeSchema,
        passcode: passcodeSchema,
      })
      .parse(req.body);
    const denied = new AppError(
      403,
      "Check the kiosk ID, one-time passcode and active project.",
    );
    const kiosk = await prisma.kiosk.findUnique({ where: { kioskCode } });
    if (
      !kiosk?.setupHash ||
      !kiosk.setupExpires ||
      kiosk.setupExpires <= new Date() ||
      !(await bcrypt.compare(passcode, kiosk.setupHash))
    )
      throw denied;
    // Concurrent redemptions must only install one device key.
    const key = randomBytes(32).toString("hex");
    await prisma.$transaction(async (db) => {
      const changed = await db.kiosk.updateMany({
        where: {
          id: kiosk.id,
          kioskCode,
          setupHash: kiosk.setupHash,
          setupExpires: { gt: new Date() },
          enabled: true,
          restaurant: { isActive: true },
          AND: [
            { OR: [{ projectId: null }, { project: { isActive: true } }] },
            {
              OR: [
                { lastSeen: null },
                { lastSeen: { lt: new Date(Date.now() - 30000) } },
              ],
            },
          ],
        },
        data: {
          setupHash: null,
          setupExpires: null,
          keyHash: createHash("sha256").update(key).digest("hex"),
          issue: "Printer issue",
          lastSeen: null,
          agentVersion: null,
          rcHash: null,
        },
      });
      if (!changed.count)
        throw new AppError(
          409,
          "Close the old kiosk for 30 seconds, check its status and try a fresh passcode.",
        );
      const busy = await db.order.findFirst({
        where: {
          kioskId: kiosk.id,
          OR: [
            { paymentStatus: "PENDING" },
            { paymentStatus: "PAID", printedAt: null },
          ],
        },
        select: { id: true },
      });
      if (busy)
        throw new AppError(
          409,
          "Finish the outstanding payment or receipt before pairing.",
        );
    });
    res
      .set("Cache-Control", "no-store")
      .json({ key, restaurantId: kiosk.restaurantId });
  }),
);
