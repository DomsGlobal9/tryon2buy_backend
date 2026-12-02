-- Shop kiosk access (Dec 2026): a staff PIN per B2B client, server-checked.
-- Additive only: a new table, nothing existing is changed.
CREATE TABLE IF NOT EXISTS "tryon_kiosk_access" (
    "id" TEXT NOT NULL,
    "vendor_id" TEXT NOT NULL,
    "shop_code" TEXT NOT NULL,
    "shop_slug" TEXT,
    "pin_hash" TEXT NOT NULL,
    "token_version" INTEGER NOT NULL DEFAULT 1,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tryon_kiosk_access_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "tryon_kiosk_access_vendor_id_key" ON "tryon_kiosk_access"("vendor_id");
CREATE UNIQUE INDEX IF NOT EXISTS "tryon_kiosk_access_shop_code_key" ON "tryon_kiosk_access"("shop_code");

DO $$ BEGIN
  ALTER TABLE "tryon_kiosk_access" ADD CONSTRAINT "tryon_kiosk_access_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "tryon_vendors"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
