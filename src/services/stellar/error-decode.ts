import { rpc, StrKey, xdr } from '@stellar/stellar-sdk';
import { Errors as MarketCoreErrors } from '../../generated/market-core';
import { Errors as TreasuryErrors } from '../../generated/treasury';
import { Errors as ResolverErrors } from '../../generated/resolver';
import { Errors as ReasoningRegistryErrors } from '../../generated/reasoning-registry';
import { CONTRACTS } from '../../config/contracts';

export type ContractKey = 'marketCore' | 'treasury' | 'resolver' | 'reasoningRegistry';

export const ERROR_TABLES: Record<ContractKey, Record<number, { message: string }>> = {
  marketCore: MarketCoreErrors,
  treasury: TreasuryErrors,
  resolver: ResolverErrors,
  reasoningRegistry: ReasoningRegistryErrors,
};

export type DecodeSource = 'diagnostic' | 'simulation' | 'sdk' | 'text';

export interface DecodedContractError {
  kind: 'contract';
  contract: ContractKey | null;
  contractId: string | null;
  code: number;
  name: string | null;
  /** True when the raising contract was identified (diagnostic event id); false when the caller's table was assumed. */
  attributed: boolean;
  source: DecodeSource;
  /** Outermost contract error of the same transaction, when it differs from the innermost one. */
  raisedBy?: { contract: ContractKey | null; contractId: string | null; code: number; name: string | null };
}

export type DecodedChainError =
  | DecodedContractError
  | { kind: 'host'; type: string; code: string; source: DecodeSource }
  | { kind: 'archived'; source: DecodeSource };

export interface DecodeInput {
  err?: unknown;
  hostErrorText?: string;
  /** `GetTransactionResponse` of a landed transaction. */
  txResponse?: unknown;
  /** Simulation response, checked for a restore preamble. */
  simulation?: unknown;
}

const CONTRACT_TEXT = /Error\(Contract, #(\d+)\)/;
const HOST_TEXT = /Error\((Storage|WasmVm|Auth|Budget|Value|Object|Crypto|Events|Context), ([A-Za-z]+)\)/;
const SDK_RESTORE_NAMES = /^(ExpiredState|Restor\w*Failure|RestoreFailure)(Error)?$/;

function contractKeyFor(contractId: string | null): ContractKey | null {
  if (!contractId) return null;
  for (const key of Object.keys(ERROR_TABLES) as ContractKey[]) {
    if (CONTRACTS[key] === contractId) return key;
  }
  return null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/** Contract/host errors carried by the diagnostic events of a landed transaction, in emission order. */
function diagnosticErrors(resp: unknown): DecodedChainError[] {
  const events = isObject(resp) && Array.isArray(resp.diagnosticEventsXdr) ? resp.diagnosticEventsXdr : [];
  const found: DecodedChainError[] = [];
  for (const raw of events) {
    try {
      const ev: xdr.DiagnosticEvent = typeof raw === 'string' ? xdr.DiagnosticEvent.fromXDR(raw, 'base64') : raw;
      const ce = ev.event();
      const topics = ce.body().v0().topics();
      if (topics.length < 2 || topics[0].switch().name !== 'scvSymbol' || topics[0].sym().toString() !== 'error') continue;
      if (topics[1].switch().name !== 'scvError') continue;
      const scErr = topics[1].error();
      const rawId = ce.contractId();
      const contractId = rawId ? StrKey.encodeContract(rawId as unknown as Buffer) : null;
      const typeName = scErr.switch().name;
      if (/Contract$/.test(typeName)) {
        const code = scErr.contractCode();
        const contract = contractKeyFor(contractId);
        found.push({
          kind: 'contract',
          contract,
          contractId,
          code,
          name: contract ? (ERROR_TABLES[contract][code]?.message ?? null) : null,
          attributed: contractId !== null,
          source: 'diagnostic',
        });
      } else {
        found.push({
          kind: 'host',
          type: lowerFirst(typeName.replace(/^sce(rrorType)?/, '')) || 'unknown',
          code: scErr.code().name.replace(/^scec/, ''),
          source: 'diagnostic',
        });
      }
    } catch {
      // Malformed event: skip it, never guess.
    }
  }
  return found;
}

/**
 * Structured decode of a chain failure. Priority: diagnostic events of a landed
 * transaction, simulation restore, SDK error shape, anchored host-error text.
 * Never returns a contract name that was not decoded.
 */
export function decodeChainError(input: DecodeInput, ctx: { contract: ContractKey }): DecodedChainError | null {
  const { err, hostErrorText } = input;
  const resp = input.txResponse ?? (isObject(err) && 'diagnosticEventsXdr' in err ? err : undefined);

  if (resp) {
    const errors = diagnosticErrors(resp);
    const inner = errors.find((e) => e.kind === 'contract') ?? errors[0];
    if (inner) {
      const outer = [...errors].reverse().find((e) => e.kind === 'contract');
      if (inner.kind === 'contract' && outer?.kind === 'contract' && outer !== inner) {
        inner.raisedBy = { contract: outer.contract, contractId: outer.contractId, code: outer.code, name: outer.name };
      }
      return inner;
    }
    return null;
  }

  const sim = input.simulation;
  if (isObject(sim) && rpc.Api.isSimulationRestore(sim as unknown as rpc.Api.SimulateTransactionResponse)) {
    return { kind: 'archived', source: 'simulation' };
  }
  if (isObject(err)) {
    const n = String((err as { name?: unknown }).name ?? '');
    const c = String((err as { constructor?: { name?: unknown } }).constructor?.name ?? '');
    if (SDK_RESTORE_NAMES.test(n) || SDK_RESTORE_NAMES.test(c)) return { kind: 'archived', source: 'sdk' };
  }

  const text = [hostErrorText ?? '', err instanceof Error ? err.message : String(err ?? '')].join(' ');
  const contractMatch = text.match(CONTRACT_TEXT);
  if (contractMatch) {
    const code = Number(contractMatch[1]);
    return {
      kind: 'contract',
      contract: ctx.contract,
      contractId: null,
      code,
      name: ERROR_TABLES[ctx.contract]?.[code]?.message ?? null,
      attributed: false,
      source: hostErrorText && text.startsWith(hostErrorText) ? 'simulation' : 'text',
    };
  }
  const hostMatch = text.match(HOST_TEXT);
  if (hostMatch) {
    return { kind: 'host', type: lowerFirst(hostMatch[1]), code: hostMatch[2], source: 'text' };
  }
  return null;
}

export function isContractError(d: DecodedChainError | null | undefined, contract: ContractKey, name: string): boolean {
  return d?.kind === 'contract' && d.contract === contract && d.name === name;
}

export function isArchived(d: DecodedChainError | null | undefined): boolean {
  return d?.kind === 'archived';
}

export function isMissingValue(d: DecodedChainError | null | undefined): boolean {
  return d?.kind === 'host' && d.type === 'storage' && d.code === 'MissingValue';
}
