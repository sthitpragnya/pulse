// Admin routes. None returns a stored credential or a stored metric value.
import { randomUUID } from 'node:crypto';
import { type Context, Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { z } from 'zod';
import { ApiError, audit, NotFound, parseBody, reply, requireAdmin } from '../contracts/access.ts';
import { api, pathId } from '../contracts/api.ts';
import { SourceError, type Connector, type Grain } from '../contracts/connector.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { PersonVars } from '../contracts/session.ts';
import type { Tx } from '../lib/db.ts';
import { canonicalTimeZone, instant, resolvePeriod, wall } from '../metrics/periods.ts';
import { mask } from './generic.ts';
import {
  connectorCtx,
  connectors,
  fetchPoints,
  openCredentials,
  periodStart,
  readBack,
  sealCredentials,
  secretKeys,
  testConnection,
  type StoredConnection,
} from './registry.ts';

type C = Context<{ Variables: PersonVars }>;
type Connection = {
  id: string;
  kind: string;
  name: string;
  status: string;
  statusReason: string | null;
  createdAt: Date;
  credentials: Buffer | null;
};
type MetricInput = z.infer<(typeof api)['PATCH /api/admin/metrics/:id']['request']>;
type Rule = NonNullable<MetricInput['rules']>[number];

const invalid = (message?: string) => new ApiError('invalid', message);

const WAITING = 'A day or week metric cannot have a rule that waits for minutes';
const MAX_PREVIEWS = 3;
// shortcut: counted in this process; count in the database once there is more than one web server.
const previews = new Map<string, number>();

const CONNECTION = `SELECT id, kind, name, status, status_reason AS "statusReason", created_at AS "createdAt",
  credentials_encrypted AS credentials FROM connections`;

/** An unknown id, a malformed one and another organization's all answer the same. */
async function findConnection(tx: Tx, id: string, lock = false): Promise<Connection> {
  if (!pathId.safeParse(id).success) throw new NotFound();
  const [row] = await tx.query<Connection>(
    lock ? `${CONNECTION} WHERE id = $1 FOR UPDATE` : `${CONNECTION} WHERE id = $1`,
    [id],
  );
  if (!row) throw new NotFound();
  return row;
}

function live(connection: Connection): Connection & StoredConnection {
  if (!connection.credentials) throw new ApiError('conflict', 'This connection was removed');
  return connection as Connection & StoredConnection;
}

function connectorOf(kind: string): Connector {
  const connector = connectors.get(kind);
  if (!connector) throw invalid('Unknown connector');
  return connector;
}

function parsed<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input);
  // A rule about the whole input has its own words, which are ours and safe to show.
  if (!result.success) throw invalid(result.error.issues.find((i) => i.code === 'custom' && !i.path.length)?.message ?? message);
  return result.data;
}

function connectionView(orgId: string, c: Connection) {
  const { credentials, ...view } = c;
  const keys = credentials
    ? secretKeys(connectors.get(c.kind), openCredentials(orgId, { id: c.id, credentials }))
    : [];
  return { ...view, fields: keys.map((key) => ({ key, masked: '••••' })) };
}

const ADMIN_METRIC = `SELECT m.id, m.slug, m.name, m.description, m.unit, m.grain, m.rollup, m.time_zone AS "timeZone",
  m.settle_minutes AS "settleMinutes", m.synonyms, m.source_url AS "sourceUrl", m.archived_at AS "archivedAt",
  (SELECT coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'restricted', l.restricted) ORDER BY l.name), '[]')
   FROM metric_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.metric_id = m.id) AS labels,
  (SELECT coalesce(jsonb_agg(CASE r.kind
     WHEN 'threshold' THEN jsonb_build_object('id', r.id, 'kind', r.kind, 'op', r.op, 'threshold', r.threshold,
       'forMinutes', r.for_minutes, 'personal', false)
     ELSE jsonb_build_object('id', r.id, 'kind', r.kind, 'staleMinutes', r.stale_minutes, 'personal', false)
     END ORDER BY r.created_at, r.id), '[]')
   FROM rules r WHERE r.metric_id = m.id AND r.person_id IS NULL) AS rules,
  s.connection_id AS "connectionId", s.cadence_seconds AS "cadenceSeconds", s.last_success_at AS "lastSuccessAt",
  s.last_error AS "lastError", s.paused_reason AS "pausedReason", s.config,
  ARRAY(SELECT g.person_id FROM grants g WHERE g.metric_id = m.id AND g.who_kind = 'person' AND g.level = 3
    ORDER BY g.person_id) AS "ownerIds"
  FROM metrics m LEFT JOIN metric_sources s ON s.metric_id = m.id`;

const adminMetric = async (tx: Tx, id: string) => (await tx.query(`${ADMIN_METRIC} WHERE m.id = $1`, [id]))[0];

async function setLabels(tx: Tx, orgId: string, metricId: string, labelIds: string[]) {
  const [found] = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM labels WHERE id = ANY($1::uuid[])', [
    labelIds,
  ]);
  if (found!.n !== new Set(labelIds).size) throw invalid('Unknown label');
  await tx.query('DELETE FROM metric_labels WHERE metric_id = $1 AND label_id <> ALL($2::uuid[])', [metricId, labelIds]);
  await tx.query(
    `INSERT INTO metric_labels (org_id, metric_id, label_id) SELECT $1, $2, id FROM labels WHERE id = ANY($3::uuid[])
     ON CONFLICT DO NOTHING`,
    [orgId, metricId, labelIds],
  );
}

/** Makes the direct personal Own grants match `ownerIds` (R35). Group and label grants are never touched. */
async function setOwners(tx: Tx, orgId: string, personId: string, metricId: string, ownerIds: string[]) {
  const now = await tx.query<{ id: string }>(
    `SELECT person_id AS id FROM grants WHERE metric_id = $1 AND who_kind = 'person' AND level = 3`,
    [metricId],
  );
  const had = new Set(now.map((r) => r.id));
  const wanted = new Set(ownerIds.map((id) => id.toLowerCase()));
  const added = [...wanted].filter((id) => !had.has(id));
  const removed = [...had].filter((id) => !wanted.has(id));
  const [found] = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM persons WHERE id = ANY($1::uuid[]) AND status <> 'removed'`,
    [added],
  );
  if (found!.n !== added.length) throw invalid('Unknown person');
  await tx.query(
    `INSERT INTO grants (org_id, who_kind, person_id, metric_id, level, granted_by)
     SELECT $1, 'person', id, $2, 3, $3 FROM persons WHERE id = ANY($4::uuid[])`,
    [orgId, metricId, personId, added],
  );
  await tx.query(
    `DELETE FROM grants WHERE metric_id = $1 AND who_kind = 'person' AND level = 3 AND person_id = ANY($2::uuid[])`,
    [metricId, removed],
  );
  return { added, removed, ...(added.includes(personId) && { self_grant: true }) };
}

const ruleValues = (r: Rule) =>
  r.kind === 'threshold' ? [r.kind, r.op, r.threshold, r.forMinutes, null] : [r.kind, null, null, 0, r.staleMinutes];

/** Makes the default rules match: an id is updated in place, keeping its alerts; personal rules are not touched. */
async function setRules(tx: Tx, orgId: string, metricId: string, rules: Rule[]) {
  const now = await tx.query<{ id: string }>(
    'SELECT id FROM rules WHERE metric_id = $1 AND person_id IS NULL FOR UPDATE',
    [metricId],
  );
  const left = new Set(now.map((r) => r.id));
  for (const rule of rules) {
    if (!rule.id) {
      await tx.query(
        `INSERT INTO rules (org_id, metric_id, kind, op, threshold, for_minutes, stale_minutes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [orgId, metricId, ...ruleValues(rule)],
      );
      continue;
    }
    if (!left.delete(rule.id.toLowerCase())) throw new NotFound();
    await tx.query(
      'UPDATE rules SET kind = $2, op = $3, threshold = $4, for_minutes = $5, stale_minutes = $6 WHERE id = $1',
      [rule.id, ...ruleValues(rule)],
    );
  }
  await tx.query('DELETE FROM rules WHERE id = ANY($1::uuid[])', [[...left]]);
}

/** A day or week total is judged once, when finished, so waiting "for N minutes" means nothing there (R57). */
function refuseWaiting(grain: string, rules: { kind: string; forMinutes?: number }[]) {
  if (grain !== 'instant' && rules.some((r) => r.forMinutes)) throw invalid(WAITING);
}

/** A generic day or week number needs the tool's own time for it; the current state is an instant metric (R67). */
function requireTimePath(grain: string, kind: string, config: unknown) {
  if (grain !== 'instant' && kind === 'generic' && !(config as { timestampPath?: string }).timestampPath)
    throw invalid(
      'A day or week metric needs a timestamp path. For a number that is only the current state, use a moment-by-moment metric.',
    );
}

function requireGrain(kind: string, grain: string) {
  const { displayName, grains } = connectorOf(kind);
  if (grains && !(grains as string[]).includes(grain))
    throw invalid(`${displayName} metrics are ${grains.join(' or ')} metrics only`);
}

/** Google Analytics counts tokens per hour and property: faster than this and the quota runs out. */
function requireCadence(kind: string, seconds: number) {
  if (kind === 'ga4' && seconds < 900) throw invalid('Google Analytics metrics are fetched every 15 minutes or more');
}

/** Never a silent UTC for a day or week metric whose connector cannot tell its own zone (R74). */
function requireZone(grain: string, zone: string | undefined) {
  if (grain !== 'instant' && !zone) throw invalid('Choose the time zone of the days in this tool');
}

const ZONE_WAIT_MS = 10_000;

/** A connector's own answer for the source's zone, within 10 seconds. Fails with a reason safe to show. */
async function ownZone(deps: AppDeps, orgId: string, c: StoredConnection): Promise<string | undefined> {
  const connector = connectorOf(c.kind);
  const late = new Promise<never>((_, reject) =>
    AbortSignal.timeout(ZONE_WAIT_MS).addEventListener('abort', () =>
      reject(new SourceError('The tool took too long to answer')),
    ),
  );
  late.catch(() => {}); // nobody may be waiting when it fails
  let secrets: string[] = [];
  try {
    const creds = openCredentials(orgId, c);
    secrets = Object.values(creds).filter((v) => typeof v === 'string');
    const zone = canonicalTimeZone(await Promise.race([connector.timeZone!(connectorCtx(deps.env), creds), late]));
    if (!zone) throw new SourceError('The tool names an unknown time zone');
    return zone;
  } catch (error) {
    // As for a fetch, only a SourceError's words may be shown.
    throw new SourceError(error instanceof SourceError ? mask(error.message, secrets) : 'The tool could not be asked');
  }
}

/**
 * The zone of the source's days. A connector that knows its own decides it, and another one asked for is refused
 * (R92); otherwise it is what was asked for, or undefined. `unchecked` hears why a connector could not be asked;
 * without it that is `invalid`.
 */
async function sourceTimeZone(
  deps: AppDeps,
  orgId: string,
  c: StoredConnection,
  asked?: string,
  unchecked?: (reason: string) => void,
) {
  const wanted = asked === undefined ? undefined : canonicalTimeZone(asked);
  if (wanted === null) throw invalid('Unknown time zone');
  if (!connectorOf(c.kind).timeZone) return wanted;
  let own: string;
  try {
    own = (await ownZone(deps, orgId, c))!;
  } catch (error) {
    const { reason } = error as SourceError;
    if (!unchecked) throw invalid(`Could not read the time zone from the tool: ${reason}`);
    unchecked(reason);
    return undefined;
  }
  if (wanted && wanted !== own) throw invalid(otherZone(own));
  return own;
}

const otherZone = (own: string) => `The days of this source are in ${own}: leave the time zone out`;

const DAY_MS = 86_400_000;

/**
 * What a change of zone does to a day or week metric's points (R94). If every one stands at the start of a local day,
 * each goes to the start of the same date in the new zone; otherwise they are real moments and stay. Then those of the
 * last days, moved or not, are deleted with their daily totals, for the next fetch to read again.
 */
async function rezone(tx: Tx, metricId: string, from: string, to: string, grain: Grain, settleMinutes: number) {
  const rows = await tx.query<{ ts: Date; value: number; read: Date }>(
    'SELECT ts, value, created_at AS read FROM datapoints WHERE metric_id = $1 ORDER BY ts',
    [metricId],
  );
  // The local date, and `instant()` as the connectors use it, so a day that has no midnight comes out the same.
  const dateOf = (ts: Date, zone: string) => Math.floor(wall(ts.getTime(), zone) / DAY_MS) * DAY_MS;
  const dayStarts = rows.every((r) => r.ts.getTime() === instant(dateOf(r.ts, from), from));
  const since = periodStart(readBack(new Date(), grain, settleMinutes), grain, to);
  const kept: { ts: Date; value: number; read: Date }[] = [];
  const gone = new Set<string>();
  for (const r of rows) {
    const ts = dayStarts ? new Date(instant(dateOf(r.ts, from), to)) : r.ts;
    // Either time: a midnight that was a real moment comes back from the tool where it was, not where it moved.
    if (ts >= since || r.ts >= since) gone.add(new Date(dateOf(r.ts, from)).toISOString().slice(0, 10));
    else kept.push({ ...r, ts });
  }
  await tx.query('DELETE FROM datapoints WHERE metric_id = $1', [metricId]);
  await tx.query(
    `INSERT INTO datapoints (org_id, metric_id, ts, value, created_at)
     SELECT DISTINCT ON (t.ts) app.current_org(), $1::uuid, t.ts, t.value, t.read
     FROM unnest($2::timestamptz[], $3::float8[], $4::timestamptz[]) WITH ORDINALITY AS t(ts, value, read, n)
     ORDER BY t.ts, t.n DESC`,
    [metricId, kept.map((r) => r.ts), kept.map((r) => r.value), kept.map((r) => r.read)],
  );
  await tx.query(
    `DELETE FROM rollups_daily WHERE metric_id = $1
       AND (day >= ($2::timestamptz AT TIME ZONE $3)::date OR day = ANY($4::date[]))`,
    [metricId, since, to, [...gone]],
  );
}

export function routes(deps: AppDeps): Hono {
  const app = new Hono();
  // Looked up per request: the app can be built with only the deps its caller needs.
  const requirePerson: typeof deps.session.requirePerson = (c, next) => deps.session.requirePerson(c, next);

  /** One transaction in the signed-in admin's organization. */
  const asAdmin = async <T>(c: C, fn: (tx: Tx) => Promise<T>): Promise<T> => {
    try {
      return await deps.db.asOrg(c.var.orgId, async (tx) => {
        await requireAdmin(tx, c.var.personId);
        return fn(tx);
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '23505') throw new ApiError('conflict'); // another request took the name or grant first
      if (code === '22003') throw invalid('A number is too large');
      throw error;
    }
  };
  // Before the body is read, so that others learn nothing but `forbidden`.
  const adminOnly = createMiddleware<{ Variables: PersonVars }>(async (c, next) => {
    await asAdmin(c, async () => {});
    await next();
  });

  /** Tests outside any transaction, then stores the outcome unless the connection changed meanwhile. */
  async function test(c: C, connection: StoredConnection) {
    const result = await testConnection(deps.env, c.var.orgId, connection);
    await asAdmin(c, async (tx) => {
      const status = result.ok ? 'connected' : 'failing';
      // Not audited: a test changes nothing anyone set, and the audit list has no action for it (R58).
      await tx.query('UPDATE connections SET status = $2, status_reason = $3 WHERE id = $1 AND credentials_encrypted = $4', [
        connection.id,
        status,
        result.ok ? null : result.reason,
        connection.credentials,
      ]);
    });
    return result;
  }

  app.get('/api/admin/connectors', requirePerson, adminOnly, (c) =>
    reply(c, 'GET /api/admin/connectors', {
      connectors: [...connectors.values()].map(({ kind, displayName, credentialFields, metricTemplates }) => ({
        kind,
        displayName,
        credentialFields,
        metricTemplates,
      })),
    }),
  );

  app.get('/api/admin/connections', requirePerson, adminOnly, async (c) => {
    const rows = await asAdmin(c, (tx) => tx.query<Connection>(`${CONNECTION} ORDER BY created_at, id`));
    return reply(c, 'GET /api/admin/connections', { connections: rows.map((r) => connectionView(c.var.orgId, r)) });
  });

  app.post('/api/admin/connections', requirePerson, adminOnly, async (c) => {
    const input = await parseBody(c, api['POST /api/admin/connections'].request);
    const creds = parsed(connectorOf(input.kind).credentialsSchema, input.credentials, 'Check the credentials');
    const id = randomUUID();
    const sealed = sealCredentials(c.var.orgId, id, creds);
    await asAdmin(c, async (tx) => {
      await tx.query(
        'INSERT INTO connections (id, org_id, kind, name, credentials_encrypted) VALUES ($1, $2, $3, $4, $5)',
        [id, c.var.orgId, input.kind, input.name, sealed],
      );
      await audit(tx, c.var.personId, 'connection.create', id, { kind: input.kind, name: input.name });
    });
    await test(c, { id, kind: input.kind, credentials: sealed });
    const row = await asAdmin(c, (tx) => findConnection(tx, id));
    return reply(c, 'POST /api/admin/connections', { connection: connectionView(c.var.orgId, row) });
  });

  app.patch('/api/admin/connections/:id', requirePerson, adminOnly, async (c) => {
    const input = await parseBody(c, api['PATCH /api/admin/connections/:id'].request);
    const sealed = await asAdmin(c, async (tx) => {
      const before = live(await findConnection(tx, c.req.param('id'), true));
      let next: Buffer | undefined;
      if (input.credentials) {
        const schema = connectorOf(before.kind).credentialsSchema;
        next = sealCredentials(c.var.orgId, before.id, parsed(schema, input.credentials, 'Check the credentials'));
        await tx.query(
          `UPDATE connections SET credentials_encrypted = $2, status = 'untested', status_reason = NULL WHERE id = $1`,
          [before.id, next],
        );
      }
      if (input.name) await tx.query('UPDATE connections SET name = $2 WHERE id = $1', [before.id, input.name]);
      await audit(tx, c.var.personId, 'connection.update', before.id, {
        name: input.name ?? before.name,
        replacedCredentials: !!next,
      });
      return next && { id: before.id, kind: before.kind, credentials: next };
    });
    if (sealed) await test(c, sealed);
    const row = await asAdmin(c, (tx) => findConnection(tx, c.req.param('id')));
    return reply(c, 'PATCH /api/admin/connections/:id', { connection: connectionView(c.var.orgId, row) });
  });

  app.delete('/api/admin/connections/:id', requirePerson, adminOnly, async (c) => {
    await asAdmin(c, async (tx) => {
      const { id, name } = live(await findConnection(tx, c.req.param('id'), true));
      await tx.query(
        `UPDATE connections SET status = 'removed', status_reason = NULL, credentials_encrypted = NULL WHERE id = $1`,
        [id],
      );
      await tx.query(
        `UPDATE metric_sources SET paused_reason = 'Paused: connection removed', next_run_at = NULL
         WHERE connection_id = $1`,
        [id],
      );
      await audit(tx, c.var.personId, 'connection.remove', id, { name });
    });
    return reply(c, 'DELETE /api/admin/connections/:id', {});
  });

  app.post('/api/admin/connections/:id/test', requirePerson, adminOnly, async (c) => {
    await parseBody(c, api['POST /api/admin/connections/:id/test'].request);
    const connection = live(await asAdmin(c, (tx) => findConnection(tx, c.req.param('id'))));
    return reply(c, 'POST /api/admin/connections/:id/test', await test(c, connection));
  });

  app.post('/api/admin/preview', requirePerson, adminOnly, async (c) => {
    const input = await parseBody(c, api['POST /api/admin/preview'].request);
    const timeZone = input.timeZone === undefined ? 'UTC' : canonicalTimeZone(input.timeZone);
    if (!timeZone) throw invalid('Unknown time zone');
    const running = previews.get(c.var.orgId) ?? 0;
    if (running >= MAX_PREVIEWS) throw new ApiError('rate_limited', 'Wait for the previews that are still running');
    previews.set(c.var.orgId, running + 1);
    try {
      const { connection, config } = await asAdmin(c, async (tx) => {
        const connection = live(await findConnection(tx, input.connectionId));
        const connector = connectorOf(connection.kind);
        const config = parsed(connector.configSchema, input.config, 'These settings are for another connector');
        requireTimePath(input.grain, connection.kind, config);
        requireGrain(connection.kind, input.grain);
        if (!connector.timeZone) requireZone(input.grain, input.timeZone);
        // It reads live values, so it is on record before it runs. A config holds no secret and no value.
        await audit(tx, c.var.personId, 'metric.preview', connection.id, { name: connection.name, config });
        return { connection, config };
      });
      // A connector that knows its own zone is told none; only a zone that was sent is compared with it.
      const connector = connectorOf(connection.kind);
      if (connector.timeZone && input.timeZone !== undefined) {
        // A tool that cannot be asked says why in the preview itself.
        const own = await ownZone(deps, c.var.orgId, connection).catch(() => undefined);
        if (own !== undefined && own !== timeZone) throw invalid(otherZone(own));
      }
      const to = new Date();
      // The last full period and the one running; for an instant metric the last 24 hours, from a whole hour.
      const from =
        input.grain === 'instant'
          ? periodStart(new Date(to.getTime() - 86_400_000), 'instant', timeZone)
          : resolvePeriod(input.grain === 'week' ? 'last-week' : 'yesterday', timeZone, to).from;
      let sample: string | null = null;
      try {
        const window = { from, to, ...(!connector.timeZone && { timeZone }) };
        const points = await fetchPoints(deps.env, c.var.orgId, connection, config, window, (s) => (sample = s));
        return reply(c, 'POST /api/admin/preview', { ok: true, points, sample });
      } catch (error) {
        const reason = error instanceof SourceError ? error.reason : 'Fetch failed';
        return reply(c, 'POST /api/admin/preview', { ok: false, reason, sample });
      }
    } finally {
      const left = previews.get(c.var.orgId)! - 1;
      if (left) previews.set(c.var.orgId, left);
      else previews.delete(c.var.orgId);
    }
  });

  app.get('/api/admin/metrics', requirePerson, adminOnly, async (c) => {
    const metrics = await asAdmin(c, (tx) => tx.query(`${ADMIN_METRIC} ORDER BY m.name, m.id`));
    return reply(c, 'GET /api/admin/metrics', { metrics });
  });

  app.post('/api/admin/metrics', requirePerson, adminOnly, async (c) => {
    const input = await parseBody(c, api['POST /api/admin/metrics'].request);
    const connection = live(await asAdmin(c, (tx) => findConnection(tx, input.connectionId)));
    requireGrain(connection.kind, input.grain);
    const zone = await sourceTimeZone(deps, c.var.orgId, connection, input.timeZone);
    const metric = await asAdmin(c, async (tx) => {
      // Locked, so that it cannot be removed while the source is added.
      const { kind } = live(await findConnection(tx, input.connectionId, true));
      const config = parsed(connectorOf(kind).configSchema, input.config, 'These settings are for another connector');
      refuseWaiting(input.grain, input.rules ?? []);
      requireTimePath(input.grain, kind, config);
      requireGrain(kind, input.grain);
      requireCadence(kind, input.cadenceSeconds);
      requireZone(input.grain, zone);

      const base = input.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'metric';
      const taken = await tx.query<{ slug: string }>(
        `SELECT slug FROM metrics WHERE slug = $1 OR starts_with(slug, $1 || '-')`,
        [base],
      );
      const used = new Set(taken.map((r) => r.slug));
      let slug = base;
      for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;

      const id = randomUUID();
      await tx.query(
        `INSERT INTO metrics (id, org_id, slug, name, description, unit, grain, rollup, time_zone, settle_minutes,
           synonyms, source_url) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          id, c.var.orgId, slug, input.name, input.description ?? '', input.unit, input.grain, input.rollup,
          zone ?? 'UTC', input.settleMinutes ?? 0, input.synonyms ?? [], input.sourceUrl ?? null,
        ],
      );
      await setLabels(tx, c.var.orgId, id, input.labelIds ?? []);
      await tx.query(
        `INSERT INTO metric_sources (org_id, metric_id, connection_id, config, cadence_seconds)
         VALUES ($1, $2, $3, $4, $5)`,
        [c.var.orgId, id, input.connectionId, JSON.stringify(config), input.cadenceSeconds],
      );
      const owners = await setOwners(tx, c.var.orgId, c.var.personId, id, input.ownerIds ?? []);
      await setRules(tx, c.var.orgId, id, input.rules ?? []);
      await audit(tx, c.var.personId, 'metric.create', id, {
        name: input.name,
        connectionId: input.connectionId,
        labelIds: input.labelIds ?? [],
        ownerIds: owners.added,
        ...(owners.self_grant && { self_grant: true }),
      });
      return adminMetric(tx, id);
    });
    return reply(c, 'POST /api/admin/metrics', { metric });
  });

  app.patch('/api/admin/metrics/:id', requirePerson, adminOnly, async (c) => {
    const input = await parseBody(c, api['PATCH /api/admin/metrics/:id'].request);
    const id = c.req.param('id');
    if (!pathId.safeParse(id).success) throw new NotFound();

    // A connector that knows its zone is asked at every save, and a new connection or grain may need one. The call
    // stays outside the transaction.
    const now = await asAdmin(c, async (tx) => {
      const [now] = await tx.query<{ grain: string; timeZone: string; archived: boolean; connectionId: string | null }>(
        `SELECT m.grain, m.time_zone AS "timeZone", m.archived_at IS NOT NULL AS archived,
           s.connection_id AS "connectionId" FROM metrics m
         LEFT JOIN metric_sources s ON s.metric_id = m.id WHERE m.id = $1`,
        [id],
      );
      if (!now) throw new NotFound();
      const moved = !!input.connectionId && input.connectionId !== now.connectionId;
      const grain = input.grain ?? now.grain;
      const target = input.connectionId ?? now.connectionId;
      const found = target ? await findConnection(tx, target) : null;
      return { ...now, moved, grain, newGrain: grain !== now.grain, connection: moved ? live(found!) : found };
    });
    const asked = input.timeZone === undefined ? undefined : canonicalTimeZone(input.timeZone);
    if (asked === null) throw invalid('Unknown time zone');

    let zone = asked;
    let unchecked: string | undefined;
    const tells = !!(now.connection && connectors.get(now.connection.kind)?.timeZone);
    if (tells) {
      zone = undefined;
      const { credentials } = now.connection!;
      if (credentials && (now.moved || !now.archived || asked !== undefined)) {
        // A rename must not need the tool; a change that depends on its zone does.
        const needed = now.moved || now.newGrain || (asked !== undefined && asked !== now.timeZone);
        zone = await sourceTimeZone(
          deps,
          c.var.orgId,
          { ...now.connection!, credentials },
          input.timeZone,
          needed ? undefined : (reason) => (unchecked = reason),
        );
      } else if (asked !== undefined && asked !== now.timeZone) throw invalid(otherZone(now.timeZone));
    }
    const needsZone = !tells && now.grain !== 'instant' && (now.moved || now.newGrain);

    const metric = await asAdmin(c, async (tx) => {
      // Locks in the order connection removal and Pipeline's store() take them: connection, source row, metric row.
      const lockedConnection = input.connectionId ?? now.connectionId;
      const connection = lockedConnection ? await findConnection(tx, lockedConnection, true) : null;
      const [source] = await tx.query<{ connectionId: string; config: unknown; cadenceSeconds: number }>(
        `SELECT connection_id AS "connectionId", config, cadence_seconds AS "cadenceSeconds"
         FROM metric_sources WHERE metric_id = $1 FOR UPDATE`,
        [id],
      );
      const [before] = await tx.query<{ grain: string; timeZone: string; settle: number; archivedAt: Date | null }>(
        `SELECT grain, time_zone AS "timeZone", settle_minutes AS settle, archived_at AS "archivedAt"
         FROM metrics WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!before) throw new NotFound();
      // Another edit may have moved the metric meanwhile: what was locked and asked was then not its source's.
      if (!input.connectionId && (source?.connectionId ?? null) !== now.connectionId)
        throw new ApiError('conflict', 'The metric was changed meanwhile: save it again');

      const grain = input.grain ?? before.grain;
      refuseWaiting(grain, input.rules ?? []);
      if (input.grain && grain !== 'instant') {
        if (!input.rules) {
          const waiting = await tx.query(
            'SELECT FROM rules WHERE metric_id = $1 AND person_id IS NULL AND for_minutes > 0 LIMIT 1',
            [id],
          );
          if (waiting.length) throw invalid(WAITING);
        }
        // People's own rules stop waiting. The admin may not see them, so is told nothing (R77, R10).
        await tx.query('UPDATE rules SET for_minutes = 0 WHERE metric_id = $1 AND person_id IS NOT NULL', [id]);
      }

      // What a running fetch would bring is then out of date: without its lease, its result is dropped (R94).
      const rezoned = zone !== undefined && zone !== before.timeZone;
      const outdated =
        rezoned ||
        grain !== before.grain ||
        input.config !== undefined ||
        (!!input.connectionId && input.connectionId !== source?.connectionId);
      if (outdated) await tx.query('UPDATE metric_sources SET lease_until = NULL WHERE metric_id = $1', [id]);

      await tx.query(
        `UPDATE metrics SET name = coalesce($2, name), description = coalesce($3, description),
           unit = coalesce($4, unit), grain = coalesce($5, grain), rollup = coalesce($6, rollup),
           time_zone = coalesce($7, time_zone), settle_minutes = coalesce($8, settle_minutes),
           synonyms = coalesce($9, synonyms), source_url = CASE WHEN $10 THEN $11 ELSE source_url END
         WHERE id = $1`,
        [
          id, input.name, input.description, input.unit, input.grain, input.rollup, zone, input.settleMinutes,
          input.synonyms, input.sourceUrl !== undefined, input.sourceUrl,
        ],
      );
      if (input.labelIds) await setLabels(tx, c.var.orgId, id, input.labelIds);

      if (input.connectionId || input.config || input.cadenceSeconds) {
        const connectionId = input.connectionId ?? source?.connectionId;
        const cadence = input.cadenceSeconds ?? source?.cadenceSeconds;
        const given = input.config ?? source?.config;
        if (!connectionId || !cadence || !given) throw invalid('A source needs a connection, settings and a cadence');
        let config = given;
        const refetch = !!(input.connectionId || input.config);
        if (refetch) {
          const { kind } = live(connection!);
          config = parsed(connectorOf(kind).configSchema, given, 'These settings are for another connector');
        }
        // An archived metric never starts fetching again (R55).
        const restart = refetch && !before.archivedAt;
        await tx.query(
          `INSERT INTO metric_sources (org_id, metric_id, connection_id, config, cadence_seconds, next_run_at)
           VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() END)
           ON CONFLICT (metric_id) DO UPDATE SET connection_id = excluded.connection_id, config = excluded.config,
             cadence_seconds = excluded.cadence_seconds,
             next_run_at = CASE WHEN $6 THEN now() ELSE metric_sources.next_run_at END,
             paused_reason = CASE WHEN $6 THEN NULL ELSE metric_sources.paused_reason END,
             last_error = CASE WHEN $6 THEN NULL ELSE metric_sources.last_error END,
             consecutive_failures = CASE WHEN $6 THEN 0 ELSE metric_sources.consecutive_failures END`,
          [c.var.orgId, id, connectionId, JSON.stringify(config), cadence, restart],
        );
      }

      // Checked on what would be saved, so that a change of only the grain or only the settings is caught too.
      if (input.grain || input.config || input.connectionId || input.cadenceSeconds) {
        const [saved] = await tx.query<{ grain: string; kind: string; config: unknown; cadence: number }>(
          `SELECT m.grain, c.kind, s.config, s.cadence_seconds AS cadence FROM metrics m JOIN metric_sources s ON s.metric_id = m.id
           JOIN connections c ON c.id = s.connection_id WHERE m.id = $1`,
          [id],
        );
        if (saved) {
          requireGrain(saved.kind, saved.grain);
          if (input.grain || input.config || input.connectionId) requireTimePath(saved.grain, saved.kind, saved.config);
          if (input.cadenceSeconds || input.connectionId) requireCadence(saved.kind, saved.cadence);
        }
      }
      if (needsZone) requireZone(grain, zone);

      if (rezoned && before.grain !== 'instant' && grain !== 'instant')
        await rezone(tx, id, before.timeZone, zone!, grain as Grain, input.settleMinutes ?? before.settle);
      // Read again at once, unless it is paused or archived.
      if (outdated)
        await tx.query(
          `UPDATE metric_sources SET next_run_at = now(), last_error = NULL, consecutive_failures = 0
           WHERE metric_id = $1 AND paused_reason IS NULL AND $2`,
          [id, !before.archivedAt],
        );
      // Shown with the metric until a fetch succeeds, so that nobody takes the save for a check of the zone.
      if (unchecked)
        await tx.query('UPDATE metric_sources SET last_error = coalesce(last_error, $2) WHERE metric_id = $1', [
          id,
          `The time zone was not checked when this was saved: ${unchecked}`.slice(0, 200),
        ]);

      const owners = input.ownerIds && (await setOwners(tx, c.var.orgId, c.var.personId, id, input.ownerIds));
      if (input.rules) await setRules(tx, c.var.orgId, id, input.rules);
      const after = await adminMetric(tx, id);
      await audit(tx, c.var.personId, 'metric.update', id, {
        name: (after as { name: string }).name,
        fields: Object.keys(input),
        ...(input.labelIds && { labelIds: input.labelIds }),
        ...(input.connectionId && { connectionId: input.connectionId }),
        ...(rezoned && { timeZone: zone }),
        ...owners,
      });
      return after;
    });
    return reply(c, 'PATCH /api/admin/metrics/:id', { metric });
  });

  app.delete('/api/admin/metrics/:id', requirePerson, adminOnly, async (c) => {
    const id = c.req.param('id');
    await asAdmin(c, async (tx) => {
      if (!pathId.safeParse(id).success) throw new NotFound();
      // The source row first: the order in which a save locks them.
      await tx.query('UPDATE metric_sources SET next_run_at = NULL WHERE metric_id = $1', [id]);
      const archived = await tx.query<{ name: string }>(
        'UPDATE metrics SET archived_at = coalesce(archived_at, now()) WHERE id = $1 RETURNING name',
        [id],
      );
      if (!archived.length) throw new NotFound();
      await audit(tx, c.var.personId, 'metric.archive', id, { name: archived[0]!.name });
    });
    return reply(c, 'DELETE /api/admin/metrics/:id', {});
  });

  return app;
}
