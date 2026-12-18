export type MarketOutcomeStatus = 'DONE' | 'NOT_STARTED' | 'DEADLINE_EXCEEDED' | 'CYCLE_ABORTED' | 'FAILED';

export interface MarketTask {
  marketId: string;
  /** Per-market analysis budget in milliseconds, measured from when work starts. */
  budgetMs: number;
}

export interface MarketOutcome {
  marketId: string;
  status: MarketOutcomeStatus;
  elapsedMs: number;
  error?: string;
}

export interface SchedulerOptions<T> {
  concurrency: number;
  signal?: AbortSignal;
  now?: () => number;
  /** Absolute epoch ms after which no new task starts and running tasks are cut. */
  scanDeadlineAt?: number;
  /**
   * Called as each task settles, in completion order, before the next task starts on that
   * worker (#410). Every task reports exactly once, including tasks that never started.
   */
  onSettled?: (outcome: MarketOutcome & { value?: T }, index: number) => void | Promise<void>;
}

const MARKET_DEADLINE = Symbol('market-deadline');

function errorClass(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const prefix = typeof code === 'string' && code ? `${err.name}[${code}]` : err.name || 'Error';
    const msg = err.message ? `: ${err.message.slice(0, 200)}` : '';
    return `${prefix}${msg}`;
  }
  return String(err).slice(0, 200);
}

/**
 * Runs market analysis concurrently. The analysis callback may itself wait on a
 * CommitSequencer, so commits stay serialized (#400).
 */
export async function runMarketAnalyses<T>(
  tasks: MarketTask[],
  analyze: (task: MarketTask, signal: AbortSignal, index: number) => Promise<T>,
  options: SchedulerOptions<T>,
): Promise<Array<MarketOutcome & { value?: T }>> {
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  const now = options.now ?? Date.now;
  const results = new Array<MarketOutcome & { value?: T }>(tasks.length);
  let next = 0;

  const settle = async (i: number): Promise<void> => {
    await options.onSettled?.(results[i], i);
  };

  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++;
      const task = tasks[i];
      const started = now();
      if (options.signal?.aborted) {
        results[i] = { marketId: task.marketId, status: 'CYCLE_ABORTED', elapsedMs: 0 };
        await settle(i);
        continue;
      }
      if (options.scanDeadlineAt !== undefined && started >= options.scanDeadlineAt) {
        results[i] = { marketId: task.marketId, status: 'NOT_STARTED', elapsedMs: 0 };
        await settle(i);
        continue;
      }
      const deadlineAt = Math.min(started + task.budgetMs, options.scanDeadlineAt ?? Infinity);
      const controller = new AbortController();
      const abort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => controller.abort(MARKET_DEADLINE), Math.max(0, deadlineAt - started));
      try {
        const value = await analyze(task, controller.signal, i);
        results[i] = { marketId: task.marketId, status: 'DONE', elapsedMs: now() - started, value };
      } catch (err) {
        const status: MarketOutcomeStatus = !controller.signal.aborted
          ? 'FAILED'
          : controller.signal.reason === MARKET_DEADLINE
            ? 'DEADLINE_EXCEEDED'
            : 'CYCLE_ABORTED';
        results[i] = {
          marketId: task.marketId,
          status,
          elapsedMs: now() - started,
          error: errorClass(err),
        };
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
      }
      await settle(i);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results;
}

/**
 * Runs commits one at a time, in task index order (#400). A task that never reaches
 * its commit must be passed with `pass`, or every later commit waits for it forever.
 */
export class CommitSequencer {
  private cursor = 0;
  private readonly entered = new Set<number>();
  private readonly settled = new Set<number>();
  private readonly waiting = new Map<number, () => void>();

  hasEntered(index: number): boolean {
    return this.entered.has(index);
  }

  async turn(index: number, commit: () => Promise<void>): Promise<void> {
    this.entered.add(index);
    if (this.cursor !== index) {
      await new Promise<void>((resolve) => this.waiting.set(index, resolve));
    }
    try {
      await commit();
    } finally {
      this.settle(index);
    }
  }

  pass(index: number): void {
    this.settle(index);
  }

  private settle(index: number): void {
    this.settled.add(index);
    while (this.settled.has(this.cursor)) this.cursor++;
    const resume = this.waiting.get(this.cursor);
    if (resume) {
      this.waiting.delete(this.cursor);
      resume();
    }
  }
}
