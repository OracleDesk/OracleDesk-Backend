-- Seed lifecycle on markets (#452): simulated and released seeds stop counting toward the unresolved-seed cap
SET lock_timeout = '5s';

DO $$ BEGIN
  CREATE TYPE "SeedState" AS ENUM ('RESERVED', 'COMMITTED', 'RELEASED', 'SIMULATED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "markets" ADD COLUMN IF NOT EXISTS "seedState" "SeedState";
ALTER TABLE "markets" ADD COLUMN IF NOT EXISTS "seedReleasedAt" TIMESTAMPTZ(3);

-- Backfill: landed seeds are committed; seeds with no on-chain market stay reserved (in flight) until released
UPDATE "markets" SET "seedState" = 'COMMITTED'
  WHERE "seedState" IS NULL AND "seedAmountRaw" IS NOT NULL AND "onChainMarketId" IS NOT NULL;
UPDATE "markets" SET "seedState" = 'RESERVED'
  WHERE "seedState" IS NULL AND "seedAmountRaw" IS NOT NULL AND "onChainMarketId" IS NULL;

CREATE INDEX IF NOT EXISTS "markets_status_seedState_idx" ON "markets"("status", "seedState");
