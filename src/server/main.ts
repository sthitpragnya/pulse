import { serve } from '@hono/node-server';
import { createDb } from '../lib/db.ts';
import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import { devMailer } from '../lib/mailer.ts';
import { createApp } from './app.ts';

const env = loadEnv();
const db = createDb(env.databaseUrl);
const app = createApp({ db, env, mailer: devMailer });
// Outside production, listen on loopback only: dev login takes no password.
const hostname = env.production ? '0.0.0.0' : '127.0.0.1';
const server = serve({ fetch: app.fetch, port: 3100, hostname }, () => log.info('web listening', { port: 3100 }));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => server.close(() => void db.close()));
}
