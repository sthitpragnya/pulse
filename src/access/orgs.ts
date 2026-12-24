import type { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { ApiError, audit, Forbidden, limitWait, NotFound, parseBody, parseRequest, refuse, reply, tooBusy } from '../contracts/access.ts';
import { api } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { AccountVars } from '../contracts/session.ts';
import { inviteLink } from '../contracts/paths.ts';
import { hhmm } from '../lib/db.ts';
import { canonicalTimeZone } from '../metrics/periods.ts';
import { asAdmin, signedIn, target } from './admin.ts';
import { callerAddress, count, inviteKeys, tokenKeys } from './limits.ts';
import { checkStrength, hashPassword } from './passwords.ts';
import { currentSession, newToken, sameOrigin, sha256, startSession, switchSession } from './session.ts';

type Invitation = { id: string; org_id: string; email: string };

export function orgRoutes(app: Hono, deps: AppDeps) {
  const { db, env, mailer } = deps;
  const origin = sameOrigin(env);
  // Looked up per request: Foundation's tests build the app without a session.
  const requireAccount = createMiddleware<{ Variables: AccountVars }>((c, next) => deps.session.requireAccount(c, next));
  const requirePerson = signedIn(deps);

  const orgName = async (orgId: string) =>
    (await db.asOrg(orgId, (tx) => tx.query<{ name: string }>('SELECT name FROM orgs WHERE id = $1', [orgId])))[0]!.name;

  async function invitation(token: string): Promise<Invitation> {
    const [row] = await db.asPlatform((tx) =>
      tx.query<Invitation>(
        `SELECT id, org_id, email FROM persons
         WHERE invite_token_hash = $1 AND status = 'invited' AND invite_expires_at > clock_timestamp()`,
        [sha256(token)],
      ),
    );
    if (!row) throw new NotFound();
    return row;
  }

  app.get('/auth/options', (c) => reply(c, 'GET /auth/options', { google: env.google !== null }));

  app.post('/auth/invite', origin, async (c) => {
    const { token } = await parseBody(c, api['POST /auth/invite'].request);
    const invite = await invitation(token);
    return reply(c, 'POST /auth/invite', { orgName: await orgName(invite.org_id), email: invite.email });
  });

  app.post('/auth/accept-invite', origin, async (c) => {
    const { token, name, password } = await parseBody(c, api['POST /auth/accept-invite'].request);
    // Before counting: a weak password is not a try at the token (R69). Also before any hash.
    if (password) checkStrength(password);
    const forget = await count(db, tokenKeys(callerAddress(c, env.proxyHops)));
    const invite = await invitation(token);
    const current = await currentSession(db, env, c);
    const [found] = await db.asPlatform((tx) =>
      tx.query<{ id: string; name: string; verified: boolean }>(
        'SELECT id, name, email_verified_at IS NOT NULL AS verified FROM accounts WHERE email = $1',
        [invite.email],
      ),
    );
    if (current && current.accountId !== found?.id) throw new Forbidden();

    let account: { id: string; name: string };
    if (found?.verified) {
      // The token alone never sets or replaces a confirmed account's password.
      if (!current) throw new ApiError('unauthenticated');
      account = found;
    } else {
      if (!name || !password) throw new ApiError('invalid');
      const hash = await hashPassword(password);
      account = await db.asPlatform(async (tx) => {
        // Of two requests only one gets a row: the other finds the account confirmed.
        const [row] = await tx.query<{ id: string; name: string }>(
          `INSERT INTO accounts AS a (email, name, password_hash, email_verified_at) VALUES ($1, $2, $3, now())
           ON CONFLICT (email) DO UPDATE SET name = excluded.name, password_hash = excluded.password_hash,
             email_verified_at = now() WHERE a.email_verified_at IS NULL
           RETURNING id, name`,
          [invite.email, name, hash],
        );
        if (!row) throw new ApiError('conflict');
        // What someone planted on the unconfirmed account goes with the old password (R51).
        await tx.query('DELETE FROM sessions WHERE account_id = $1', [row.id]);
        await tx.query('DELETE FROM account_tokens WHERE account_id = $1', [row.id]);
        return row;
      });
    }

    // A session left over from an earlier membership must not come back to life.
    await db.asPlatform((tx) => tx.query('DELETE FROM sessions WHERE person_id = $1', [invite.id]));
    await db
      .asOrg(invite.org_id, async (tx) => {
        await limitWait(tx);
        // By token and status in one UPDATE, so an invitation works once.
        const [person] = await tx.query<{ id: string }>(
          `UPDATE persons SET status = 'active', account_id = $2, name = $3, invite_token_hash = NULL, invite_expires_at = NULL
           WHERE invite_token_hash = $1 AND status = 'invited' AND invite_expires_at > clock_timestamp()
           RETURNING id`,
          [sha256(token), account.id, account.name],
        );
        if (!person) throw new NotFound();
        await audit(tx, person.id, 'person.join', person.id, { name: account.name });
      })
      .catch(async (error) => {
        if (error.code === '55P03')
          await db.asPlatform(async (tx) => {
            await forget(tx);
            // The account is confirmed by now, so the link works again only for someone signed in to it.
            if (!found?.verified) await startSession(tx, env, c, account.id);
          });
        return tooBusy(error);
      });
    await db.asPlatform(async (tx) => {
      await forget(tx); // only failed tries count
      await startSession(tx, env, c, account.id, invite.id);
    });
    return reply(c, 'POST /auth/accept-invite', {});
  });

  app.post('/auth/switch-org', requireAccount, async (c) => {
    const { orgId } = await parseBody(c, api['POST /auth/switch-org'].request);
    if (!(await db.asPlatform((tx) => switchSession(tx, env, c, orgId)))) throw new NotFound();
    return reply(c, 'POST /auth/switch-org', {});
  });

  app.post('/api/orgs', requireAccount, async (c) => {
    const { name, timeZone } = await parseBody(c, api['POST /api/orgs'].request);
    const zone = canonicalTimeZone(timeZone ?? 'UTC');
    if (!zone) throw new ApiError('invalid');
    const [account] = await db.asPlatform((tx) =>
      tx.query<{ email: string }>('SELECT email FROM accounts WHERE id = $1', [c.var.accountId]),
    );
    if (!env.signupAllowlist.includes(account!.email)) throw new Forbidden();
    const orgId = await db.asPlatform(async (tx) => {
      const [made] = await tx.query<{ id: string }>('SELECT app.create_org($1, $2, $3) AS id', [name, c.var.accountId, zone]);
      const [person] = await tx.query<{ org_id: string }>('SELECT org_id FROM persons WHERE id = $1', [made!.id]);
      await switchSession(tx, env, c, person!.org_id);
      return person!.org_id;
    }).catch((error) => {
      // A zone that Node knows and Postgres does not.
      if ((error as { code?: string }).code === '23514') throw new ApiError('invalid');
      throw error;
    });
    return reply(c, 'POST /api/orgs', { orgId });
  });

  app.get('/api/me', requireAccount, async (c) => {
    const { accountId, personId, orgId } = c.var;
    const { account, memberships } = await db.asPlatform(async (tx) => ({
      account: (await tx.query<{ email: string; name: string }>('SELECT email, name FROM accounts WHERE id = $1', [accountId]))[0]!,
      memberships: await tx.query<{ org_id: string }>("SELECT org_id FROM persons WHERE account_id = $1 AND status = 'active'", [
        accountId,
      ]),
    }));
    const orgs = [];
    for (const { org_id } of memberships) orgs.push({ id: org_id, name: await orgName(org_id) });
    orgs.sort((a, b) => a.name.localeCompare(b.name));

    let person = null;
    let slackLinked = false;
    if (personId && orgId) {
      const [row] = await db.asPerson(personId, (tx) =>
        tx.query<{ is_admin: boolean; time_zone: string; digest_time: string }>(
          'SELECT is_admin, time_zone, digest_time FROM persons WHERE id = $1',
          [personId],
        ),
      );
      person = { id: personId, orgId, isAdmin: row!.is_admin, timeZone: row!.time_zone, digestTime: hhmm(row!.digest_time) };
      slackLinked = await db.asOrg(
        orgId,
        async (tx) => (await tx.query('SELECT 1 FROM slack_identities WHERE person_id = $1', [personId])).length > 0,
      );
    }
    return reply(c, 'GET /api/me', { ...account, person, orgs, slackLinked });
  });

  app.post('/api/admin/people', requirePerson, async (c) => {
    const { email, isAdmin = false } = await parseBody(c, api['POST /api/admin/people'].request);
    const { personId, orgId } = c.var;
    const token = newToken();
    // Before counting, so that only an admin can use up the organization's invitations.
    await asAdmin(deps, c, async () => {});
    const forget = await count(db, inviteKeys(orgId, email));
    const invited = asAdmin(deps, c, async (tx) => {
      // An invited or removed person is invited afresh, and the old link stops working (R31).
      const [row] = await tx.query<{ id: string; email: string; name: string | null; status: string; isAdmin: boolean }>(
        `INSERT INTO persons AS p (org_id, email, is_admin, invite_token_hash, invite_expires_at)
         VALUES (app.current_org(), $1, $2, $3, now() + interval '7 days')
         ON CONFLICT (org_id, email) DO UPDATE SET status = 'invited', is_admin = excluded.is_admin,
           invite_token_hash = excluded.invite_token_hash, invite_expires_at = excluded.invite_expires_at
           WHERE p.status <> 'active'
         RETURNING id, email, name, status, is_admin AS "isAdmin"`,
        [email, isAdmin, sha256(token)],
      );
      if (!row) throw new ApiError('conflict', 'That person is already in this organization.');
      await audit(tx, personId, 'person.invite', row.id, { name: row.name ?? row.email, isAdmin });
      const groups = await tx.query<{ group_id: string }>('SELECT group_id FROM person_groups WHERE person_id = $1', [row.id]);
      return { ...row, groupIds: groups.map((g) => g.group_id) };
    });
    let person;
    try {
      person = await invited;
      await mailer.send(
        email,
        'You are invited to Pulse',
        `Join ${await orgName(orgId)} on Pulse. The link works for 7 days:\n${inviteLink(env.baseUrl, token)}\n`,
      );
    } catch (error) {
      await db.asPlatform(forget); // nothing was sent
      throw error;
    }
    return reply(c, 'POST /api/admin/people', { person });
  });

  app.delete('/api/admin/people/:id', requirePerson, async (c) => {
    const { invited } = parseRequest(api['DELETE /api/admin/people/:id'].request, await c.req.json().catch(() => ({})));
    const id = await asAdmin(deps, c, async (tx) => {
      const [before] = await tx.query<{ id: string; status: string; name: string }>(
        "SELECT id, status, coalesce(name, email) AS name FROM persons WHERE id = $1 AND status <> 'removed' FOR UPDATE",
        [target(c)],
      );
      if (!before) throw new NotFound();
      if (invited && before.status !== 'invited') throw new ApiError('conflict', `${before.name} has joined meanwhile, so there is no invitation to cancel.`);
      // The only check this update can break is the last-admin trigger (R16).
      await tx
        .query("UPDATE persons SET status = 'removed' WHERE id = $1", [before.id])
        .catch(refuse({ 23514: new ApiError('last_admin') }));
      const action = before.status === 'invited' ? 'invite.cancel' : 'person.remove';
      await audit(tx, c.var.personId, action, before.id, { name: before.name });
      return before.id;
    });
    // requirePerson already refuses them; this drops the rows.
    await db.asPlatform((tx) => tx.query('DELETE FROM sessions WHERE person_id = $1', [id]));
    return reply(c, 'DELETE /api/admin/people/:id', {});
  });
}
