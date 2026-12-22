import { type Request, type Router } from "express";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { authenticate, authorize } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { logActivity } from "../services/auditService.js";
import protocol from "../services/rc-protocol.cjs";

const active = ["Offered", "Ready", "Paused", "Applying"];
const eligible = {
  enabled: true,
  restaurant: { isActive: true },
  OR: [{ projectId: null }, { project: { isActive: true } }],
};
const id = z.number().int().positive();
const state = z.object({
  version: z.string().regex(/^1\.2\.3-rc\.[1-9]\d{0,5}$/),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});
const meta = {
  version: true,
  fromVersion: true,
  baseHash: true,
  hash: true,
  notes: true,
} as const;

function validate(input: unknown) {
  try {
    return protocol.validate(input);
  } catch {
    throw new AppError(
      400,
      "Invalid Food RC file or signature. Use a signed Food application release.",
    );
  }
}
export function mountRc(
  router: Router,
  device: (req: Request) => Promise<{ id: string; keyHash: string }>,
) {
  const admin = [authenticate, authorize("super_admin")];
  router.post(
    "/rc/publish",
    ...admin,
    asyncHandler(async (req, res) => {
      const { ids, release } = z
        .object({
          ids: z.array(z.string().uuid()).min(1).max(200),
          release: z.unknown(),
        })
        .strict()
        .parse(req.body);
      if (new Set(ids).size !== ids.length)
        throw new AppError(400, "Select each kiosk only once.");
      const info = validate(release);
      await prisma.$transaction(async (db) => {
        const { hash, baseHash, from, version, notes } = info;
        const artifact = await db.rcRelease.upsert({
          where: { version },
          update: {},
          create: {
            version,
            fromVersion: from,
            baseHash,
            hash,
            notes,
            artifact: JSON.stringify(release),
          },
          select: meta,
        });
        if (
          artifact.hash !== hash ||
          artifact.baseHash !== baseHash ||
          artifact.notes !== notes
        )
          throw new AppError(
            409,
            "This RC version already has a different signed release.",
          );
        const scope = {
          id: { in: ids },
          ...eligible,
          agentVersion: from,
          rcHash: baseHash,
        };
        const count = await db.kiosk.count({ where: scope });
        if (count !== ids.length)
          throw new AppError(
            409,
            "Select only enabled kiosks running the exact previous RC. Refresh the list.",
          );
        if (
          await db.updateCheck.count({
            where: {
              kioskId: { in: ids },
              rcVersion: { not: null },
              status: { in: active },
            },
          })
        )
          throw new AppError(
            409,
            "A selected kiosk already has an active rollout. Check release history.",
          );
        await db.updateCheck.createMany({
          data: ids.map((kioskId) => ({
            kioskId,
            version,
            rcVersion: version,
            status: "Offered",
          })),
        });
      });
      await logActivity(req.user, "kiosk.rc-publish", {
        version: info.version,
        ids,
      });
      res.sendStatus(204);
    }),
  );

  router.post(
    "/rc/control",
    ...admin,
    asyncHandler(async (req, res) => {
      const input = z
        .object({ id, action: z.enum(["pause", "resume", "cancel"]) })
        .strict()
        .parse(req.body);
      const targets = {
        pause: "Paused",
        resume: "Offered",
        cancel: "Cancelled",
      };
      const previous = {
        pause: ["Offered", "Ready"],
        resume: ["Paused"],
        cancel: ["Offered", "Ready", "Paused"],
      };
      const changed = await prisma.updateCheck.updateMany({
        where: {
          id: input.id,
          rcVersion: { not: null },
          status: { in: previous[input.action] },
        },
        data: { status: targets[input.action] },
      });
      if (!changed.count)
        throw new AppError(
          409,
          "Status changed. Refresh before managing this rollout.",
        );
      await logActivity(req.user, "kiosk.rc-" + input.action, {
        check: input.id,
      });
      res.sendStatus(204);
    }),
  );

  router.post(
    "/rc/poll",
    asyncHandler(async (req, res) => {
      const kiosk = await device(req);
      const input = state
        .extend({
          report: z
            .object({
              id,
              status: z.enum([
                "Ready",
                "Failed",
                "Installed",
                "Rolled back",
                "Deferred",
              ]),
            })
            .optional(),
        })
        .strict()
        .parse(req.body);
      const { report, version, hash } = input;
      const offer = await prisma.$transaction(async (db) => {
        const changed = await db.kiosk.updateMany({
          where: {
            id: kiosk.id,
            keyHash: kiosk.keyHash,
            agentVersion: version,
            ...eligible,
          },
          data: { rcHash: hash },
        });
        if (!changed.count)
          throw new AppError(409, "Wait for a matching kiosk heartbeat.");
        if (report) {
          const status = report.status;
          const next = status === "Installed";
          const previous =
            next || status === "Rolled back" || status === "Deferred"
              ? ["Applying"]
              : ["Offered", "Ready"];
          await db.updateCheck.updateMany({
            where: {
              id: report.id,
              kioskId: kiosk.id,
              status: { in: previous },
              rcRelease: next
                ? { version, hash }
                : { fromVersion: version, baseHash: hash },
            },
            data: { status: status === "Deferred" ? "Ready" : status },
          });
        }
        const job = await db.updateCheck.findFirst({
          where: {
            kioskId: kiosk.id,
            status: { in: ["Offered", "Ready"] },
            rcRelease: { fromVersion: version, baseHash: hash },
          },
          select: { id: true, version: true },
        });
        if (!job || (report?.id === job.id && report.status === "Ready"))
          return job;
        const rc = await db.rcRelease.findUniqueOrThrow({
          where: { version: job.version },
        });
        return { ...job, release: JSON.parse(rc.artifact) };
      });
      res.set("Cache-Control", "no-store").json({ offer });
    }),
  );

  // Authorize again after staging so that a pause also stops downloaded updates.
  router.post(
    "/rc/claim",
    asyncHandler(async (req, res) => {
      const kiosk = await device(req);
      const input = state.extend({ id }).strict().parse(req.body);
      const granted = await prisma.$transaction(async (db) => {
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
        if (busy) return false;
        const result = await db.updateCheck.updateMany({
          where: {
            id: input.id,
            kioskId: kiosk.id,
            status: "Ready",
            kiosk: {
              ...eligible,
              keyHash: kiosk.keyHash,
              issue: null,
              agentVersion: input.version,
              lastSeen: { gte: new Date(Date.now() - 30000) },
              rcHash: input.hash,
            },
            rcRelease: { fromVersion: input.version, baseHash: input.hash },
          },
          data: { status: "Applying" },
        });
        return result.count === 1;
      });
      res.set("Cache-Control", "no-store").json({ granted });
    }),
  );
}
