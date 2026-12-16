-- AlterTable
ALTER TABLE "orders" ADD COLUMN "kiosk_id" TEXT;
ALTER TABLE "orders" ADD COLUMN "printed_at" DATETIME;

-- CreateTable
CREATE TABLE "kiosks" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "restaurant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "lastSeen" DATETIME,
    "issue" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "kiosks_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "kiosks_keyHash_key" ON "kiosks"("keyHash");

-- CreateIndex
CREATE UNIQUE INDEX "orders_razorpay_order_id_key" ON "orders"("razorpay_order_id");
