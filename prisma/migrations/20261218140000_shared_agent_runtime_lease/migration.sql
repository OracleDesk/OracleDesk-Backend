SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "agent_leases" (
    "name" TEXT NOT NULL,
    "epoch" BIGINT NOT NULL DEFAULT 0,
    "holder" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "inflight_hash" TEXT,
    CONSTRAINT "agent_leases_pkey" PRIMARY KEY ("name")
);
