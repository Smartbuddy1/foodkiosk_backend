import { z } from "zod";

const money = z.coerce.number().finite().min(0).max(9999999.99).multipleOf(0.01);
const photo = z.string().max(700000).refine(value => {
  if (value.startsWith("data:image/jpeg;base64,")) {
    const bytes = Buffer.from(value.slice(23), "base64");
    return bytes.length > 32 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
      bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
  }
  try {
    const url = new URL(value);
    return value.length <= 2048 && url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}, "Choose a JPEG photo or an HTTPS image URL");

export const menuItemWriteSchema = z.object({
  categoryId: z.coerce.number().int().positive(),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(600).default(""),
  price: money.positive(),
  imageUrl: photo,
  isVeg: z.boolean(),
  isVegan: z.boolean().default(false),
  isAvailable: z.boolean().default(true),
  allergens: z.array(z.string().max(40)).default([]),
  variants: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(60),
        priceDelta: money
      })
    )
    .default([]),
  addons: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(60),
        price: money,
        isDefault: z.boolean().default(false)
      })
    )
    .default([])
});

export const categoryWriteSchema = z.object({
  name: z.string().trim().min(2).max(80),
  displayOrder: z.coerce.number().int().min(0).max(99999).default(0),
  isActive: z.boolean().default(true)
});
