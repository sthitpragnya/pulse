import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import { createApp } from './app.ts';
import { buildDeps } from './deps.ts';
import { serveApp } from './serve.ts';

const env = loadEnv();
// Sign-up, invitations and password resets all need mail. The real mailer comes with the deployment (Task 17).
if (env.production) throw new Error('No mailer is set up: the web server cannot run in production without one');
const deps = buildDeps(env);
const pages = fileURLToPath(new URL('../../dist/web', import.meta.url));
// Outside production Vite serves the pages, so they need not have been built.
const app = createApp(deps, env.production || existsSync(pages) ? pages : undefined);
// Outside production, listen on loopback only: dev login takes no password.
const hostname = env.production ? '0.0.0.0' : '127.0.0.1';
const { stop } = serveApp(app, deps.db, { port: 3100, hostname }, (port) => log.info('web listening', { port }));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await stop();
    log.info('web stopped');
    process.exit(0); // whatever still runs has had its time
  });
}
