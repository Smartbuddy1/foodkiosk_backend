CREATE TABLE "menu_photos" (
    "id" TEXT NOT NULL,
    "item_id" INTEGER NOT NULL,
    "jpeg" BYTEA NOT NULL,
    CONSTRAINT "menu_photos_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "menu_photos_item_id_fkey" FOREIGN KEY ("item_id")
        REFERENCES "menu_items"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "menu_photos_item_id_key" ON "menu_photos"("item_id");
