import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import { createApp } from './app.ts';
import { buildDeps } from './deps.ts';

const STOP_MS = 25_000;

const env = loadEnv();
// Sign-up, invitations and password resets all need mail. The real mailer comes with the deployment (Task 17).
if (env.production) throw new Error('No mailer is set up: the web server cannot run in production without one');
const deps = buildDeps(env);
const app = createApp(deps, env.production ? fileURLToPath(new URL('../../dist/web', import.meta.url)) : undefined);
// Outside production, listen on loopback only: dev login takes no password.
const hostname = env.production ? '0.0.0.0' : '127.0.0.1';
const server = serve({ fetch: app.fetch, port: 3100, hostname }, () => log.info('web listening', { port: 3100 }));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close(() => void deps.db.close());
    setTimeout(() => process.exit(0), STOP_MS).unref();
  });
}
