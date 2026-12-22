ALTER TABLE "kiosks" ADD COLUMN "rc_hash" TEXT;
CREATE TABLE "rc_releases" (
  "version" TEXT PRIMARY KEY,
  "from_version" TEXT NOT NULL,
  "base_hash" TEXT NOT NULL,
  "hash" TEXT NOT NULL,
  "notes" TEXT NOT NULL,
  "artifact" TEXT NOT NULL
);
ALTER TABLE "update_checks" ADD COLUMN "rc_version" TEXT
  REFERENCES "rc_releases"("version") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "update_checks_rc_version_idx" ON "update_checks"("rc_version");
CREATE UNIQUE INDEX "one_active_rc_per_kiosk" ON "update_checks"("kiosk_id")
  WHERE "rc_version" IS NOT NULL AND "status" IN ('Offered','Ready','Applying','Paused');
