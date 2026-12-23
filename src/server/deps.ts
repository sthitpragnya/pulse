import { createSession } from '../access/session.ts';
import { createAsk } from '../ask/answer.ts';
import { renderPng } from '../ask/chart.ts';
import { createFetchSource } from '../connectors/registry.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { createDb, type Db } from '../lib/db.ts';
import type { Env } from '../lib/env.ts';
import { devMailer, type Mailer } from '../lib/mailer.ts';
import { createMessenger } from '../slack/messenger.ts';

/** Everything both programs need. Without a mailer, sending is refused in production (R101). */
export function buildDeps(env: Env, { db = createDb(env.databaseUrl), mailer = devMailer }: { db?: Db; mailer?: Mailer } = {}): AppDeps {
  const deps = { db, env, mailer, session: createSession({ db, env }), renderPng } as AppDeps;
  // One Ask, so that web and Slack questions count together.
  return Object.assign(deps, { fetchSource: createFetchSource(deps), messenger: createMessenger(deps), ask: createAsk(deps) });
}
