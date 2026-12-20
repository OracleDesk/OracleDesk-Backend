CREATE TABLE "trace_commits" (
  "id" TEXT NOT NULL,
  "traceId" TEXT,
  "commitId" BIGINT,
  "traceHash" CHAR(64),
  "commitment" CHAR(64) NOT NULL,
  "salt" BYTEA,
  "saltKid" TEXT,
  "revealDeadline" BIGINT,
  "status" TEXT NOT NULL,
  "revealTraceId" BIGINT,
  "missedAt" TIMESTAMP(3),
  "outboxId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "trace_commits_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "trace_commits_traceId_key" ON "trace_commits"("traceId");
CREATE UNIQUE INDEX "trace_commits_commitId_key" ON "trace_commits"("commitId");
CREATE INDEX "trace_commits_status_revealDeadline_idx" ON "trace_commits"("status", "revealDeadline");
ALTER TABLE "trace_commits" ADD CONSTRAINT "trace_commits_traceId_fkey"
  FOREIGN KEY ("traceId") REFERENCES "reasoning_traces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "trace_publications" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'publish';
ALTER TABLE "trace_publications" ADD COLUMN "decisionAbandoned" BOOLEAN NOT NULL DEFAULT false;
