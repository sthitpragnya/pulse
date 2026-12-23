import type { AppDeps } from '../contracts/deps.ts';
import { log } from '../lib/log.ts';
import { deliverDue, sendsDone, stopSending } from '../pipeline/deliver.ts';
import { queueDigests } from '../pipeline/digests.ts';
import { fetchesDone, runFetchTick, runStaleTick } from '../pipeline/fetch.ts';
import { runRetention } from '../pipeline/retention.ts';

const DAY_MS = 24 * 3_600_000;
const STOP_MS = 25_000;

export function createWorker(deps: AppDeps) {
  let stopped = false;
  let round: Promise<void> | undefined;
  let cleanedAt = -Infinity;

  /** Never rejects, so that one failing step stops neither the others nor the process. */
  async function step(name: string, run: (deps: AppDeps, now: Date) => Promise<void>, now: Date) {
    if (stopped) return;
    try {
      await run(deps, now);
    } catch (error) {
      log.error('worker step failed', { step: name, error });
    }
  }

  async function runRound(now: Date) {
    await step('stale', runStaleTick, now);
    await step('digests', queueDigests, now);
    await step('delivery', deliverDue, now); // last: it sends what the two before it queued
  }

  return {
    /** Resolves when the round that is running has ended: a new one if there was none. */
    async tick(now: Date): Promise<void> {
      if (stopped) return;
      void step('fetch', runFetchTick, now); // not awaited (R68)
      // In both directions: a clock that ran ahead and was put right must not put this off.
      if (Math.abs(now.getTime() - cleanedAt) >= DAY_MS) {
        cleanedAt = now.getTime();
        void step('retention', runRetention, now);
      }
      round ??= runRound(now).finally(() => (round = undefined));
      await round;
    },

    /** Starts nothing new, and waits for the round, the fetches and the sends that run, but not for ever. */
    async stop(withinMs = STOP_MS): Promise<void> {
      stopped = true;
      stopSending();
      const ended = (async () => {
        await round;
        await Promise.allSettled([fetchesDone(), sendsDone()]);
      })();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([ended, new Promise<void>((resolve) => (timer = setTimeout(resolve, withinMs)))]);
      clearTimeout(timer);
    },
  };
}
