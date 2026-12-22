import type { Db } from '../lib/db.ts';
import type { Env } from '../lib/env.ts';
import type { Mailer } from '../lib/mailer.ts';
import type { Ask, RenderPng } from './ask.ts';
import type { FetchSource } from './connector.ts';
import type { Messenger } from './messages.ts';
import type { Session } from './session.ts';

/** What crosses agents. A client only one agent uses stays in that agent's folder. */
export type AppDeps = {
  db: Db;
  env: Env;
  mailer: Mailer;
  session: Session; // Access
  fetchSource: FetchSource; // Connectors
  messenger: Messenger; // Slack
  ask: Ask; // Ask
  renderPng: RenderPng; // Ask
};
