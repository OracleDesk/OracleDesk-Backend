import type { ResolutionSpecJson } from '../lib/resolution-spec';
import { config } from '../config';
import { agentAddresses } from './stellar/clients';
import { AppError } from '../middlewares/error.middleware';

export type IndependenceVerdict = 'independent' | 'agent_majority' | 'agent_sole' | 'insufficient_independent' | 'not_applicable';
export interface IndependenceAssessment { verdict: IndependenceVerdict; threshold: number; controlledWeight: number; independentSigners: number; controlledSigners: string[]; }

export function assessResolverIndependence(spec: ResolutionSpecJson, controlled: ReadonlySet<string>, minIndependent = config.RESOLUTION_MIN_INDEPENDENT_SIGNERS): IndependenceAssessment {
  if (spec.kind !== 'signers') return { verdict: 'not_applicable', threshold: 0, controlledWeight: 0, independentSigners: 0, controlledSigners: [] };
  const unique = [...new Set(spec.signers)];
  const controlledSigners = unique.filter((s) => controlled.has(s));
  const controlledWeight = controlledSigners.length;
  const independentSigners = unique.length - controlledWeight;
  const verdict: IndependenceVerdict = controlledWeight >= spec.threshold
    ? (independentSigners === 0 ? 'agent_sole' : 'agent_majority')
    : independentSigners < Math.max(minIndependent, spec.threshold - controlledWeight)
      ? 'insufficient_independent' : 'independent';
  return { verdict, threshold: spec.threshold, controlledWeight, independentSigners, controlledSigners };
}

export function controlledKeys(): Set<string> {
  return new Set([...Object.values(agentAddresses()), ...config.RESOLUTION_CONTROLLED_KEYS]);
}

export function assertResolverPolicy(spec: ResolutionSpecJson): IndependenceAssessment {
  const assessment = assessResolverIndependence(spec, controlledKeys());
  if (config.CHAIN_EXECUTION_MODE === 'live' && assessment.verdict !== 'independent' && assessment.verdict !== 'not_applicable' && !config.RESOLUTION_ALLOW_AGENT_RESOLVER) {
    throw new AppError(409, 'RESOLVER_NOT_INDEPENDENT', 'Market resolver set is not independent', assessment as unknown as Record<string, unknown>);
  }
  return assessment;
}
