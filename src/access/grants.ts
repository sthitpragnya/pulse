import type { Hono } from 'hono';
import { z } from 'zod';
import { ApiError, audit, NotFound, parseBody, parseRequest, refuse, reply } from '../contracts/access.ts';
import { api, pathId } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { Tx } from '../lib/db.ts';
import { asAdmin, signedIn, target } from './admin.ts';

type GrantRow = {
  id: string;
  who_kind: 'person' | 'group' | 'everyone';
  person_id: string | null;
  group_id: string | null;
  metric_id: string | null;
  label_id: string | null;
  level: number;
  granted_by: string;
  created_at: Date;
};
type Label = { id: string; name: string; restricted: boolean };

const shape = (g: GrantRow) => ({
  id: g.id,
  who: {
    person: { kind: 'person', personId: g.person_id },
    group: { kind: 'group', groupId: g.group_id },
    everyone: { kind: 'everyone' },
  }[g.who_kind],
  what: g.metric_id ? { metricId: g.metric_id } : { labelId: g.label_id },
  level: g.level,
  grantedBy: g.granted_by,
  createdAt: g.created_at,
});

/** What the audit log keeps of the grants, and whether their person was removed or their metric archived. */
export async function describe(tx: Tx, by: 'id' | 'group_id' | 'label_id', id: string) {
  const rows = await tx.query<GrantRow & { name: string; whoName: string; gone: boolean }>(
    `SELECT g.*, coalesce(m.name, l.name) AS name, coalesce(p.name, p.email, gr.name, 'everyone') AS "whoName",
       coalesce(p.status = 'removed', false) OR m.archived_at IS NOT NULL AS gone
     FROM grants g
     LEFT JOIN metrics m ON m.id = g.metric_id
     LEFT JOIN labels l ON l.id = g.label_id
     LEFT JOIN persons p ON p.id = g.person_id
     LEFT JOIN groups gr ON gr.id = g.group_id
     WHERE g.${by} = $1 ORDER BY g.created_at, g.id`,
    [id],
  );
  return rows.map((g) => {
    const { who, what, level } = shape(g);
    return { gone: g.gone, detail: { name: g.name, whoName: g.whoName, who, what, level } };
  });
}

const labelTaken = new ApiError('conflict', 'A label with that name already exists.');
const cursor = z.tuple([z.iso.datetime({ precision: 6 }), pathId]);

export function grantRoutes(app: Hono, deps: AppDeps) {
  const requirePerson = signedIn(deps);

  app.get('/api/admin/grants', requirePerson, async (c) => {
    const grants = await asAdmin(deps, c, (tx) => tx.query<GrantRow>('SELECT * FROM grants ORDER BY created_at DESC, id'));
    return reply(c, 'GET /api/admin/grants', { grants: grants.map(shape) });
  });

  app.post('/api/admin/grants', requirePerson, async (c) => {
    const { who, what, level } = await parseBody(c, api['POST /api/admin/grants'].request);
    if (who.kind === 'everyone' && level === 3) throw new ApiError('invalid');
    const grant = await asAdmin(deps, c, async (tx) => {
      const [made] = await tx
        .query<GrantRow>(
          `INSERT INTO grants (org_id, who_kind, person_id, group_id, metric_id, label_id, level, granted_by)
           VALUES (app.current_org(), $1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [
            who.kind,
            who.kind === 'person' ? who.personId : null,
            who.kind === 'group' ? who.groupId : null,
            'metricId' in what ? what.metricId : null,
            'labelId' in what ? what.labelId : null,
            level,
            c.var.personId,
          ],
        )
        .catch(
          refuse({
            23503: new NotFound(), // the foreign keys include the organization
            23505: new ApiError('conflict', 'That grant already exists.'),
            23514: new ApiError('conflict', 'A restricted label accepts grants to named people only.'),
          }),
        );
      const { gone, detail } = (await describe(tx, 'id', made!.id))[0]!;
      if (gone) throw new NotFound();
      if (who.kind !== 'person') {
        // Without a lock: a label attached or restricted at this moment only leaves the grant without effect (R96).
        const [label] = await tx.query<{ name: string }>(
          'SELECT l.name FROM metric_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.metric_id = $1 AND l.restricted ORDER BY l.name',
          [made!.metric_id],
        );
        if (label) throw new ApiError('conflict', `This metric has the restricted label ${label.name}: grant it to named people only.`);
      }
      const [inGroup] = await tx.query('SELECT 1 FROM person_groups WHERE group_id = $1 AND person_id = $2', [made!.group_id, c.var.personId]);
      // From the stored row: an id in the request may be in capitals.
      const self = made!.person_id === c.var.personId || !!inGroup || made!.who_kind === 'everyone';
      await audit(tx, c.var.personId, 'grant.add', made!.id, { ...detail, ...(self && { self_grant: true }) });
      return shape(made!);
    });
    return reply(c, 'POST /api/admin/grants', { grant });
  });

  app.delete('/api/admin/grants/:id', requirePerson, async (c) => {
    await asAdmin(deps, c, async (tx) => {
      const id = target(c);
      // The lock Pipeline's owner routes take, so that two owners removed at once cannot both go.
      const [metric] = await tx.query<{ id: string }>(
        `SELECT id FROM metrics WHERE id = (SELECT metric_id FROM grants WHERE id = $1 AND who_kind = 'person' AND level = 3)
         FOR NO KEY UPDATE`,
        [id],
      );
      const owners = async () =>
        metric ? (await tx.query<{ id: string }>('SELECT o AS id FROM app.metric_owners($1) o', [metric.id])).map((o) => o.id) : [];
      const before = await owners();
      const [described] = await describe(tx, 'id', id);
      const [gone] = await tx.query<GrantRow>('DELETE FROM grants WHERE id = $1 RETURNING *', [id]);
      if (!gone) throw new NotFound();
      // As in Pipeline (R81, R96): the grant of someone who owned nothing, such as an invited person, may always go.
      if (before.includes(gone.person_id!) && !(await owners()).length) {
        throw new ApiError('conflict', 'A metric needs at least one owner');
      }
      await audit(tx, c.var.personId, 'grant.remove', gone.id, described!.detail);
    });
    return reply(c, 'DELETE /api/admin/grants/:id', {});
  });

  app.get('/api/admin/labels', requirePerson, async (c) => {
    const labels = await asAdmin(deps, c, (tx) => tx.query('SELECT id, name, restricted FROM labels ORDER BY name'));
    return reply(c, 'GET /api/admin/labels', { labels });
  });

  app.post('/api/admin/labels', requirePerson, async (c) => {
    const { name, restricted } = await parseBody(c, api['POST /api/admin/labels'].request);
    const label = await asAdmin(deps, c, async (tx) => {
      const [made] = await tx
        .query<Label>(
          'INSERT INTO labels (org_id, name, restricted) VALUES (app.current_org(), $1, $2) RETURNING id, name, restricted',
          [name, restricted],
        )
        .catch(refuse({ 23505: labelTaken }));
      await audit(tx, c.var.personId, 'label.create', made!.id, { name, restricted });
      return made;
    });
    return reply(c, 'POST /api/admin/labels', { label });
  });

  app.patch('/api/admin/labels/:id', requirePerson, async (c) => {
    const body = await parseBody(c, api['PATCH /api/admin/labels/:id'].request);
    const label = await asAdmin(deps, c, async (tx) => {
      const [before] = await tx.query<Label>('SELECT id, name, restricted FROM labels WHERE id = $1', [target(c)]);
      if (!before) throw new NotFound();
      const { id, name, restricted } = { ...before, ...body };
      if (name !== before.name || restricted !== before.restricted) {
        await tx.query('UPDATE labels SET name = $2, restricted = $3 WHERE id = $1', [id, name, restricted]).catch(
          refuse({
            23505: labelTaken,
            23514: new ApiError('conflict', 'Remove the grants to groups and to everyone on this label first.'),
          }),
        );
        await audit(tx, c.var.personId, 'label.update', id, {
          name,
          ...(name !== before.name && { oldName: before.name }),
          ...(restricted !== before.restricted && { restricted }),
        });
      }
      return { id, name, restricted };
    });
    return reply(c, 'PATCH /api/admin/labels/:id', { label });
  });

  app.delete('/api/admin/labels/:id', requirePerson, async (c) => {
    await asAdmin(deps, c, async (tx) => {
      const id = target(c);
      const grants = await describe(tx, 'label_id', id); // they go with it
      const [gone] = await tx
        .query<Label>('DELETE FROM labels WHERE id = $1 RETURNING id, name', [id])
        .catch(refuse({ 23503: new ApiError('conflict', 'A metric still carries this label. Detach it first.') }));
      if (!gone) throw new NotFound();
      await audit(tx, c.var.personId, 'label.delete', gone.id, { name: gone.name, grants: grants.map((g) => g.detail) });
    });
    return reply(c, 'DELETE /api/admin/labels/:id', {});
  });

  app.get('/api/admin/audit', requirePerson, async (c) => {
    const query = parseRequest(api['GET /api/admin/audit'].request, c.req.query());
    const [at, id] = query.cursor === undefined ? [null, null] : parseRequest(cursor, query.cursor.split('_'));
    const limit = query.limit ?? 50;
    const rows = await asAdmin(deps, c, (tx) =>
      tx
        .query<{ id: string; cursor: string }>(
          `SELECT a.id, a.actor_person_id AS "actorId", coalesce(p.name, p.email) AS "actorName", a.action, a.target,
             a.detail::text AS detail, a.at,
             to_char(a.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '_' || a.id AS cursor
           FROM audit_log a LEFT JOIN persons p ON p.id = a.actor_person_id
           WHERE ($1::timestamptz IS NULL OR (a.at, a.id) < ($1::timestamptz, $2::uuid)) AND ($3::text IS NULL OR a.action = $3)
           ORDER BY a.at DESC, a.id DESC LIMIT $4`,
          [at, id, query.action ?? null, limit + 1],
        )
        .catch(refuse({ 22008: new ApiError('invalid') })), // the year 0000
    );
    const page = rows.slice(0, limit);
    return reply(c, 'GET /api/admin/audit', {
      entries: page.map(({ cursor: _, ...entry }) => entry),
      nextCursor: rows.length > limit ? page.at(-1)!.cursor : null,
    });
  });
}
