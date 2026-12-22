// Shared setup for the digest, delivery, retention and route tests.
import type { Messenger, OutboundMessage } from '../../src/contracts/messages.ts';
import type { AppDeps } from '../../src/contracts/deps.ts';
import type { Db, Tx } from '../../src/lib/db.ts';
import { evaluateRules } from '../../src/pipeline/rules.ts';
import { testApp } from '../helpers/app.ts';
import { ownerQuery, type TestDb } from '../helpers/db.ts';
import { point, T0, type MetricOpts, type World } from './world.ts';

type Thread = { channel: string; ts: string };
type Send = { personId: string; msg: OutboundMessage; thread?: Thread };

/** A Messenger that records its calls. `handle` can be swapped between runs. */
export function fakeMessenger() {
  let n = 0;
  const fake = {
    calls: [] as Send[],
    handle: (async (personId: string) => ({ channel: `D-${personId}`, ts: `${++n}.0` })) as (
      personId: string,
    ) => ReturnType<Messenger['sendDm']>,
    messenger: {
      sendDm: async (personId, msg, opts) => {
        fake.calls.push({ personId, msg, thread: opts?.thread });
        return fake.handle(personId);
      },
    } as Messenger,
    to: (personId: string) => fake.calls.filter((c) => c.personId === personId),
  };
  return fake;
}

export const env = testApp().deps.env;

export const sendDeps = (db: Db, messenger: Messenger) => ({ db, env, messenger }) as unknown as AppDeps;

/** Delivery looks across organizations, so each test first drops what earlier ones left waiting. */
export const drop = (t: TestDb) =>
  ownerQuery(t.ownerUrl, `UPDATE outbox SET status = 'skipped' WHERE status IN ('pending', 'sending')`);

export type Row = {
  kind: string;
  person_id: string;
  status: string;
  attempts: number;
  not_before: Date;
  claimed_at: Date | null;
  slack_channel: string | null;
  slack_ts: string | null;
  payload: object;
};

export const rows = (w: World, person?: string, kind?: string) =>
  w.run<Row>(
    `SELECT kind, person_id, status, attempts, not_before, claimed_at, slack_channel, slack_ts, payload FROM outbox
     WHERE ($1::uuid IS NULL OR person_id = $1) AND ($2::text IS NULL OR kind = $2) ORDER BY not_before, dedupe_key`,
    [person ?? null, kind ?? null],
  );

/** A metric with a `> 500` rule; `fire` and `resolve` queue the real outbox rows. */
export async function alerting(t: TestDb, w: World, opts: MetricOpts = {}) {
  const m = await w.metric(opts);
  await w.rule(m.id);
  const put = async (now: Date, value: number) => {
    await w.store(m.id, point(now, value));
    await t.db.asOrg(w.org, (tx) => evaluateRules(tx, m.id, now));
  };
  return { ...m, fire: (now = T0) => put(now, 600), resolve: (now: Date) => put(now, 400) };
}

export const revoke = (w: World, metricId: string, personId: string) =>
  w.run('DELETE FROM grants WHERE metric_id = $1 AND person_id = $2', [metricId, personId]);

export const settings = (w: World, personId: string, timeZone: string, digestTime = '09:00') =>
  w.run('UPDATE persons SET time_zone = $2, digest_time = $3 WHERE id = $1', [personId, timeZone, digestTime]);

export type Query = { role: 'person' | 'org' | 'platform'; id: string | null; sql: string };

/** The same database, recording every statement and failing those `fail` picks. */
export function spyDb(db: Db, log: Query[], fail: (sql: string) => boolean = () => false): Db {
  const spy = (role: Query['role'], id: string | null, tx: Tx): Tx => ({
    query: <T>(sql: string, params?: unknown[]) => {
      log.push({ role, id, sql });
      if (fail(sql)) return Promise.reject(new Error('injected'));
      return tx.query<T>(sql, params);
    },
  });
  return {
    asPerson: (id, fn) => db.asPerson(id, (tx) => fn(spy('person', id, tx))),
    asOrg: (id, fn) => db.asOrg(id, (tx) => fn(spy('org', id, tx))),
    asPlatform: (fn) => db.asPlatform((tx) => fn(spy('platform', null, tx))),
    close: () => db.close(),
  };
}
