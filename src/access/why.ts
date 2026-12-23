import type { Hono } from 'hono';
import { type Level, NotFound, reply } from '../contracts/access.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { Tx } from '../lib/db.ts';
import { asAdmin, signedIn, target } from './admin.ts';

type Reason = { via: string; level: Level; grantedBy: string | null; grantedAt: string };
type Explained = { metricId: string; name: string; level: Level; reasons: Reason[] };

/** Only in asOrg, after checking that the caller is this person or an admin. app.access decides; this adds the names. */
export async function explainAccess(tx: Tx, personId: string): Promise<Explained[]> {
  const rows = await tx.query<Omit<Explained, 'reasons'> & { via: string; grantedBy: string; at: Date }>(
    // The date is a day in the zone of the person whose access it is.
    `SELECT m.id AS "metricId", m.name, a.level, by.name AS "grantedBy", g.created_at AS at,
       CASE g.who_kind
         WHEN 'person' THEN 'granted by ' || by.name || ', ' || to_char(g.created_at AT TIME ZONE p.time_zone, 'FMDD Mon')
         WHEN 'group' THEN 'via ' || gr.name || ' group'
         ELSE 'via everyone'
       END || coalesce(', label ' || l.name, '') AS via
     FROM app.access($1) a
     JOIN persons p ON p.id = $1
     JOIN metrics m ON m.id = a.metric_id
     JOIN grants g ON g.id = a.grant_id
     JOIN LATERAL (SELECT coalesce(name, email) AS name FROM persons WHERE id = g.granted_by) by ON true
     LEFT JOIN groups gr ON gr.id = g.group_id
     LEFT JOIN labels l ON l.id = g.label_id
     ORDER BY m.name, m.id, a.level DESC, g.created_at, g.id`,
    [personId],
  );
  const metrics = new Map<string, Explained>();
  for (const { metricId, name, level, via, grantedBy, at } of rows) {
    // The first row of a metric has its highest level.
    if (!metrics.has(metricId)) metrics.set(metricId, { metricId, name, level, reasons: [] });
    metrics.get(metricId)!.reasons.push({ via, level, grantedBy, grantedAt: at.toISOString() });
  }
  return [...metrics.values()];
}

export function whyRoutes(app: Hono, deps: AppDeps) {
  const requirePerson = signedIn(deps);

  app.get('/api/me/access', requirePerson, async (c) =>
    reply(c, 'GET /api/me/access', { metrics: await deps.db.asOrg(c.var.orgId, (tx) => explainAccess(tx, c.var.personId)) }),
  );

  app.get('/api/admin/people/:id/access', requirePerson, async (c) => {
    const metrics = await asAdmin(deps, c, async (tx) => {
      const [person] = await tx.query<{ id: string }>("SELECT id FROM persons WHERE id = $1 AND status <> 'removed'", [target(c)]);
      if (!person) throw new NotFound();
      return explainAccess(tx, person.id);
    });
    return reply(c, 'GET /api/admin/people/:id/access', { metrics });
  });
}
