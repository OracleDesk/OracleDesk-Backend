-- On large production chain_events tables, create these indexes CONCURRENTLY
-- in the deployment preflight because Prisma wraps migrations in a transaction.
CREATE INDEX "chain_events_trace_published_hash_idx"
  ON "chain_events" ((params->>'trace_hash'))
  WHERE "contractName" = 'reasoningRegistry' AND "eventName" = 'TracePublished';

CREATE INDEX "chain_events_trace_published_market_idx"
  ON "chain_events" ((params->>'market_id'))
  WHERE "contractName" = 'reasoningRegistry' AND "eventName" = 'TracePublished';
