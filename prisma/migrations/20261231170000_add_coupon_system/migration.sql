-- Additive Coupon System migration (no destructive changes)
-- Protects new tables with RLS (zero anon/authenticated policies = default deny via PostgREST)

CREATE TABLE IF NOT EXISTS "coupons" (
  "id" TEXT PRIMARY KEY,
  "code" TEXT NOT NULL UNIQUE,
  "title" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "value" NUMERIC(12, 2) NOT NULL,
  "maxDiscountPaise" INTEGER,
  "minOrderPaise" INTEGER NOT NULL DEFAULT 0,
  "audience" TEXT NOT NULL DEFAULT 'EVERYONE',
  "autoApply" BOOLEAN NOT NULL DEFAULT false,
  "perCustomerLimit" INTEGER,
  "totalUsageLimit" INTEGER,
  "usedCount" INTEGER NOT NULL DEFAULT 0,
  "startsAt" TIMESTAMPTZ,
  "endsAt" TIMESTAMPTZ,
  "showInList" BOOLEAN NOT NULL DEFAULT true,
  "isActive" BOOLEAN NOT NULL DEFAULT false,
  "isArchived" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "coupons_code_upper_chk" CHECK ("code" = UPPER("code") AND LENGTH(TRIM("code")) >= 3),
  CONSTRAINT "coupons_type_chk" CHECK ("type" IN ('PERCENT', 'FIXED')),
  CONSTRAINT "coupons_value_pos_chk" CHECK ("value" > 0),
  CONSTRAINT "coupons_percent_range_chk" CHECK ("type" <> 'PERCENT' OR ("value" >= 1 AND "value" <= 100)),
  CONSTRAINT "coupons_max_disc_chk" CHECK ("maxDiscountPaise" IS NULL OR "maxDiscountPaise" > 0),
  CONSTRAINT "coupons_min_order_chk" CHECK ("minOrderPaise" >= 0),
  CONSTRAINT "coupons_audience_chk" CHECK ("audience" IN ('EVERYONE', 'FIRST_ORDER')),
  CONSTRAINT "coupons_per_cust_chk" CHECK ("perCustomerLimit" IS NULL OR "perCustomerLimit" >= 1),
  CONSTRAINT "coupons_total_limit_chk" CHECK ("totalUsageLimit" IS NULL OR "totalUsageLimit" >= 1),
  CONSTRAINT "coupons_used_count_chk" CHECK ("usedCount" >= 0),
  CONSTRAINT "coupons_dates_chk" CHECK ("startsAt" IS NULL OR "endsAt" IS NULL OR "endsAt" > "startsAt")
);

CREATE INDEX IF NOT EXISTS "coupons_active_list_idx"
  ON "coupons"("isArchived", "isActive", "showInList", "autoApply");
CREATE INDEX IF NOT EXISTS "coupons_window_idx"
  ON "coupons"("startsAt", "endsAt");

CREATE TABLE IF NOT EXISTS "coupon_redemptions" (
  "id" TEXT PRIMARY KEY,
  "couponId" TEXT NOT NULL REFERENCES "coupons"("id") ON DELETE RESTRICT,
  "orderId" TEXT NOT NULL UNIQUE REFERENCES "orders"("id") ON DELETE CASCADE,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "phoneNormalized" TEXT,
  "couponCode" TEXT NOT NULL,
  "discountPaise" INTEGER NOT NULL,
  "orderAmountPaise" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "committedAt" TIMESTAMP(3),
  "releasedAt" TIMESTAMP(3),
  "releaseReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "coupon_redemptions_status_chk" CHECK ("status" IN ('RESERVED', 'COMMITTED', 'RELEASED')),
  CONSTRAINT "coupon_redemptions_disc_chk" CHECK ("discountPaise" >= 0),
  CONSTRAINT "coupon_redemptions_amt_chk" CHECK ("orderAmountPaise" >= 0)
);

CREATE INDEX IF NOT EXISTS "coupon_redemptions_coupon_user_idx"
  ON "coupon_redemptions"("couponId", "userId", "status");
CREATE INDEX IF NOT EXISTS "coupon_redemptions_coupon_phone_idx"
  ON "coupon_redemptions"("couponId", "phoneNormalized", "status");
CREATE INDEX IF NOT EXISTS "coupon_redemptions_status_idx"
  ON "coupon_redemptions"("status", "reservedAt");

-- Snapshot coupon metadata onto orders and allocate exact paise discount to items
ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "couponId" TEXT REFERENCES "coupons"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "couponCode" TEXT,
  ADD COLUMN IF NOT EXISTS "couponType" TEXT,
  ADD COLUMN IF NOT EXISTS "couponValue" NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS "couponMaxDiscountPaise" INTEGER,
  ADD COLUMN IF NOT EXISTS "couponDiscountPaise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "couponOrderAmountPaise" INTEGER;

CREATE INDEX IF NOT EXISTS "orders_coupon_id_idx" ON "orders"("couponId");

ALTER TABLE "order_items"
  ADD COLUMN IF NOT EXISTS "couponDiscountPaise" INTEGER NOT NULL DEFAULT 0;

-- Enable Row Level Security (zero public/anon policies = default deny via PostgREST)
ALTER TABLE "coupons" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "coupon_redemptions" ENABLE ROW LEVEL SECURITY;

-- Repeatable initial coupon: KICKAT10 (switched OFF; admin enables when ready)
INSERT INTO "coupons" (
  "id", "code", "title", "type", "value", "maxDiscountPaise",
  "minOrderPaise", "audience", "autoApply", "perCustomerLimit",
  "totalUsageLimit", "usedCount", "showInList", "isActive", "isArchived",
  "updatedAt"
) VALUES (
  '00000000-0000-4000-8000-000000000010',
  'KICKAT10',
  '10% off your first order',
  'PERCENT',
  10.00,
  5000,
  0,
  'FIRST_ORDER',
  true,
  1,
  NULL,
  0,
  true,
  false,
  false,
  CURRENT_TIMESTAMP
) ON CONFLICT ("code") DO NOTHING;
