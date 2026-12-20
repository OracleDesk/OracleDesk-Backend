SET lock_timeout = '5s';

ALTER TYPE "CopyTradeStatus" ADD VALUE IF NOT EXISTS 'UNVERIFIED';

ALTER TABLE "copy_trades"
  ADD COLUMN "notifiedAt" TIMESTAMPTZ,
  ADD COLUMN "sweepLeaseUntil" TIMESTAMPTZ;

CREATE INDEX "copy_trades_sweep_lease_idx"
  ON "copy_trades" ("status", "sweepLeaseUntil", "updatedAt");

ALTER TABLE "payment_intents"
  ADD COLUMN "muxedId" TEXT,
  ADD COLUMN "muxedRecipient" TEXT;
CREATE UNIQUE INDEX "payment_intents_muxedId_key" ON "payment_intents"("muxedId");
