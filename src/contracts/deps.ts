import type { Db } from '../lib/db.ts';
import type { Env } from '../lib/env.ts';
import type { Mailer } from '../lib/mailer.ts';

export type AppDeps = { db: Db; env: Env; mailer: Mailer };
