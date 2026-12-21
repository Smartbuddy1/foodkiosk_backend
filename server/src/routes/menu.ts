import { Router } from "express";
import type { MenuItemDto } from "@food/shared";
import { prisma } from "../config/prisma.js";
import { AppError } from "../middleware/error.js";
import { asyncHandler } from "../utils/asyncHandler.js";

import { displaySelect } from "./profiles.js";

export const menuRouter = Router();
menuRouter.get("/display/:id", asyncHandler(async(req,res)=>{
  const image = await prisma.displayImage.findUnique({where:{id:req.params.id},select:{webp:true}});
  if(!image) throw new AppError(404,"Image unavailable");
  res.set("Cache-Control","public, max-age=31536000, immutable").type("image/webp").send(Buffer.from(image.webp));
}));
menuRouter.use(asyncHandler(async(req,_res,next)=>{
  const id=req.query.restaurantId;
  const brand=typeof id==='string' && await prisma.restaurant.findFirst({where:{id,isActive:true},select:displaySelect});
  if(!brand) throw new AppError(404,"Active client required");
  const kioskId = req.query.kioskId;
  if (kioskId !== undefined) {
    const kiosk = typeof kioskId === "string" && await prisma.kiosk.findFirst({
      where:{id:kioskId, restaurantId:String(id), enabled:true, OR:[{projectId:null},{project:{isActive:true}}]},
      select:{name:true, branch:true, allProducts:true, productIds:true}
    });
    if (!kiosk) throw new AppError(404, "Active kiosk required");
    _res.locals.brand={...brand,kioskName:kiosk.name,branch:kiosk.branch};
    if (!kiosk.allProducts) _res.locals.ids=kiosk.productIds;
  } else _res.locals.brand=brand;
  if (!req.path.startsWith("/photos/")) _res.set("Cache-Control","no-store");
  next();
}));

function serializeMenuItem(item: Awaited<ReturnType<typeof prisma.menuItem.findMany>>[number]): MenuItemDto {
  const typed = item as typeof item & {
    category?: { id: number; restaurantId: string; name: string; displayOrder: number; isActive: boolean };
    variants?: Array<{ id: number; label: string; priceDelta: unknown }>;
    addons?: Array<{ id: number; label: string; price: unknown; isDefault: boolean }>;
  };
  return {
    id: typed.id,
    restaurantId: typed.restaurantId,
    categoryId: typed.categoryId,
    category: typed.category,
    name: typed.name,
    description: typed.description,
    price: Number(typed.price),
    imageUrl: typed.imageUrl,
    isVeg: typed.isVeg,
    isVegan: typed.isVegan,
    isAvailable: typed.isAvailable,
    allergens: typeof typed.allergens === "string"
      ? (typed.allergens ? typed.allergens.split(",") : [])
      : (Array.isArray(typed.allergens) ? typed.allergens : []),
    variants: (typed.variants ?? []).map((variant) => ({
      id: variant.id,
      label: variant.label,
      priceDelta: Number(variant.priceDelta)
    })),
    addons: (typed.addons ?? []).map((addon) => ({
      id: addon.id,
      label: addon.label,
      price: Number(addon.price),
      isDefault: addon.isDefault
    }))
  };
}

menuRouter.get(
  "/photos/:id",
  asyncHandler(async (req, res) => {
    const photo = await prisma.menuPhoto.findFirst({
      where: { id: req.params.id, item: { restaurantId: String(req.query.restaurantId) } },
      select: { jpeg: true }
    });
    if (!photo) throw new AppError(404, "Photo not found");
    res.set("Cache-Control", "public, max-age=86400, immutable");
    res.type("image/jpeg").send(Buffer.from(photo.jpeg));
  })
);

menuRouter.get(
  "/categories",
  asyncHandler(async (req, res) => {
    const restaurantId = String(req.query.restaurantId || "");
    const categories = await prisma.category.findMany({
      where: { restaurantId, isActive: true,
        ...(res.locals.ids ? {items:{some:{id:{in:res.locals.ids},restaurantId}}} : {}) },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }]
    });
    res.json({ categories, brand:res.locals.brand });
  })
);

menuRouter.get(
  "/items",
  asyncHandler(async (req, res) => {
    const restaurantId = String(req.query.restaurantId || "");
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : undefined;
    const search = req.query.search ? String(req.query.search) : undefined;
    const items = await prisma.menuItem.findMany({
      where: {
        restaurantId,
        categoryId,
        id: res.locals.ids ? {in: res.locals.ids} : undefined,
        category: { restaurantId, isActive: true },
        OR: search
          ? [
              { name: { contains: search } },
              { description: { contains: search } }
            ]
          : undefined
      },
      include: {
        category: true,
        variants: true,
        addons: true
      },
      orderBy: [{ category: { displayOrder: "asc" } }, { name: "asc" }]
    });
    res.json({ items: items.map(serializeMenuItem) });
  })
);

menuRouter.get(
  "/items/:id",
  asyncHandler(async (req, res) => {
    const restaurantId = req.query.restaurantId as string;
    const item = await prisma.menuItem.findFirst({
      where: { id: {equals:Number(req.params.id),in:res.locals.ids}, restaurantId, category: { restaurantId, isActive: true } },
      include: {
        category: true,
        variants: true,
        addons: true
      }
    });
    if (!item) throw new AppError(404, "Menu item not found");
    res.json({ item: serializeMenuItem(item) });
  })
);
