BEGIN;
-- AlterTable
ALTER TABLE "restaurants" ADD COLUMN     "kiosk_description" TEXT,
ADD COLUMN     "kiosk_heading" TEXT;

-- AlterTable
ALTER TABLE "kiosks" ADD COLUMN     "branch" TEXT,
ADD COLUMN     "number" SERIAL NOT NULL,
ADD COLUMN     "project_id" TEXT;

-- CreateTable
CREATE TABLE "projects" (
    "id" TEXT NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "update_checks" (
    "id" SERIAL NOT NULL,
    "kiosk_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'Queued',

    CONSTRAINT "update_checks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "projects_restaurant_id_name_key" ON "projects"("restaurant_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "projects_id_restaurant_id_key" ON "projects"("id", "restaurant_id");

-- CreateIndex
CREATE INDEX "update_checks_kiosk_id_status_idx" ON "update_checks"("kiosk_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "kiosks_number_key" ON "kiosks"("number");

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kiosks" ADD CONSTRAINT "kiosks_project_id_restaurant_id_fkey" FOREIGN KEY ("project_id", "restaurant_id") REFERENCES "projects"("id", "restaurant_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "update_checks" ADD CONSTRAINT "update_checks_kiosk_id_fkey" FOREIGN KEY ("kiosk_id") REFERENCES "kiosks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Preserve existing device identities, keys and order references.
INSERT INTO projects (id, restaurant_id, name)
SELECT gen_random_uuid()::text, restaurant_id, 'Default Project'
FROM kiosks GROUP BY restaurant_id;

UPDATE kiosks k SET project_id = p.id
FROM projects p WHERE p.restaurant_id = k.restaurant_id;
COMMIT;
