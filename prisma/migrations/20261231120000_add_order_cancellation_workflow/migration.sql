-- Additive, nullable/defaulted columns only.
-- Safe for existing rows: no renames, no deletes, no data modifications.
ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "cancellationState" TEXT,
  ADD COLUMN IF NOT EXISTS "cancellationRequestedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "cancellationActor" TEXT,
  ADD COLUMN IF NOT EXISTS "cancellationRestock" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "courierCancelStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "courierCancelAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "courierCancelError" TEXT,
  ADD COLUMN IF NOT EXISTS "courierCancelNextRetryAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "stockRestoredAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "orders_cancellationState_idx"
  ON "orders"("cancellationState");

CREATE INDEX IF NOT EXISTS "orders_courierCancelStatus_courierCancelNextRetryAt_idx"
  ON "orders"("courierCancelStatus", "courierCancelNextRetryAt");
