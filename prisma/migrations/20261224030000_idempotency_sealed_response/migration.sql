-- Migration: 20261220140000_idempotency_sealed_response
-- Sealed (AES-256-GCM) response storage for idempotent replays (#477).

SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "idempotency_keys"
    ADD COLUMN "responseCiphertext" BYTEA,
    ADD COLUMN "responseNonce" BYTEA,
    ADD COLUMN "responseKeyId" TEXT,
    ADD COLUMN "responseFormat" TEXT;
