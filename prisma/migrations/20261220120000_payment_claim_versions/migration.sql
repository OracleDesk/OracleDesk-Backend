ALTER TABLE "payment_claims"
  ADD COLUMN "claimVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "legacyResolved" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "payment_claims_txHash_opIndex_claimVersion_idx"
  ON "payment_claims"("txHash", "opIndex", "claimVersion");
