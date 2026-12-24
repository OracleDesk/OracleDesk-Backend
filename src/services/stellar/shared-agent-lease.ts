import { randomUUID } from 'node:crypto';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { ChainError } from './errors';

const LEASE_NAME = 'agent';

export interface SharedAgentLease {
  assertHeld(): void;
  renew(): Promise<void>;
  release(): Promise<void>;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Agent lease acquisition aborted');
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function acquireSharedAgentLease(
  account: string,
  waitMs: number,
  signal?: AbortSignal,
): Promise<SharedAgentLease> {
  const holder = `backend:${process.pid}:${randomUUID()}`;
  const ttlMs = Math.max(config.SEQ_LOCK_TTL_MS, 30_000);
  const deadline = Date.now() + waitMs;
  let epoch: bigint | null = null;

  while (epoch === null) {
    if (signal?.aborted) throw abortError(signal);
    try {
      const acquired = await prisma.$queryRaw<Array<{ epoch: bigint }>>`
        INSERT INTO "agent_leases" ("name", "epoch", "holder", "expires_at", "inflight_hash")
        VALUES (${LEASE_NAME}, 1, ${holder}, NOW() + (${ttlMs} * INTERVAL '1 millisecond'), NULL)
        ON CONFLICT ("name") DO UPDATE
        SET "epoch" = "agent_leases"."epoch" + 1,
            "holder" = EXCLUDED."holder",
            "expires_at" = EXCLUDED."expires_at",
            "inflight_hash" = NULL
        WHERE "agent_leases"."expires_at" <= NOW()
        RETURNING "epoch"
      `;
      epoch = acquired[0]?.epoch ?? null;
    } catch (err) {
      throw new ChainError(
        'could not acquire the shared agent runtime lease',
        null,
        { account, cause: err instanceof Error ? err.message : String(err) },
        'AGENT_RUNTIME_LEASE_UNAVAILABLE',
      );
    }

    if (epoch === null) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ChainError(
          'another agent runtime holds the shared signing lease',
          null,
          { account, waitMs },
          'AGENT_RUNTIME_LEASE_BUSY',
        );
      }
      await wait(Math.min(250, remaining), signal);
    }
  }

  let lost = false;
  const renew = async (): Promise<void> => {
    try {
      const renewed = await prisma.$queryRaw<Array<{ epoch: bigint }>>`
        UPDATE "agent_leases"
        SET "expires_at" = NOW() + (${ttlMs} * INTERVAL '1 millisecond')
        WHERE "name" = ${LEASE_NAME} AND "holder" = ${holder} AND "epoch" = ${epoch}
        RETURNING "epoch"
      `;
      if (renewed.length === 0) lost = true;
    } catch (err) {
      lost = true;
      logger.error({ err, account }, 'Shared agent runtime lease renewal failed');
    }
    if (lost) {
      throw new ChainError(
        'shared agent runtime lease was lost before submission',
        null,
        { account },
        'AGENT_RUNTIME_LEASE_LOST',
      );
    }
  };

  const heartbeat = setInterval(() => {
    void renew().catch((err) =>
      logger.error({ err, account }, 'Shared agent runtime lease heartbeat failed'),
    );
  }, Math.max(100, Math.floor(ttlMs / 3)));
  heartbeat.unref?.();

  return {
    assertHeld() {
      if (lost) {
        throw new ChainError(
          'shared agent runtime lease was lost before submission',
          null,
          { account },
          'AGENT_RUNTIME_LEASE_LOST',
        );
      }
    },
    renew,
    async release() {
      clearInterval(heartbeat);
      try {
        await prisma.$executeRaw`
          UPDATE "agent_leases"
          SET "expires_at" = NOW()
          WHERE "name" = ${LEASE_NAME} AND "holder" = ${holder} AND "epoch" = ${epoch}
        `;
      } catch (err) {
        logger.error({ err, account }, 'Could not release shared agent runtime lease');
      }
    },
  };
}

