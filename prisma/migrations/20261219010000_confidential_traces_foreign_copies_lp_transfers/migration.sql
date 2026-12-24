-- Confidential trace envelopes, foreign publication tracking, and LP role history.
SET lock_timeout = '5s';
CREATE TYPE "TraceContentMode" AS ENUM ('PLAINTEXT_LEGACY', 'ENCRYPTED', 'PLAINTEXT', 'SEALED_V1');
ALTER TYPE "TraceAuditStatus" ADD VALUE IF NOT EXISTS 'FOREIGN_COPY';

ALTER TABLE "reasoning_traces"
  ADD COLUMN "contentMode" "TraceContentMode" NOT NULL DEFAULT 'PLAINTEXT_LEGACY',
  ADD COLUMN "plaintextHash" VARCHAR(64);

CREATE TABLE "trace_keys" (
  "traceId" TEXT NOT NULL,
  "kid" TEXT NOT NULL,
  "wrappedKey" BYTEA NOT NULL,
  "plaintextHash" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "rotatedAt" TIMESTAMPTZ(3),
  CONSTRAINT "trace_keys_pkey" PRIMARY KEY ("traceId"),
  CONSTRAINT "trace_keys_traceId_fkey" FOREIGN KEY ("traceId") REFERENCES "reasoning_traces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "foreign_trace_copies" (
  "id" TEXT NOT NULL,
  "traceId" TEXT NOT NULL,
  "onChainTraceId" BIGINT NOT NULL,
  "onChainMarketId" BIGINT NOT NULL,
  "agent" TEXT NOT NULL,
  "traceHash" TEXT NOT NULL,
  "ledger" INTEGER NOT NULL,
  "txHash" TEXT NOT NULL,
  "wasLinked" BOOLEAN NOT NULL DEFAULT false,
  "ackAt" TIMESTAMPTZ(3),
  "ackBy" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "foreign_trace_copies_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "foreign_trace_copies_agent_idx" ON "foreign_trace_copies"("agent");
CREATE INDEX "foreign_trace_copies_traceId_idx" ON "foreign_trace_copies"("traceId");

ALTER TABLE "lp_positions"
  ADD COLUMN "holder" TEXT,
  ADD COLUMN "holderSinceLedger" INTEGER,
  ADD COLUMN "transferredOutAt" TIMESTAMPTZ(3),
  ADD COLUMN "transferAckAt" TIMESTAMPTZ(3),
  ADD COLUMN "transferAckBy" TEXT;

CREATE TABLE "lp_transfers" (
  "id" TEXT NOT NULL,
  "marketId" TEXT,
  "onChainMarketId" BIGINT NOT NULL,
  "fromAddress" TEXT NOT NULL,
  "toAddress" TEXT NOT NULL,
  "ledger" INTEGER NOT NULL,
  "txHash" TEXT NOT NULL,
  "feesCarriedRaw" DECIMAL(39,0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lp_transfers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lp_transfers_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "lp_positions"("marketId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "lp_transfers_onChainMarketId_ledger_idx" ON "lp_transfers"("onChainMarketId", "ledger");
