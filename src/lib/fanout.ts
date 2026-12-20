import { resyncRequired } from './socket-payloads';
/**
 * Socket fan-out (#93): one elected instance reads the event bus and calls
 * io.emit. With the socket.io Redis Streams adapter that single emit reaches
 * the clients of every instance, so API-only replicas deliver events too.
 *
 * Why one consumer plus the adapter, rather than every instance emitting to
 * its own sockets: the adapter is needed anyway for per-user rooms and
 * private events (#94), and routing then lives in one place instead of being
 * rebuilt by each feature.
 *
 * Leader election: SET leader NX PX, renewed by compare-and-set. The leader
 * persists the stream id of the last event it delivered, so a successor
 * resumes there (no gap). Each delivery is recorded under a `seen` key after
 * the emit and checked before it, so a successor replaying the leader's last
 * event does not deliver it twice. Leadership is re-checked before delivering
 * (fencing) so a leader that lost the lock during a pause stops emitting.
 *
 * Committed cursor (#395): a trade whose coalesced MARKET_PRICE is still
 * buffered in the throttle does not move the durable cursor past it. The
 * cursor stays at the entry before the first such trade until that price is
 * emitted (onPriceEmitted). A successor that replays an already-seen trade
 * re-buffers only its price (no duplicate trade frame), so the last price of
 * each market survives a leader crash. Prices may therefore be sent more than
 * once across a handover; clients discard them by ledger order.
 */
import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import type { Server } from 'socket.io';
import { config } from '../config';
import { logger } from './logger';
import { getRedis } from './redis';
import type { BusEvent, EventBus } from './event-bus';
import { assertPublic } from './socket-auth';

export interface FanoutThrottle {
  handle(
    event: string,
    payload: unknown,
    meta: { live: boolean; ledger: number; marketKey: string | null; priceOnly?: boolean },
  ): 'emitted' | 'buffered' | 'dropped' | void;
  flush(): void;
  stop(): void;
  setPriceHooks?(hooks: { onPriceEmitted(marketKey: string, mark: { ledger: number; eventId: string }): void }): void;
}

/** A trade whose price is buffered in the throttle; the cursor must not pass it. */
interface PendingPrice {
  streamId: string;
  /** Cursor value that is safe to resume from if this trade is not yet emitted. */
  prevStreamId: string;
  marketKey: string;
}

export interface FanoutStreamMonitor {
  shedding(): boolean;
  consumeResync(): boolean;
}

export interface FanoutOptions {
  redis?: Redis;
  /** Key prefix; tests use a per-test prefix. */
  prefix?: string;
  instanceId?: string;
  /** Lock lifetime without renewal. */
  leaseMs?: number;
  /** How often the leader renews and candidates try to acquire. */
  renewMs?: number;
  /** How long a delivered id is remembered. */
  seenTtlSeconds?: number;
  /** Leadership is re-read from Redis before delivering if last confirmed longer ago than this. */
  fenceMs?: number;
  /** Coalescing/throttle that must be the only path to io.emit (#291). */
  throttle?: FanoutThrottle;
  /** Adapter lag source: sheds coalescable public traffic and signals resync. */
  monitor?: FanoutStreamMonitor;
}

/** Events that may be shed under lag without losing durable private/admin state. */
export function isCoalescablePublic(type: string): boolean {
  return type === 'TRADE_EXECUTED' || type === 'MARKET_PRICE';
}

const RENEW_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0`;

const RELEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0`;

const LOCAL_SEEN_MAX = 10_000;

export function startFanout(bus: EventBus, io: Pick<Server, 'emit'>, opts: FanoutOptions = {}): () => Promise<void> {
  const redis = opts.redis ?? getRedis();
  const prefix = opts.prefix ?? 'oracledesk:fanout';
  // Per-boot UUID suffix prevents a restarted instance from colliding with its
  // own still-TTL-alive leader key (#264).
  const instanceId = opts.instanceId ?? `${config.INSTANCE_ID}:${randomUUID()}`;
  const leaseMs = opts.leaseMs ?? 15_000;
  const renewMs = opts.renewMs ?? 5_000;
  const seenTtl = opts.seenTtlSeconds ?? 3600;
  const fenceMs = opts.fenceMs ?? 500;

  const leaderKey = `${prefix}:leader`;
  const cursorKey = `${prefix}:cursor`;
  const seenKey = (id: string) => `${prefix}:seen:${id}`;

  let leading = false;
  let stopSubscription: (() => Promise<void>) | null = null;
  let lastVerifiedAt = 0;
  let closed = false;
  let busy = false;
  const localSeen = new Set<string>();
  // Ordered by stream id. Empty when every delivered price has been emitted.
  let pending: PendingPrice[] = [];
  let lastDelivered = '';

  /** The durable cursor: the last stream id whose effects are all emitted. */
  const committedCursor = (): string => (pending.length ? pending[0].prevStreamId : lastDelivered);

  const remember = (id: string) => {
    localSeen.add(id);
    if (localSeen.size > LOCAL_SEEN_MAX) localSeen.delete(localSeen.values().next().value as string);
  };

  async function stillLeader(): Promise<boolean> {
    if (Date.now() - lastVerifiedAt < fenceMs) return true;
    const holder = await redis.get(leaderKey);
    if (holder !== instanceId) return false;
    lastVerifiedAt = Date.now();
    return true;
  }

  function dropLeadership(reason: string): void {
    if (!leading) return;
    leading = false;
    logger.warn({ instanceId, reason }, 'Fan-out: stopped consuming');
    // A lost lease must not flush a price that a successor may already have
    // superseded; the successor replays from the cursor and coalesces again.
    opts.throttle?.stop();
    // The stored cursor already points before the unsent prices, so the
    // successor replays them. Forget them locally.
    pending = [];
    const stop = stopSubscription;
    stopSubscription = null;
    // Not awaited: this can be called from inside the handler that stop() waits for.
    if (stop) void stop().catch(() => undefined);
  }

  /** Key the throttle coalesces a trade under; must match SocketThrottle.handle. */
  function priceKey(event: BusEvent): string {
    const payload = event.payload as { onChainMarketId?: unknown; marketId?: unknown } | null;
    return String(event.marketKey || payload?.onChainMarketId || payload?.marketId || 'unknown');
  }

  function deliverToThrottle(event: BusEvent, streamId: string, priceOnly: boolean): void {
    const prevStreamId = lastDelivered;
    const result = opts.throttle!.handle(event.type, event.payload, {
      live: event.live !== false,
      ledger: event.ledger,
      marketKey: event.marketKey,
      priceOnly,
    });
    if (event.type === 'TRADE_EXECUTED' && result === 'buffered') {
      pending.push({ streamId, prevStreamId, marketKey: priceKey(event) });
    }
    lastDelivered = streamId;
  }

  async function deliver(event: BusEvent, streamId: string): Promise<void> {
    if (!leading) return;
    if (!(await stillLeader())) {
      dropLeadership('lost the lock');
      return;
    }
    if (localSeen.has(event.id)) {
      lastDelivered = streamId;
      await redis.set(cursorKey, committedCursor());
      return;
    }
    if ((await redis.exists(seenKey(event.id))) === 1) {
      // Delivered by an earlier leader. Its frame is out, but a trade's price
      // may not be: re-buffer the price only, never the trade frame.
      if (event.type === 'TRADE_EXECUTED' && opts.throttle && !opts.monitor?.shedding()) {
        deliverToThrottle(event, streamId, true);
      } else {
        lastDelivered = streamId;
      }
      await redis.set(cursorKey, committedCursor());
      return;
    }
    assertPublic(event.type);
    if (opts.monitor?.consumeResync()) {
      io.emit('RESYNC_REQUIRED', resyncRequired({ ledger: event.ledger, streamId }));
    }
    // Coalescable public traffic is the only thing shed under adapter lag;
    // reasoning traces, private rooms and admin events are never dropped here.
    if (opts.monitor?.shedding() && isCoalescablePublic(event.type)) {
      logger.warn({ instanceId, eventId: event.id, type: event.type }, 'Fan-out: shedding public event under adapter lag');
      lastDelivered = streamId;
    } else if (opts.throttle) {
      deliverToThrottle(event, streamId, false);
    } else {
      io.emit(event.type, event.payload);
      lastDelivered = streamId;
    }
    remember(event.id);
    await redis.multi().set(seenKey(event.id), '1', 'EX', seenTtl).set(cursorKey, committedCursor()).exec();
  }

  /** Called by the throttle after a MARKET_PRICE is emitted for a market. */
  function onPriceEmitted(marketKey: string): void {
    // The flushed price is the newest for its market, so every buffered trade
    // of that market is now covered.
    const remaining = pending.filter((p) => p.marketKey !== marketKey);
    if (remaining.length === pending.length) return;
    pending = remaining;
    if (!leading) return; // graceful handover writes the cursor itself
    void (async () => {
      try {
        if (!(await stillLeader())) return;
        await redis.set(cursorKey, committedCursor());
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : err }, 'Fan-out: cursor advance failed');
      }
    })();
  }

  async function becomeLeader(): Promise<void> {
    leading = true;
    lastVerifiedAt = Date.now();
    let from = await redis.get(cursorKey);
    if (!from) {
      // First leader ever: pin the cursor to the current tail so a successor
      // resumes from here even if no event has been delivered yet.
      from = await bus.tailId();
      await redis.set(cursorKey, from);
    }
    // Durable state is the cursor and the seen keys; in-memory bookkeeping from
    // an earlier leadership of this process must not suppress replays.
    pending = [];
    localSeen.clear();
    lastDelivered = from;
    stopSubscription = bus.subscribe(deliver, { fromId: from });
    logger.info({ instanceId, from }, 'Fan-out: became leader');
  }

  async function tick(): Promise<void> {
    if (closed || busy) return;
    busy = true;
    try {
      if (leading) {
        const renewed = await redis.eval(RENEW_LUA, 1, leaderKey, instanceId, String(leaseMs));
        if (renewed === 1) lastVerifiedAt = Date.now();
        else dropLeadership('lease not renewed');
      } else if ((await redis.set(leaderKey, instanceId, 'PX', leaseMs, 'NX')) === 'OK') {
        await becomeLeader();
      } else if ((await redis.eval(RENEW_LUA, 1, leaderKey, instanceId, String(leaseMs))) === 1) {
        // The lock is already ours: an earlier attempt took it, then failed before consuming.
        await becomeLeader();
      }
    } catch (err) {
      // Cannot reach Redis: assume the lease will lapse and stop emitting.
      dropLeadership('lock check failed');
      logger.warn({ err: err instanceof Error ? err.message : err }, 'Fan-out: leader check failed');
    } finally {
      busy = false;
    }
  }

  opts.throttle?.setPriceHooks?.({ onPriceEmitted });

  void tick();
  const timer = setInterval(() => void tick(), renewMs);
  timer.unref?.();

  return async () => {
    closed = true;
    clearInterval(timer);
    const wasLeading = leading;
    leading = false;
    const stop = stopSubscription;
    stopSubscription = null;
    if (stop) await stop().catch(() => undefined);
    // Graceful handover: the last coalesced price leaves before the lock is
    // released, so the successor does not have to replay it.
    if (wasLeading) {
      opts.throttle?.flush();
      await redis.set(cursorKey, committedCursor()).catch(() => undefined);
      await redis.eval(RELEASE_LUA, 1, leaderKey, instanceId).catch(() => undefined);
    }
  };
}

/**
 * Single-process variant for EVENT_BUS_ENABLED=false: no leader election and
 * no Redis, one consumer emitting to this process's sockets.
 */
export function startLocalFanout(
  bus: EventBus,
  io: Pick<Server, 'emit'>,
  opts: { throttle?: FanoutThrottle; monitor?: FanoutStreamMonitor } = {},
): () => Promise<void> {
  return bus.subscribe((event, streamId) => {
    assertPublic(event.type);
    if (opts.monitor?.consumeResync()) {
      io.emit('RESYNC_REQUIRED', resyncRequired({ ledger: event.ledger, streamId }));
    }
    if (opts.monitor?.shedding() && isCoalescablePublic(event.type)) return;
    if (opts.throttle) {
      opts.throttle.handle(event.type, event.payload, {
        live: event.live !== false,
        ledger: event.ledger,
        marketKey: event.marketKey,
      });
    } else {
      io.emit(event.type, event.payload);
    }
  });
}
