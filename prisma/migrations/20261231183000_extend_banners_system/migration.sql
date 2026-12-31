-- Additive extension of existing banners table (no destructive changes, 0 existing rows)

ALTER TABLE "banners"
  ALTER COLUMN "imageUrl" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "internalName" TEXT,
  ADD COLUMN IF NOT EXISTS "bannerKind" TEXT NOT NULL DEFAULT 'IMAGE',
  ADD COLUMN IF NOT EXISTS "couponId" TEXT REFERENCES "coupons"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "theme" TEXT NOT NULL DEFAULT 'ORANGE',
  ADD COLUMN IF NOT EXISTS "heading" TEXT,
  ADD COLUMN IF NOT EXISTS "subtext" TEXT,
  ADD COLUMN IF NOT EXISTS "buttonText" TEXT,
  ADD COLUMN IF NOT EXISTS "mobileImageUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "imageAlt" TEXT,
  ADD COLUMN IF NOT EXISTS "textAlign" TEXT NOT NULL DEFAULT 'LEFT',
  ADD COLUMN IF NOT EXISTS "textTone" TEXT NOT NULL DEFAULT 'LIGHT',
  ADD COLUMN IF NOT EXISTS "imageOnly" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "startsAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "endsAt" TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'banners_kind_chk') THEN
    ALTER TABLE "banners" ADD CONSTRAINT "banners_kind_chk" CHECK ("bannerKind" IN ('COUPON', 'IMAGE'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'banners_theme_chk') THEN
    ALTER TABLE "banners" ADD CONSTRAINT "banners_theme_chk" CHECK ("theme" IN ('ORANGE', 'CREAM', 'NAVY'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'banners_text_align_chk') THEN
    ALTER TABLE "banners" ADD CONSTRAINT "banners_text_align_chk" CHECK ("textAlign" IN ('LEFT', 'CENTER', 'RIGHT'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'banners_text_tone_chk') THEN
    ALTER TABLE "banners" ADD CONSTRAINT "banners_text_tone_chk" CHECK ("textTone" IN ('LIGHT', 'DARK'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'banners_dates_chk') THEN
    ALTER TABLE "banners" ADD CONSTRAINT "banners_dates_chk" CHECK ("startsAt" IS NULL OR "endsAt" IS NULL OR "endsAt" > "startsAt");
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "banners_active_order_idx"
  ON "banners"("isActive", "order", "startsAt", "endsAt");
CREATE INDEX IF NOT EXISTS "banners_coupon_id_idx"
  ON "banners"("couponId");

-- Protect banners table like coupons / kick_coin_* (default deny via PostgREST)
ALTER TABLE "banners" ENABLE ROW LEVEL SECURITY;
