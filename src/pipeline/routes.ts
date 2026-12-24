// The metric routes. Reads run as the person; writes run for the organization, after their level is checked.
import { type Context, Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { z } from 'zod';
import {
  ApiError,
  audit,
  changeOwners,
  type Level,
  limitWait,
  NotFound,
  parseRequest,
  reply,
  requireLevel,
  tooBusy,
} from '../contracts/access.ts';
import { api, pathId } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { PersonVars } from '../contracts/session.ts';
import type { Tx } from '../lib/db.ts';
import { resolvePeriod } from '../metrics/periods.ts';
import { findMetrics, getMetric, getSeries, markEarly } from '../metrics/query.ts';
import { figures, isMine, type Listed, listMetrics, statuses } from './render.ts';

type Ctx = Context<{ Variables: PersonVars }>;
type RuleInput = z.infer<(typeof api)['PATCH /api/metrics/:id/rules/:ruleId']['request']>;

/** A path id; anything else looks like a thing that is not there. */
function param(c: Ctx, name: string): string {
  const id = pathId.safeParse(c.req.param(name));
  if (!id.success) throw new NotFound();
  return id.data;
}

const rawBody = (c: Ctx): Promise<unknown> => c.req.json().catch(() => undefined);

const listed = (m: Listed) => {
  const { id, slug, name, unit, grain, rollup, timeZone, description, level, followed, labels } = m;
  return { id, slug, name, unit, grain, rollup, timeZone, description, level, followed, labels };
};

/** Each metric with what it shows now: the last finished day or week, or the last 24 hours. */
async function withFigures(tx: Tx, metrics: Listed[]) {
  const name = (m: Listed) => (m.grain === 'week' ? 'last-week' : m.grain === 'day' ? 'yesterday' : 'last-24h');
  return (await figures(tx, metrics, name, new Date())).map((f) => ({
    current: {
      ...listed(f.m),
      periodLabel: markEarly(f.period.label, f.early),
      value: f.value,
      deltaPct: f.deltaPct,
      lastSuccessAt: f.lastSuccessAt,
      pausedReason: f.pausedReason,
    },
    spark: f.spark,
  }));
}

/** The newest alerts among the rules this person can see: of these metrics, and of their own rules on any. */
function alerts(tx: Tx, metricIds: string[], firingOnly: boolean) {
  return tx.query(
    `SELECT a.id, m.id AS "metricId", m.name AS "metricName", r.kind, a.state, a.fired_at AS "firedAt",
       a.resolved_at AS "resolvedAt", a.value, m.unit,
       a.op, a.threshold, a.stale_minutes AS "staleMinutes"
     FROM alerts a JOIN rules r ON r.id = a.rule_id JOIN metrics m ON m.id = r.metric_id
     WHERE (m.id = ANY($1::uuid[]) OR (r.person_id = app.current_person() AND $2))
       AND (a.state = 'firing' OR NOT $2)
     ORDER BY a.fired_at DESC, a.id LIMIT 50`,
    [metricIds, firingOnly],
  );
}

const people = (tx: Tx, ids: string[]) =>
  tx.query('SELECT id, name, email FROM persons WHERE id = ANY($1::uuid[]) ORDER BY email', [ids]);

const ownerIds = async (tx: Tx, metricId: string) =>
  (await tx.query<{ id: string }>('SELECT o AS id FROM app.metric_owners($1) o', [metricId])).map((r) => r.id);

const RULE = `id, kind, op, threshold, for_minutes AS "forMinutes", stale_minutes AS "staleMinutes",
  person_id IS NOT NULL AS personal`;
type RuleRow = {
  id: string;
  kind: 'threshold' | 'stale';
  op: string;
  threshold: number;
  forMinutes: number;
  staleMinutes: number;
  personal: boolean;
};
const rule = ({ id, kind, op, threshold, forMinutes, staleMinutes, personal }: RuleRow) =>
  kind === 'stale' ? { id, kind, staleMinutes, personal } : { id, kind, op, threshold, forMinutes, personal };

/** The column values of a rule; $-order: kind, op, threshold, for_minutes, stale_minutes. */
const columns = (r: RuleInput) =>
  r.kind === 'stale'
    ? [r.kind, null, null, 0, r.staleMinutes]
    : [r.kind, r.op, r.threshold, r.forMinutes, null];

export function routes(deps: AppDeps): Hono {
  const app = new Hono();
  // Looked up per request: an app may be built before there is a session.
  const signedIn = createMiddleware<{ Variables: PersonVars }>((c, next) => deps.session.requirePerson(c, next));

  /**
   * A change to one metric. Its row is locked first, so that rules, owners and the grain cannot change under each
   * other; then the level is checked. With `min` 0 it is left to `fn`.
   */
  const change = <T>(c: Ctx, min: Level, fn: (tx: Tx, metric: { id: string; name: string; grain: string }) => Promise<T>) => {
    const id = param(c, 'id');
    return deps.db
      .asOrg(c.get('orgId'), async (tx) => {
        await limitWait(tx);
        const [metric] = await tx.query<{ name: string; grain: string }>(
          // NO KEY: a fetch storing points need not wait for this.
          'SELECT name, grain FROM metrics WHERE id = $1 FOR NO KEY UPDATE',
          [id],
        );
        if (min) await requireLevel(tx, c.get('personId'), id, min);
        return fn(tx, { id, ...metric! });
      })
      .catch(tooBusy);
  };

  const audited = (tx: Tx, c: Ctx, metric: { id: string; name: string }, detail: object) =>
    audit(tx, c.get('personId'), 'metric.update', metric.id, { name: metric.name, ...detail });

  /** The metric as the person sees it, or 404. */
  async function visible(tx: Tx, id: string): Promise<Listed> {
    const metric = (await listMetrics(tx)).find((m) => m.id === id);
    if (!metric) throw new NotFound();
    return metric;
  }

  app.get('/api/home', signedIn, async (c) => {
    const data = await deps.db.asPerson(c.get('personId'), async (tx) => {
      const mine = (await listMetrics(tx)).filter(isMine);
      const metrics = (await withFigures(tx, mine)).map(({ current, spark }) => ({ ...current, spark }));
      return { alerts: await alerts(tx, mine.map((m) => m.id), true), metrics };
    });
    return reply(c, 'GET /api/home', data);
  });

  app.get('/api/metrics', signedIn, async (c) => {
    const { q, labelId } = parseRequest(api['GET /api/metrics'].request, c.req.query());
    const metrics = await deps.db.asPerson(c.get('personId'), async (tx) => {
      const found = q ? new Set((await findMetrics(tx, q)).map((m) => m.id)) : null;
      return (await listMetrics(tx))
        .filter((m) => (!found || found.has(m.id)) && (!labelId || m.labels.some((l) => l.id === labelId)))
        .map(listed);
    });
    return reply(c, 'GET /api/metrics', { metrics });
  });

  app.get('/api/metrics/:id', signedIn, async (c) => {
    const id = param(c, 'id');
    // Before the slow reads: a longer wait for the 404 would tell a hidden metric from an invented one.
    if (!(await deps.db.asPerson(c.get('personId'), (tx) => getMetric(tx, id)))) throw new NotFound();
    // Other people's names need the organization's view. Read first: what the person may see is checked last.
    const { owners, followers } = await deps.db.asOrg(c.get('orgId'), async (tx) => {
      const following = await tx.query<{ id: string }>(
        // Not app.effective_level: called once per row, it would plan app.access anew each time.
        `SELECT DISTINCT s.person_id AS id FROM subscriptions s JOIN persons p ON p.id = s.person_id
           CROSS JOIN LATERAL app.access(p.id, $1) a
         WHERE s.metric_id = $1 AND p.status = 'active'`,
        [id],
      );
      return { owners: await people(tx, await ownerIds(tx, id)), followers: await people(tx, following.map((f) => f.id)) };
    });
    const seen = await deps.db.asPerson(c.get('personId'), async (tx) => {
      const m = await visible(tx, id);
      const [figure] = await withFigures(tx, [m]);
      if (!figure) throw new NotFound();
      const fired = await alerts(tx, [id], false);
      // Each query looks again: had the access ended between two of them, a part would be missing without a word.
      if (!(await getMetric(tx, id))) throw new NotFound();
      return { metric: { ...figure.current, synonyms: m.synonyms, sourceUrl: m.sourceUrl }, alerts: fired };
    });
    return reply(c, 'GET /api/metrics/:id', { ...seen, owners, followers: seen.metric.level < 3 ? null : followers });
  });

  app.get('/api/metrics/:id/series', signedIn, async (c) => {
    const id = param(c, 'id');
    const data = await deps.db.asPerson(c.get('personId'), async (tx) => {
      const metric = await getMetric(tx, id);
      if (!metric) throw new NotFound();
      const query = parseRequest(api['GET /api/metrics/:id/series'].request, c.req.query());
      // Days are the metric's own (R88).
      const now = new Date();
      const period = resolvePeriod(query.period, metric.timeZone, now);
      const [status] = await statuses(tx, [{ id, until: period.to }], now);
      const points = await getSeries(tx, id, period, query.granularity, now);
      // Each query looks again, so the access can end between two of them. After the last one it would look like no data.
      if (!status || !points || !(await getMetric(tx, id))) throw new NotFound();
      return { period: { ...period, label: markEarly(period.label, status.early) }, points };
    });
    return reply(c, 'GET /api/metrics/:id/series', data);
  });

  app.put('/api/metrics/:id/follow', signedIn, async (c) => {
    await change(c, 1, (tx, m) =>
      tx.query(
        `INSERT INTO subscriptions (org_id, person_id, metric_id) VALUES (app.current_org(), $1, $2)
         ON CONFLICT (person_id, metric_id) DO NOTHING`,
        [c.get('personId'), m.id],
      ),
    );
    return reply(c, 'PUT /api/metrics/:id/follow', {});
  });

  app.delete('/api/metrics/:id/follow', signedIn, async (c) => {
    await change(c, 1, (tx, m) =>
      tx.query('DELETE FROM subscriptions WHERE person_id = $1 AND metric_id = $2', [c.get('personId'), m.id]),
    );
    return reply(c, 'DELETE /api/metrics/:id/follow', {});
  });

  app.get('/api/metrics/:id/rules', signedIn, async (c) => {
    const id = param(c, 'id');
    const rows = await deps.db.asPerson(c.get('personId'), async (tx) => {
      if (!(await getMetric(tx, id))) throw new NotFound();
      return tx.query<RuleRow>(`SELECT ${RULE} FROM rules WHERE metric_id = $1 ORDER BY created_at, id`, [id]);
    });
    return reply(c, 'GET /api/metrics/:id/rules', { rules: rows.map(rule) });
  });

  /** The database does not check this: "for N minutes" means nothing for a whole day or week (R57). */
  function checkGrain(grain: string, input: RuleInput) {
    if (grain !== 'instant' && input.kind === 'threshold' && input.forMinutes > 0) {
      throw new ApiError('invalid', 'A day or week metric cannot have "for N minutes"');
    }
  }

  app.post('/api/metrics/:id/rules', signedIn, async (c) => {
    const body = await rawBody(c);
    const created = await change(c, 1, async (tx, m) => {
      const { personal, ...input } = parseRequest(api['POST /api/metrics/:id/rules'].request, body);
      await requireLevel(tx, c.get('personId'), m.id, personal ? 2 : 3);
      checkGrain(m.grain, input);
      const [row] = await tx.query<RuleRow>(
        `INSERT INTO rules (org_id, metric_id, person_id, kind, op, threshold, for_minutes, stale_minutes)
         VALUES (app.current_org(), $1, $2, $3, $4, $5, $6, $7) RETURNING ${RULE}`,
        [m.id, personal ? c.get('personId') : null, ...columns(input)],
      );
      if (!personal) await audited(tx, c, m, { rule: row!.id, added: input });
      return row!;
    });
    return reply(c, 'POST /api/metrics/:id/rules', { rule: rule(created) });
  });

  /** A rule of this metric that is the person's own or a default one, with the level it takes to change it. */
  async function ownRule(tx: Tx, c: Ctx, metricId: string) {
    const [row] = await tx.query<{ id: string; personal: boolean }>(
      `SELECT id, person_id IS NOT NULL AS personal FROM rules
       WHERE id = $1 AND metric_id = $2 AND (person_id IS NULL OR person_id = $3)`,
      [param(c, 'ruleId'), metricId, c.get('personId')],
    );
    if (!row) throw new NotFound();
    await requireLevel(tx, c.get('personId'), metricId, row.personal ? 2 : 3);
    return row;
  }

  app.patch('/api/metrics/:id/rules/:ruleId', signedIn, async (c) => {
    const body = await rawBody(c);
    const changed = await change(c, 1, async (tx, m) => {
      const found = await ownRule(tx, c, m.id);
      const input = parseRequest(api['PATCH /api/metrics/:id/rules/:ruleId'].request, body);
      checkGrain(m.grain, input);
      const [row] = await tx.query<RuleRow>(
        `UPDATE rules SET kind = $2, op = $3, threshold = $4, for_minutes = $5, stale_minutes = $6
         WHERE id = $1 RETURNING ${RULE}`,
        [found.id, ...columns(input)],
      );
      if (!found.personal) await audited(tx, c, m, { rule: found.id, changed: input });
      return row!;
    });
    return reply(c, 'PATCH /api/metrics/:id/rules/:ruleId', { rule: rule(changed) });
  });

  app.delete('/api/metrics/:id/rules/:ruleId', signedIn, async (c) => {
    await change(c, 0, async (tx, m) => {
      // One's own alert may go whatever access is left (R109).
      const mine = await tx.query('DELETE FROM rules WHERE id = $1 AND metric_id = $2 AND person_id = $3 RETURNING id', [
        param(c, 'ruleId'),
        m.id,
        c.get('personId'),
      ]);
      if (mine.length) return;
      await requireLevel(tx, c.get('personId'), m.id, 1);
      const found = await ownRule(tx, c, m.id);
      await tx.query('DELETE FROM rules WHERE id = $1', [found.id]);
      await audited(tx, c, m, { rule: found.id, removed: true });
    });
    return reply(c, 'DELETE /api/metrics/:id/rules/:ruleId', {});
  });

  app.patch('/api/metrics/:id', signedIn, async (c) => {
    const body = await rawBody(c);
    const changed = await change(c, 3, async (tx, m) => {
      const input = parseRequest(api['PATCH /api/metrics/:id'].request, body);
      const changes = Object.keys(input).length > 0;
      const [row] = await tx.query(
        `UPDATE metrics SET description = coalesce($2, description), synonyms = coalesce($3, synonyms)
         WHERE id = $1 RETURNING description, synonyms`,
        [m.id, input.description ?? null, input.synonyms ?? null],
      );
      if (changes) await audited(tx, c, m, input);
      return row;
    });
    return reply(c, 'PATCH /api/metrics/:id', changed);
  });

  app.get('/api/metrics/:id/owner-candidates', signedIn, async (c) => {
    const found = await change(c, 3, async (tx, m) => {
      const rows = await tx.query<{ id: string }>(`SELECT id FROM persons WHERE status = 'active'`);
      const owners = new Set(await ownerIds(tx, m.id));
      return people(tx, rows.map((r) => r.id).filter((id) => !owners.has(id)));
    });
    return reply(c, 'GET /api/metrics/:id/owner-candidates', { people: found });
  });

  // An invited person can be made owner; messages reach them once they are active.
  app.put('/api/metrics/:id/owners/:personId', signedIn, async (c) => {
    await change(c, 3, async (tx, m) => {
      const personId = param(c, 'personId');
      const [person] = await tx.query(`SELECT 1 FROM persons WHERE id = $1 AND status <> 'removed' FOR SHARE`, [
        personId,
      ]);
      if (!person) throw new NotFound();
      await changeOwners(tx, c.get('personId'), m.id, [personId], []);
    });
    return reply(c, 'PUT /api/metrics/:id/owners/:personId', {});
  });

  // Only the direct personal Own grant: ownership through a group or a label is the admin's to change.
  app.delete('/api/metrics/:id/owners/:personId', signedIn, async (c) => {
    await change(c, 3, (tx, m) => changeOwners(tx, c.get('personId'), m.id, [], [param(c, 'personId')]));
    return reply(c, 'DELETE /api/metrics/:id/owners/:personId', {});
  });

  return app;
}
