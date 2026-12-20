import { prisma } from '../src/lib/prisma';
import { dedupTokensOf } from '../src/services/market-policy';

async function main() {
  for (;;) {
    const rows = await prisma.market.findMany({ where: { dedupTokens: { isEmpty: true } }, select: { id: true, question: true }, take: 500, orderBy: { createdAt: 'asc' } });
    if (!rows.length) break;
    for (const row of rows) await prisma.market.update({ where: { id: row.id }, data: { dedupTokens: dedupTokensOf(row.question) } });
    console.log(`Backfilled ${rows.length} market dedup token rows`);
  }
}

main().finally(() => prisma.$disconnect());
