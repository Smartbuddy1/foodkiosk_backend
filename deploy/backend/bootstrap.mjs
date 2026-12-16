import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import {z} from "zod";
import {readFileSync} from "node:fs";
const db=new PrismaClient();
try {
  const email=z.string().email().parse(process.argv[2]);
  const password=z.string().min(14).max(72).parse(readFileSync(0,"utf8").trimEnd());
  const passwordHash=await bcrypt.hash(password,12);
  await db.$transaction(async tx=>{
    if(await tx.user.count({where:{role:"SUPER_ADMIN"}})) throw new Error("A super admin already exists");
    await tx.user.create({data:{email,passwordHash,name:"Super Admin",role:"SUPER_ADMIN"}});
  });
  console.log("Created the first super admin");
} finally { await db.$disconnect(); }
