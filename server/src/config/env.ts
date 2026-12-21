import dotenv from "dotenv";
import path from "path";
import { z } from "zod";

// Load .env from the monorepo root regardless of cwd
dotenv.config({ path: path.resolve(import.meta.dirname, "../../../.env") });
dotenv.config(); // fallback: also load from cwd if present

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  CLIENT_URL: z.string().url().default("http://localhost:5173"),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().url().optional(),
  JWT_SECRET: z.string().min(24, "JWT_SECRET must be at least 24 characters"),
  JWT_EXPIRES_IN: z.string().default("8h"),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(15 * 60 * 1000),
  RATE_LIMIT_MAX: z.coerce.number().default(120),
  PAYMENTS_ENABLED: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  RAZORPAY_FLOW: z.enum(["direct_qr", "checkout_qr"]).default("direct_qr"),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  PRINTER_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  PRINTER_INTERFACE: z.string().default("usb"),
  PRINTER_VENDOR_ID: z.string().optional(),
  PRINTER_PRODUCT_ID: z.string().optional(),
  PRINTER_HOST: z.string().optional(),
  PRINTER_PORT: z.coerce.number().default(9100),
  RESTAURANT_NAME: z.string().default("Golden Burger Works"),
  RESTAURANT_GST_NUMBER: z.string().default(""),
  KIOSK_IDLE_TIMEOUT_SECONDS: z.coerce.number().default(60),
  CASH_PAYMENT_ENABLED: z
    .string()
    .optional()
    .transform((value) => value !== "false")
});

export const env = envSchema.parse(process.env);

export const isProduction = env.NODE_ENV === "production";

if (isProduction) {
  const origins = [env.CLIENT_URL, ...env.CORS_ORIGIN.split(",").map(o=>o.trim())];
  if (origins.some(o=>!o.startsWith("https://") || new URL(o).origin!==o) || !origins.slice(1).includes(env.CLIENT_URL))
    throw new Error("Configure matching HTTPS CLIENT_URL and CORS_ORIGIN origins without trailing slashes");
  if (env.JWT_SECRET.length < 32)
    throw new Error("Production requires a JWT secret of at least 32 characters");
  if (env.PAYMENTS_ENABLED && (!env.RAZORPAY_KEY_ID?.trim() || !env.RAZORPAY_KEY_SECRET?.trim() || !env.RAZORPAY_WEBHOOK_SECRET?.trim()))
    throw new Error("Production payments require all three Razorpay credentials");
}
