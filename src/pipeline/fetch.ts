import { type Grain, type Point, SourceError } from '../contracts/connector.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { Tx } from '../lib/db.ts';
import { log } from '../lib/log.ts';
import { RAW_RETENTION_DAYS } from '../metrics/query.ts';
import { notifyFailing } from './alerts.ts';
import { evaluateRules } from './rules.ts';

const PER_CONNECTION = 4;
const PER_ORG = 8;
const OVERALL = 20;
const LEASE_MS = 5 * 60_000;
// Shorter than the lease, so a hung source frees its slot before anyone claims it again.
const TIMEOUT_MS = 60_000;
const RETRY_SECONDS = 10 * 60;
const DAY_MS = 24 * 3_600_000; // of elapsed time: window margins only, never calendar days
const WINDOW_MS = 7 * DAY_MS;
const PERIOD_DAYS = { instant: 0, day: 1, week: 7 };
const FAILURES_BEFORE_NOTICE = 3;

type Due = { id: string; org: string; connection: string };
type Claim = Due & {
  metricId: string;
  cadence: number;
  lastSuccessAt: Date | null;
  grain: Grain;
  settleMinutes: number;
  lease: Date;
};

// shortcut: the limits count this process only; count live leases in the database once there are several workers.
const running = new Set<Due>();

function hasRoom(source: Due) {
  let org = 0;
  let connection = 0;
  for (const r of running) {
    if (r.org === source.org) org++;
    if (r.connection === source.connection) connection++;
  }
  return running.size < OVERALL && org < PER_ORG && connection < PER_CONNECTION;
}

const ticks = new Set<Promise<void>>();

/**
 * Fetches the due sources there is room for, and resolves when those are done. Start it often and without waiting
 * for the last one (R68): the limits count across ticks, and the rest is picked up later.
 */
export function runFetchTick(deps: AppDeps, now: Date): Promise<void> {
  const run = tick(deps, now);
  ticks.add(run);
  const done = () => void ticks.delete(run);
  run.then(done, done);
  return run;
}

/** For shutdown: resolves when the ticks now running have ended. Start no new one first. */
export async function fetchesDone(): Promise<void> {
  await Promise.allSettled(ticks);
}

async function tick(deps: AppDeps, now: Date) {
  const due = await deps.db.asPlatform((tx) =>
    tx.query<Due>(
      `SELECT id, org_id AS org, connection_id AS connection FROM metric_sources
       WHERE next_run_at <= $1 AND (lease_until IS NULL OR lease_until <= $1)
       ORDER BY next_run_at, connection_id, id`,
      [now],
    ),
  );
  const jobs: Promise<void>[] = [];
  for (const source of due) {
    if (!hasRoom(source)) continue;
    running.add(source);
    jobs.push(
      fetchOne(deps, source, now)
        // The lease expires on its own, so a later tick tries again.
        .catch((error) => log.error('fetch job failed', { orgId: source.org, sourceId: source.id, error }))
        .finally(() => running.delete(source)),
    );
  }
  await Promise.all(jobs);
}

async function claim(deps: AppDeps, source: Due, now: Date): Promise<Claim | null> {
  const lease = new Date(now.getTime() + LEASE_MS);
  const [row] = await deps.db.asOrg(source.org, (tx) =>
    tx.query<Omit<Claim, keyof Due | 'lease'>>(
      `UPDATE metric_sources t SET lease_until = $2 FROM metrics mm WHERE mm.id = t.metric_id AND t.id = (
         SELECT s.id FROM metric_sources s JOIN metrics m ON m.id = s.metric_id
         WHERE s.id = $1 AND s.next_run_at <= $3 AND (s.lease_until IS NULL OR s.lease_until <= $3)
           AND s.paused_reason IS NULL AND m.archived_at IS NULL
         FOR UPDATE OF s SKIP LOCKED
       )
       RETURNING t.metric_id AS "metricId", t.cadence_seconds AS cadence, t.last_success_at AS "lastSuccessAt",
         mm.grain, mm.settle_minutes AS "settleMinutes"`,
      [source.id, lease, now],
    ),
  );
  return row ? { ...source, ...row, lease } : null;
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SourceError('Timed out')), TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** False once the lease has passed to somebody else: what this worker holds is then out of date. */
async function stillOurs(tx: Tx, c: Claim) {
  const rows = await tx.query('SELECT 1 FROM metric_sources WHERE id = $1 AND lease_until = $2 FOR UPDATE', [
    c.id,
    c.lease,
  ]);
  return rows.length > 0;
}

/**
 * From one cadence before the last success, at most 7 days back. A day or week metric also reaches two periods, the
 * settle time and a day back, past the cap if need be, so the last settled period is read again (R73).
 */
function windowStart(c: Claim, now: Date): Date {
  const earliest = now.getTime() - WINDOW_MS;
  const usual = c.lastSuccessAt ? Math.max(c.lastSuccessAt.getTime() - c.cadence * 1000, earliest) : earliest;
  if (c.grain === 'instant') return new Date(usual);
  const settled = now.getTime() - (2 * PERIOD_DAYS[c.grain] + 1) * DAY_MS - c.settleMinutes * 60_000;
  return new Date(Math.min(usual, settled));
}

async function fetchOne(deps: AppDeps, source: Due, now: Date) {
  const c = await claim(deps, source, now);
  if (!c) return;
  const started = performance.now();
  try {
    const points = await withTimeout(deps.fetchSource(c.org, c.id, { from: windowStart(c, now), to: now }));
    await deps.db.asOrg(c.org, (tx) => store(tx, c, points, now));
  } catch (error) {
    // Only a SourceError's reason is safe to keep: anything else may quote a response or a secret (R57).
    if (!(error instanceof SourceError)) log.error('fetch failed', { orgId: c.org, sourceId: c.id, error });
    const reason = error instanceof SourceError ? error.reason : 'Fetch failed';
    const ended = new Date(now.getTime() + Math.round(performance.now() - started));
    await deps.db.asOrg(c.org, (tx) => fail(tx, c, reason, ended, now));
  }
}

// A paused or archived source keeps next_run_at null, even when that happened during the fetch.
async function store(tx: Tx, c: Claim, points: Point[], now: Date) {
  if (!(await stillOurs(tx, c))) return;
  if (points.length) await write(tx, c.metricId, points, now);
  await tx.query(
    `UPDATE metric_sources SET lease_until = NULL, last_success_at = $2, last_error = NULL, consecutive_failures = 0,
       next_run_at = CASE WHEN next_run_at IS NOT NULL THEN $3::timestamptz END
     WHERE id = $1`,
    [c.id, now, new Date(now.getTime() + c.cadence * 1000)],
  );
  await evaluateRules(tx, c.metricId, now);
}

async function write(tx: Tx, metricId: string, points: Point[], now: Date) {
  const times = points.map((p) => p.ts);
  // The last of two values for one timestamp wins.
  await tx.query(
    `INSERT INTO datapoints (org_id, metric_id, ts, value, created_at)
     SELECT DISTINCT ON (t.ts) app.current_org(), $1::uuid, t.ts, t.value, $4::timestamptz
     FROM unnest($2::timestamptz[], $3::float8[]) WITH ORDINALITY AS t(ts, value, n)
     ORDER BY t.ts, t.n DESC
     ON CONFLICT (metric_id, ts) DO UPDATE SET value = excluded.value, created_at = excluded.created_at`,
    [metricId, times, points.map((p) => p.value), now],
  );
  // The days just touched, in the metric's zone. One that retention may have started to delete keeps the rollup it has.
  await tx.query(
    `WITH touched AS (
       SELECT DISTINCT m.org_id, m.id, m.time_zone, date_trunc('day', t.ts, m.time_zone) AS start
       FROM metrics m, unnest($2::timestamptz[]) AS t(ts)
       WHERE m.id = $1
     )
     INSERT INTO rollups_daily (org_id, metric_id, day, avg, sum, last, min, max, count)
     SELECT t.org_id, t.id, (t.start AT TIME ZONE t.time_zone)::date, avg(d.value), sum(d.value),
       (array_agg(d.value ORDER BY d.ts DESC))[1], min(d.value), max(d.value), count(*)
     FROM touched t JOIN datapoints d ON d.metric_id = t.id AND d.ts >= t.start
       AND d.ts < ((t.start AT TIME ZONE t.time_zone) + interval '1 day') AT TIME ZONE t.time_zone
     GROUP BY t.org_id, t.id, t.time_zone, t.start
     ON CONFLICT (metric_id, day) DO UPDATE SET avg = excluded.avg, sum = excluded.sum, last = excluded.last,
       min = excluded.min, max = excluded.max, count = excluded.count
     WHERE rollups_daily.day::timestamp AT TIME ZONE (SELECT time_zone FROM metrics WHERE id = $1)
       >= $3::timestamptz - make_interval(days => $4)`,
    [metricId, times, now, RAW_RETENTION_DAYS],
  );
}

// The wait grows with each failure, so broken sources do not keep taking the slots from healthy ones.
async function fail(tx: Tx, c: Claim, reason: string, ended: Date, now: Date) {
  if (!(await stillOurs(tx, c))) return;
  const [row] = await tx.query<{ failures: number }>(
    `UPDATE metric_sources SET lease_until = NULL, last_error = $2, consecutive_failures = consecutive_failures + 1,
       next_run_at = CASE WHEN next_run_at IS NOT NULL THEN
         $3::timestamptz + make_interval(secs => greatest($4::int, least(consecutive_failures + 1, 10) * 60)) END
     WHERE id = $1 RETURNING consecutive_failures AS failures`,
    [c.id, reason, ended, Math.min(c.cadence, RETRY_SECONDS)],
  );
  if (row!.failures === FAILURES_BEFORE_NOTICE) await notifyFailing(tx, c.id, c.metricId, c.lastSuccessAt, now);
}

/** Judges the stale rules, which no new datapoint would ever set off. */
export async function runStaleTick(deps: AppDeps, now: Date): Promise<void> {
  // A paused or archived source has no next run. The platform role cannot see rules, so each organization looks.
  const orgs = await deps.db.asPlatform((tx) =>
    tx.query<{ org: string; metrics: string[] }>(
      `SELECT org_id AS org, array_agg(metric_id) AS metrics FROM metric_sources
       WHERE next_run_at IS NOT NULL GROUP BY org_id`,
    ),
  );
  for (const { org, metrics } of orgs) {
    try {
      const rows = await deps.db.asOrg(org, (tx) =>
        tx.query<{ id: string }>(
          `SELECT DISTINCT metric_id AS id FROM rules WHERE kind = 'stale' AND metric_id = ANY($1::uuid[])`,
          [metrics],
        ),
      );
      for (const { id } of rows) {
        await deps.db
          .asOrg(org, (tx) => evaluateRules(tx, id, now))
          .catch((error) => log.error('stale check failed', { orgId: org, metricId: id, error }));
      }
    } catch (error) {
      log.error('stale check failed', { orgId: org, error });
    }
  }
}
