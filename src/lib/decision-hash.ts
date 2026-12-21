import { createHash } from 'node:crypto';

const DOMAIN = Buffer.from('oracledesk.decision.v1');
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(n); return b; };
const i128 = (n: bigint) => {
  if (n < 0n || n >= (1n << 127n)) throw new RangeError('decision amount is outside the supported non-negative i128 range');
  const b = Buffer.alloc(16);
  let value = n;
  for (let i = 15; i >= 0; i--) { b[i] = Number(value & 0xffn); value >>= 8n; }
  return b;
};

export interface DecisionHashInput { marketId: bigint; outcome: 'YES' | 'NO'; collateral: bigint; bound: bigint; limitPriceBps: number; deadline: bigint }
function hash(action: number, p: DecisionHashInput): Buffer {
  return createHash('sha256').update(Buffer.concat([
    DOMAIN, u64(p.marketId), u32(action), u32(p.outcome === 'YES' ? 0 : 1),
    i128(p.collateral), i128(p.bound), u32(p.limitPriceBps), u64(p.deadline),
  ])).digest();
}
export const decisionHashBuy = (p: DecisionHashInput): Buffer => hash(2, p);
export const decisionHashSell = (p: DecisionHashInput): Buffer => hash(3, p);
