import { z } from 'zod';
import { AgentdTraceV2, ExitTraceDocV1, TraceDocV1, TraceDocV2 } from './trace';

export interface TraceClassification {
  family: 'backend' | 'agentd' | 'legacy' | 'unknown';
  version: number;
  valid: boolean;
  issues: string[];
}

function checked(family: TraceClassification['family'], version: number, schema: z.ZodType, doc: unknown): TraceClassification {
  const result = schema.safeParse(doc);
  return { family, version, valid: result.success, issues: result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
}

export function classifyTraceDoc(bytes: Uint8Array): TraceClassification {
  let doc: unknown;
  try { doc = JSON.parse(Buffer.from(bytes).toString('utf8')); }
  catch { return { family: 'unknown', version: 0, valid: false, issues: ['not JSON'] }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { family: 'unknown', version: 0, valid: false, issues: ['document must be an object'] };
  const o = doc as Record<string, unknown>;
  if (o.kind === 'oracledesk.trace' || o.kind === 'oracledesk.trace.exit') {
    if (o.schemaVersion === 2) return checked('backend', 2, TraceDocV2, doc);
    if (o.kind === 'oracledesk.trace.exit') return checked('backend', Number(o.schemaVersion ?? 0), ExitTraceDocV1, doc);
    return checked('backend', Number(o.schemaVersion ?? 0), TraceDocV1, doc);
  }
  if (o.kind === 'oracledesk.agentd.trace' || ('agent' in o && 'reasoning' in o && 'timestamp' in o)) {
    return checked('agentd', Number(o.schemaVersion ?? 1), AgentdTraceV2, { ...o, schemaVersion: o.schemaVersion ?? 2 });
  }
  if ('schemaVersion' in o || 'reasoning' in o) return { family: 'legacy', version: Number(o.schemaVersion ?? 0), valid: true, issues: [] };
  return { family: 'unknown', version: Number(o.schemaVersion ?? 0), valid: false, issues: ['unrecognized trace shape'] };
}
