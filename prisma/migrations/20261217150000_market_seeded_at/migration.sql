-- Ledger close time of the creation tx that moved the seed (#454); the daily seed share is windowed by it, not by createdAt
SET lock_timeout = '5s';

ALTER TABLE "markets" ADD COLUMN IF NOT EXISTS "seededAt" TIMESTAMPTZ(3);

-- Backfill is approximate: createdAt stands in for the landing time of markets already on chain
UPDATE "markets" SET "seededAt" = "createdAt"
  WHERE "seededAt" IS NULL AND "onChainMarketId" IS NOT NULL AND "seedAmountRaw" IS NOT NULL;
