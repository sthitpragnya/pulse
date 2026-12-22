import { setTimeout as sleep } from 'node:timers/promises';
import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';

const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());

loadEnv();
log.info('worker started');
while (!stop.signal.aborted) {
  // Jobs arrive in later tasks and run here.
  await sleep(1000, undefined, { signal: stop.signal }).catch(() => {}); // rejects only on abort
}
log.info('worker stopped');
