import {indiaTime,indiaDay,startOfIndiaDay,dayMs} from "../utils/indiaTime.js";
import { disconnectRestaurant } from "../config/socket.js";
import { Router } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { Role } from "@food/shared";
import { prisma } from "../config/prisma.js";
import { authorize } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const superAdminRouter = Router();

const restaurantSchema = z.object({
  name: z.string().min(2),
  logoUrl: z.string().url().optional().nullable(),
  isActive: z.boolean().default(true)
});

const adminUserSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(6)
});

// GET all restaurants
superAdminRouter.get(
  "/restaurants",
  authorize("super_admin"),
  asyncHandler(async (_req, res) => {
    const restaurants = await prisma.restaurant.findMany({
      include: {
        _count:{select:{kiosks:true,menuItems:true}},
        users: {
          where: { role: "ADMIN" },
          select: { id: true, name: true, email: true, createdAt: true }
        }
      },
      orderBy: { createdAt: "desc" }
    });
    const paid=await prisma.order.aggregate({where:{paymentStatus:"PAID"},_count:true,_sum:{total:true}});
    const since = new Date(startOfIndiaDay(indiaDay(new Date())).getTime()-6*dayMs);
    const recent = await prisma.order.findMany({where:{paymentStatus:"PAID",createdAt:{gte:since}},select:{createdAt:true,total:true}});
    const daily = new Map<string,number>();
    for(let i=0;i<7;i++) daily.set(indiaDay(new Date(since.getTime()+i*dayMs)),0);
    for(const order of recent){
      const day=indiaDay(order.createdAt);
      daily.set(day,(daily.get(day)||0)+Number(order.total));
    }
    res.json({ restaurants, trend:Array.from(daily,([date,revenue])=>({date,revenue})), paidCount:paid._count,revenue:Number(paid._sum.total || 0) });
  })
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
        name: restaurantInput.name,
        logoUrl: restaurantInput.logoUrl,
        isActive: restaurantInput.isActive,
        categories: {create: {name:"Menu"}},
        users: {
          create: {
            name: adminInput.name,
            email: adminInput.email,
            passwordHash,
            role: "ADMIN"
          }
        }
      },
      include: {
        users: { select: { id: true, name: true, email: true, createdAt: true } }
      }
    });

    res.status(201).json({ restaurant });
  })
);

// UPDATE restaurant status
superAdminRouter.put(
  "/restaurants/:id",
  authorize("super_admin"),
  asyncHandler(async (req, res) => {
    const restaurant = await prisma.restaurant.update({
      where: { id: req.params.id },
      data: z.object({isActive:z.boolean()}).parse(req.body)
    });
    if(!restaurant.isActive) disconnectRestaurant(restaurant.id);
    res.json({ restaurant });
  })
);
