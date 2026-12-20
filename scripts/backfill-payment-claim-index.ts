import { prisma } from '../src/lib/prisma';
import { getTxFacts } from '../src/services/payment-verification.service';
import { CONTRACTS, PAYMENTS_RECIPIENT } from '../src/config/contracts';

async function main() {
  const apply = process.argv.includes('--apply');
  const rows = await prisma.paymentClaim.findMany({ where: { claimVersion: 1, legacyResolved: false }, orderBy: [{ txHash: 'asc' }, { opIndex: 'asc' }] });
  let resolved = 0;
  let mismatches = 0;
  let unresolvable = 0;
  for (const row of rows) {
    try {
      const facts = await getTxFacts(row.txHash);
      const candidates = facts.transfers.filter((event) => event.contractId === CONTRACTS.usdc && event.to === PAYMENTS_RECIPIENT &&
        (event.opIndex ?? 0) === row.opIndex && event.amount.toString() === row.amountRaw)
        .sort((a, b) => a.eventIndex - b.eventIndex);
      if (candidates.length !== 1) { mismatches++; console.warn(`MISMATCH ${row.id}: matching transfer count ${candidates.length}`); continue; }
      const eventIndex = candidates[0].eventIndex;
      resolved++;
      console.log(`${apply ? 'RESOLVE' : 'WOULD_RESOLVE'} ${row.id} => eventIndex=${eventIndex}`);
      if (apply) await prisma.paymentClaim.update({ where: { id: row.id }, data: { eventIndex, claimVersion: 2, legacyResolved: true } });
    } catch (err) {
      unresolvable++;
      console.warn(`UNRESOLVABLE ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(JSON.stringify({ apply, scanned: rows.length, resolved, mismatches, unresolvable }));
  if (mismatches) process.exitCode = 1;
}

main().finally(() => prisma.$disconnect());
