ALTER TABLE "markets" ADD COLUMN "resolverPolicy" JSONB;
ALTER TABLE "reasoning_traces" ADD COLUMN "schemaFamily" TEXT, ADD COLUMN "schemaVersion" INTEGER;
ALTER TABLE "trace_audits" ADD COLUMN "schemaFamily" TEXT, ADD COLUMN "schemaVersion" INTEGER;
ALTER TYPE "TraceAuditStatus" ADD VALUE IF NOT EXISTS 'FOREIGN_RUNTIME';
ALTER TYPE "TraceAuditStatus" ADD VALUE IF NOT EXISTS 'SCHEMA_INVALID';
