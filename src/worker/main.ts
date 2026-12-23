import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import { buildDeps } from '../server/deps.ts';
import { createWorker } from './run.ts';

const worker = createWorker(buildDeps(loadEnv()));
const tick = () => void worker.tick(new Date());
const timer = setInterval(tick, 15_000);
tick();
log.info('worker started');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    clearInterval(timer);
    await worker.stop();
    log.info('worker stopped');
    process.exit(0); // whatever still runs has had its time
  });
}
