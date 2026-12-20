CREATE TABLE "resolution_votes" (
  "id" TEXT NOT NULL,
  "onChainMarketId" BIGINT NOT NULL,
  "signer" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "confidence" DOUBLE PRECISION NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  "evidence" JSONB,
  "evidenceCid" TEXT,
  "outboxId" TEXT,
  "decidedAtLedger" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "resolution_votes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "resolution_votes_onChainMarketId_signer_key" ON "resolution_votes"("onChainMarketId", "signer");

CREATE TABLE "resolution_approval_decisions" (
  "id" TEXT NOT NULL,
  "onChainMarketId" BIGINT NOT NULL,
  "action" TEXT NOT NULL,
  "reason" TEXT,
  "decision" JSONB NOT NULL,
  "inputsHash" TEXT NOT NULL,
  "ledger" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "resolution_approval_decisions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "resolution_approval_decisions_onChainMarketId_createdAt_idx" ON "resolution_approval_decisions"("onChainMarketId", "createdAt");
