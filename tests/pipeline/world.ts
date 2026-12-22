// Shared setup for the pipeline tests. Every name and address is invented.
import { randomUUID } from 'node:crypto';
import type { FetchSource, Point } from '../../src/contracts/connector.ts';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { ownerQuery, type TestDb } from '../helpers/db.ts';
import { createAccount, createOrg, insert } from '../helpers/seed.ts';

export const T0 = new Date('2026-12-10T12:00:00Z');
export const at = (minutes: number, from: Date = T0) => new Date(from.getTime() + minutes * 60_000);
export const point = (ts: Date | string, value: number): Point => ({ ts: new Date(ts), value });

type Call = { orgId: string; sourceId: string; window: { from: Date; to: Date } };
export type Handler = (call: Call) => Point[] | Promise<Point[]>;

/** A FetchSource that records its calls. `handle` can be swapped between ticks. */
export function fakeSource(handle: Handler = () => []) {
  const fake = {
    calls: [] as Call[],
    handle,
    fetch: (async (orgId, sourceId, window) => {
      const call = { orgId, sourceId, window };
      fake.calls.push(call);
      return fake.handle(call);
    }) as FetchSource,
    count: (sourceId: string) => fake.calls.filter((c) => c.sourceId === sourceId).length,
  };
  return fake;
}

export const depsFor = (t: TestDb, fetchSource: FetchSource = async () => []) =>
  ({ db: t.db, fetchSource }) as unknown as AppDeps;

/** Ticks look across organizations, so each test first puts the earlier ones to sleep. */
export async function quiet(t: TestDb) {
  await ownerQuery(t.ownerUrl, 'UPDATE metric_sources SET next_run_at = NULL, lease_until = NULL');
  await ownerQuery(t.ownerUrl, 'DELETE FROM rules');
}

export type MetricOpts = {
  grain?: 'instant' | 'day' | 'week';
  zone?: string;
  settle?: number;
  cadence?: number;
  nextRunAt?: Date | null;
  leaseUntil?: Date | null;
  lastSuccessAt?: Date | null;
  createdAt?: Date;
  pausedReason?: string;
  archivedAt?: Date;
  connection?: string;
  owners?: string[];
};

export type Alert = { id: string; rule_id: string; state: string; value: number | null; fired_at: Date; resolved_at: Date | null };
export type Message = {
  kind: string;
  person_id: string;
  dedupe_key: string;
  status: string;
  not_before: Date;
  payload: object;
};
export type Source = {
  lease_until: Date | null;
  next_run_at: Date | null;
  last_success_at: Date | null;
  last_error: string | null;
  consecutive_failures: number;
};

/** One organization: an admin without grants, an owner of every metric by default, and a connection. */
export async function world(t: TestDb) {
  const { db } = t;
  const tag = randomUUID().slice(0, 8);
  const { org, admin } = await createOrg(db, `Pipeline ${tag}`, `admin-${tag}@pipeline.test`);
  const run = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    db.asOrg(org, (tx) => tx.query<T>(sql, params));

  async function person(name: string): Promise<string> {
    const id = randomUUID();
    const email = `${name}-${randomUUID().slice(0, 8)}@pipeline.test`;
    const account = await createAccount(db, email);
    await db.asOrg(org, (tx) =>
      insert(tx, 'persons', { id, org_id: org, account_id: account, email, status: 'active' }),
    );
    return id;
  }

  async function connection(): Promise<string> {
    const id = randomUUID();
    await db.asOrg(org, (tx) =>
      insert(tx, 'connections', {
        id,
        org_id: org,
        kind: 'generic',
        name: `conn-${id.slice(0, 8)}`,
        credentials_encrypted: Buffer.from('invented'),
        status: 'connected',
      }),
    );
    return id;
  }

  const owner = await person('owner');
  const mainConnection = await connection();

  const grant = (metricId: string, personId: string, level: number) =>
    db.asOrg(org, (tx) =>
      insert(tx, 'grants', {
        org_id: org,
        granted_by: admin,
        who_kind: 'person',
        person_id: personId,
        metric_id: metricId,
        level,
      }),
    );

  async function metric(o: MetricOpts = {}) {
    const id = randomUUID();
    const sourceId = randomUUID();
    const name = `Metric ${id.slice(0, 8)}`;
    await db.asOrg(org, async (tx) => {
      await insert(tx, 'metrics', {
        id,
        org_id: org,
        slug: `m-${id.slice(0, 8)}`,
        name,
        unit: 'count',
        grain: o.grain ?? 'instant',
        rollup: 'sum',
        time_zone: o.zone ?? 'UTC',
        settle_minutes: o.settle ?? 0,
        archived_at: o.archivedAt ?? null,
      });
      await insert(tx, 'metric_sources', {
        id: sourceId,
        org_id: org,
        metric_id: id,
        connection_id: o.connection ?? mainConnection,
        config: {},
        cadence_seconds: o.cadence ?? 60,
        next_run_at: o.nextRunAt === undefined ? T0 : o.nextRunAt,
        lease_until: o.leaseUntil ?? null,
        last_success_at: o.lastSuccessAt ?? null,
        paused_reason: o.pausedReason ?? null,
        created_at: o.createdAt ?? T0,
      });
    });
    for (const p of o.owners ?? [owner]) await grant(id, p, 3);
    return { id, sourceId, name };
  }

  /** `> 500` unless told otherwise. */
  async function rule(metricId: string, o: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    const base = o.kind === 'stale' ? { stale_minutes: 60 } : { op: '>', threshold: 500 };
    await db.asOrg(org, (tx) =>
      insert(tx, 'rules', { id, org_id: org, metric_id: metricId, kind: 'threshold', ...base, ...o }),
    );
    return id;
  }

  async function store(metricId: string, ...points: Point[]) {
    for (const p of points) {
      await run(
        `INSERT INTO datapoints (org_id, metric_id, ts, value) VALUES ($1, $2, $3, $4)
         ON CONFLICT (metric_id, ts) DO UPDATE SET value = excluded.value`,
        [org, metricId, p.ts, p.value],
      );
    }
  }

  return {
    org,
    admin,
    owner,
    connectionId: mainConnection,
    person,
    connection,
    grant,
    metric,
    rule,
    store,
    run,
    alerts: (metricId: string) =>
      run<Alert>(
        `SELECT a.id, a.rule_id, a.state, a.value, a.fired_at, a.resolved_at FROM alerts a
         JOIN rules r ON r.id = a.rule_id WHERE r.metric_id = $1 ORDER BY a.fired_at, a.rule_id`,
        [metricId],
      ),
    outbox: () =>
      run<Message>('SELECT kind, person_id, dedupe_key, status, not_before, payload FROM outbox ORDER BY dedupe_key'),
    points: (metricId: string) =>
      run<{ ts: Date; value: number }>('SELECT ts, value FROM datapoints WHERE metric_id = $1 ORDER BY ts', [metricId]),
    source: async (metricId: string) =>
      (
        await run<Source>(
          `SELECT lease_until, next_run_at, last_success_at, last_error, consecutive_failures
           FROM metric_sources WHERE metric_id = $1`,
          [metricId],
        )
      )[0]!,
    /** What delivery would leave behind after sending at `when`. */
    sent: (key: string, when: Date) =>
      run(`UPDATE outbox SET status = 'sent', claimed_at = $2, not_before = $2 WHERE dedupe_key = $1`, [key, when]),
  };
}

export type World = Awaited<ReturnType<typeof world>>;
