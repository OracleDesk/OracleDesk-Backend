ALTER TABLE "trace_publications"
  ADD COLUMN "marketWaitSince" TIMESTAMPTZ(3),
  ADD COLUMN "failedAt" TIMESTAMPTZ(3),
  ADD COLUMN "requeueCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "resolvedBy" TEXT,
  ADD COLUMN "resolution" TEXT;

UPDATE "trace_publications"
SET "failedAt" = "updatedAt"
WHERE "status" = 'FAILED' AND "failedAt" IS NULL;

UPDATE "trace_publications"
SET "marketWaitSince" = "createdAt"
WHERE "status" = 'AWAITING_MARKET' AND "marketWaitSince" IS NULL;

CREATE INDEX "trace_publications_status_failedAt_idx"
  ON "trace_publications"("status", "failedAt");
