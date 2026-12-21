-- Existing agents keep their pairing, product catalog and 60-second session.
BEGIN;
ALTER TABLE "restaurants"
  ADD COLUMN "idle_media_mode" TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN "idle_image_urls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "idle_video_url" TEXT,
  ADD COLUMN "idle_timeout_seconds" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "session_seconds" INTEGER NOT NULL DEFAULT 60;
ALTER TABLE "kiosks"
  ADD COLUMN "kiosk_code" TEXT,
  ADD COLUMN "setup_hash" TEXT,
  ADD COLUMN "setup_expires" TIMESTAMP(3),
  ADD COLUMN "all_products" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN "product_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
UPDATE "kiosks" SET "kiosk_code" = 'KIOSK-' || CASE WHEN "number" < 10 THEN '0' ELSE '' END || "number"::text;
CREATE UNIQUE INDEX "kiosks_kiosk_code_key" ON "kiosks"("kiosk_code");
CREATE TABLE "display_images" (
  "id" TEXT PRIMARY KEY,
  "webp" BYTEA NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
COMMIT;
