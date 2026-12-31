-- Additive only. No renames, no deletes, no data modifications.
-- Protected with RLS (default-deny for anon/authenticated PostgREST roles).

ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "coinsUsed" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "coinDiscountPaise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "coinOrderAmountPaise" INTEGER;

ALTER TABLE "order_return_items"
  ADD COLUMN IF NOT EXISTS "quantity" INTEGER;

CREATE TABLE IF NOT EXISTS "kick_coin_wallets" (
  "userId" TEXT PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "usableCoinsCache" INTEGER NOT NULL DEFAULT 0,
  "pendingCoinsCache" INTEGER NOT NULL DEFAULT 0,
  "lockedCoinsCache" INTEGER NOT NULL DEFAULT 0,
  "reservedCoinsCache" INTEGER NOT NULL DEFAULT 0,
  "antiCheatMaxCoins" INTEGER,
  "antiCheatExpiresAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "kick_coin_scratch_cards" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "orderId" TEXT NOT NULL UNIQUE REFERENCES "orders"("id") ON DELETE CASCADE,
  "orderAmountPaise" INTEGER NOT NULL,
  "tierMinCoins" INTEGER NOT NULL,
  "tierMaxCoins" INTEGER NOT NULL,
  "coinsAmount" INTEGER NOT NULL,
  "currentMaxCoins" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'UNSCRATCHED',
  "cappedBySixMonthLimit" BOOLEAN NOT NULL DEFAULT false,
  "cappedByAntiCheat" BOOLEAN NOT NULL DEFAULT false,
  "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "scratchedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "revokedReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "kc_card_coins_mult10" CHECK ("coinsAmount" >= 0 AND "coinsAmount" % 10 = 0),
  CONSTRAINT "kc_card_max_mult10" CHECK ("tierMaxCoins" > 0 AND "tierMaxCoins" % 10 = 0)
);

CREATE INDEX IF NOT EXISTS "kc_cards_user_status_idx"
  ON "kick_coin_scratch_cards"("userId", "status", "expiresAt");
CREATE INDEX IF NOT EXISTS "kc_cards_user_scratched_idx"
  ON "kick_coin_scratch_cards"("userId", "scratchedAt");

CREATE TABLE IF NOT EXISTS "kick_coin_lots" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "orderId" TEXT REFERENCES "orders"("id") ON DELETE SET NULL,
  "scratchCardId" TEXT UNIQUE REFERENCES "kick_coin_scratch_cards"("id") ON DELETE SET NULL,
  "source" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "originalCoins" INTEGER NOT NULL,
  "remainingCoins" INTEGER NOT NULL,
  "deliveredAt" TIMESTAMP(3),
  "usableAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "kc_lot_orig_mult10" CHECK ("originalCoins" >= 0 AND "originalCoins" % 10 = 0),
  CONSTRAINT "kc_lot_rem_bounds" CHECK ("remainingCoins" >= 0 AND "remainingCoins" <= "originalCoins" AND "remainingCoins" % 10 = 0)
);

CREATE INDEX IF NOT EXISTS "kc_lots_user_fifo_idx"
  ON "kick_coin_lots"("userId", "status", "expiresAt");
CREATE INDEX IF NOT EXISTS "kc_lots_order_idx"
  ON "kick_coin_lots"("orderId");
CREATE INDEX IF NOT EXISTS "kc_lots_unlock_idx"
  ON "kick_coin_lots"("status", "usableAt");

CREATE TABLE IF NOT EXISTS "kick_coin_reservations" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "orderId" TEXT NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
  "lotId" TEXT NOT NULL REFERENCES "kick_coin_lots"("id") ON DELETE CASCADE,
  "coins" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "previousLotExpiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "kc_res_coins_mult10" CHECK ("coins" > 0 AND "coins" % 10 = 0),
  CONSTRAINT "kc_res_order_lot_uniq" UNIQUE ("orderId", "lotId")
);

CREATE INDEX IF NOT EXISTS "kc_res_user_status_idx"
  ON "kick_coin_reservations"("userId", "status");

CREATE TABLE IF NOT EXISTS "kick_coin_ledger" (
  "id" TEXT PRIMARY KEY,
  "eventKey" TEXT NOT NULL UNIQUE,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "orderId" TEXT REFERENCES "orders"("id") ON DELETE SET NULL,
  "scratchCardId" TEXT REFERENCES "kick_coin_scratch_cards"("id") ON DELETE SET NULL,
  "lotId" TEXT REFERENCES "kick_coin_lots"("id") ON DELETE SET NULL,
  "type" TEXT NOT NULL,
  "coinsDelta" INTEGER NOT NULL,
  "balanceAfter" INTEGER,
  "note" TEXT,
  "actorType" TEXT NOT NULL DEFAULT 'SYSTEM',
  "actorId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "kc_ledger_mult10" CHECK ("coinsDelta" % 10 = 0)
);

CREATE INDEX IF NOT EXISTS "kc_ledger_user_created_idx"
  ON "kick_coin_ledger"("userId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "kc_ledger_type_created_idx"
  ON "kick_coin_ledger"("type", "createdAt" DESC);

-- Enable Row Level Security (zero public/anon policies = default deny via PostgREST)
ALTER TABLE "kick_coin_wallets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kick_coin_scratch_cards" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kick_coin_lots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kick_coin_reservations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kick_coin_ledger" ENABLE ROW LEVEL SECURITY;

