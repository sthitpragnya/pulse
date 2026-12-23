import type { Hono } from 'hono';
import { ApiError, audit, NotFound, parseBody, reply } from '../contracts/access.ts';
import { api } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { hhmm } from '../lib/db.ts';
import { canonicalTimeZone } from '../metrics/periods.ts';
import { asAdmin, limitWait, refuse, signedIn, target, tooBusy } from './admin.ts';
import { describe } from './grants.ts';

type Group = { id: string; name: string; memberIds: string[] };

const PEOPLE = `SELECT p.id, p.email, p.name, p.status, p.is_admin AS "isAdmin",
  ARRAY(SELECT pg.group_id FROM person_groups pg WHERE pg.person_id = p.id ORDER BY 1) AS "groupIds"
  FROM persons p WHERE p.status <> 'removed'`;
const GROUPS = `SELECT g.id, g.name,
  ARRAY(SELECT pg.person_id FROM person_groups pg WHERE pg.group_id = g.id ORDER BY 1) AS "memberIds" FROM groups g`;
const nameTaken = refuse({ 23505: new ApiError('conflict', 'A group with that name already exists.') });

/** Inviting and removing people is in orgs.ts. */
export function peopleRoutes(app: Hono, deps: AppDeps) {
  const requirePerson = signedIn(deps);

  app.get('/api/admin/people', requirePerson, async (c) => {
    const people = await asAdmin(deps, c, (tx) => tx.query(`${PEOPLE} ORDER BY coalesce(p.name, p.email), p.id`));
    return reply(c, 'GET /api/admin/people', { people });
  });

  app.patch('/api/admin/people/:id', requirePerson, async (c) => {
    const { isAdmin } = await parseBody(c, api['PATCH /api/admin/people/:id'].request);
    const person = await asAdmin(deps, c, async (tx) => {
      const [before] = await tx.query<{ id: string; email: string; name: string | null; isAdmin: boolean }>(
        `${PEOPLE} AND p.id = $1`,
        [target(c)],
      );
      if (!before) throw new NotFound();
      if (before.isAdmin !== isAdmin) {
        await tx
          .query('UPDATE persons SET is_admin = $2 WHERE id = $1', [before.id, isAdmin])
          .catch(refuse({ 23514: new ApiError('last_admin') }));
        await audit(tx, c.var.personId, isAdmin ? 'admin.add' : 'admin.remove', before.id, { name: before.name ?? before.email });
      }
      return { ...before, isAdmin };
    });
    return reply(c, 'PATCH /api/admin/people/:id', { person });
  });

  app.get('/api/admin/groups', requirePerson, async (c) => {
    const groups = await asAdmin(deps, c, (tx) => tx.query(`${GROUPS} ORDER BY g.name`));
    return reply(c, 'GET /api/admin/groups', { groups });
  });

  app.post('/api/admin/groups', requirePerson, async (c) => {
    const { name } = await parseBody(c, api['POST /api/admin/groups'].request);
    const group = await asAdmin(deps, c, async (tx) => {
      const [made] = await tx
        .query<{ id: string }>('INSERT INTO groups (org_id, name) VALUES (app.current_org(), $1) RETURNING id', [name])
        .catch(nameTaken);
      await audit(tx, c.var.personId, 'group.create', made!.id, { name });
      return { id: made!.id, name, memberIds: [] };
    });
    return reply(c, 'POST /api/admin/groups', { group });
  });

  app.patch('/api/admin/groups/:id', requirePerson, async (c) => {
    const body = await parseBody(c, api['PATCH /api/admin/groups/:id'].request);
    const group = await asAdmin(deps, c, async (tx) => {
      const byId = `${GROUPS} WHERE g.id = $1`;
      const [before] = await tx.query<Group>(byId, [target(c)]);
      if (!before) throw new NotFound();
      const { id } = before;
      const name = body.name ?? before.name;
      const wanted = [...new Set(body.memberIds?.map((m) => m.toLowerCase()) ?? before.memberIds)];
      const added = wanted.filter((m) => !before.memberIds.includes(m));
      const removed = before.memberIds.filter((m) => !wanted.includes(m));
      if (name === before.name && !added.length && !removed.length) return before;

      const people = await tx.query<{ id: string; name: string }>(
        "SELECT id, coalesce(name, email) AS name FROM persons WHERE id = ANY($1::uuid[]) AND status <> 'removed'",
        [[...added, ...removed]],
      );
      if (people.length < added.length + removed.length) throw new NotFound();

      await tx.query('UPDATE groups SET name = $2 WHERE id = $1', [id, name]).catch(nameTaken);
      await tx.query('DELETE FROM person_groups WHERE group_id = $1 AND person_id = ANY($2::uuid[])', [id, removed]);
      await tx.query(
        'INSERT INTO person_groups (org_id, group_id, person_id) SELECT app.current_org(), $1, unnest($2::uuid[])',
        [id, added],
      );
      const [granted] = await tx.query('SELECT 1 FROM grants WHERE group_id = $1 LIMIT 1', [id]);
      await audit(tx, c.var.personId, 'group.update', id, {
        name,
        ...(name !== before.name && { oldName: before.name }),
        added: people.filter((p) => added.includes(p.id)),
        removed: people.filter((p) => removed.includes(p.id)),
        ...(!!granted && added.includes(c.var.personId) && { self_grant: true }),
      });
      return (await tx.query<Group>(byId, [id]))[0];
    });
    return reply(c, 'PATCH /api/admin/groups/:id', { group });
  });

  app.delete('/api/admin/groups/:id', requirePerson, async (c) => {
    await asAdmin(deps, c, async (tx) => {
      const id = target(c);
      const grants = await describe(tx, 'group_id', id); // they go with it
      const [gone] = await tx.query<{ id: string; name: string }>('DELETE FROM groups WHERE id = $1 RETURNING id, name', [id]);
      if (!gone) throw new NotFound();
      await audit(tx, c.var.personId, 'group.delete', gone.id, { name: gone.name, grants: grants.map((g) => g.detail) });
    });
    return reply(c, 'DELETE /api/admin/groups/:id', {});
  });

  app.patch('/api/me/settings', requirePerson, async (c) => {
    const { timeZone, digestTime } = await parseBody(c, api['PATCH /api/me/settings'].request);
    const zone = timeZone === undefined ? null : canonicalTimeZone(timeZone);
    if (timeZone !== undefined && !zone) throw new ApiError('invalid');
    const [mine] = await deps.db
      .asOrg(c.var.orgId, async (tx) => {
        await limitWait(tx);
        return tx
          .query<{ timeZone: string; digestTime: string }>(
            `UPDATE persons SET time_zone = coalesce($2, time_zone), digest_time = coalesce($3, digest_time)
             WHERE id = $1 AND status = 'active' RETURNING time_zone AS "timeZone", digest_time AS "digestTime"`,
            [c.var.personId, zone, digestTime ?? null],
          )
          // A zone that Node knows and Postgres does not.
          .catch(refuse({ 23514: new ApiError('invalid') }));
      })
      .catch(tooBusy);
    if (!mine) throw new ApiError('unauthenticated'); // removed a moment ago
    return reply(c, 'PATCH /api/me/settings', { ...mine, digestTime: hhmm(mine.digestTime) });
  });

  app.patch('/api/admin/settings', requirePerson, async (c) => {
    const body = await parseBody(c, api['PATCH /api/admin/settings'].request);
    const settings = await asAdmin(deps, c, async (tx) => {
      const [before] = await tx.query<{ aiEnabled: boolean; aiMonthlyCapUsd: number }>(
        'SELECT ai_enabled AS "aiEnabled", ai_monthly_cap_usd AS "aiMonthlyCapUsd" FROM app_settings',
      );
      const after = { ...before!, ...body };
      if (after.aiEnabled !== before!.aiEnabled || after.aiMonthlyCapUsd !== before!.aiMonthlyCapUsd) {
        await tx.query('UPDATE app_settings SET ai_enabled = $1, ai_monthly_cap_usd = $2', [after.aiEnabled, after.aiMonthlyCapUsd]);
        await audit(tx, c.var.personId, 'settings.update', c.var.orgId, { before, after });
      }
      return after;
    });
    return reply(c, 'PATCH /api/admin/settings', settings);
  });
}
