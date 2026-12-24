SET lock_timeout = '5s';

ALTER TABLE "copy_trades"
    ADD COLUMN IF NOT EXISTS "outerTxHash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "copy_trades_outerTxHash_key"
    ON "copy_trades"("outerTxHash");
