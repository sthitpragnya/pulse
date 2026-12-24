import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { inviteLink } from '../../src/contracts/paths.ts';
import {
  answer, BASE, captureLogs, EVIL_ORIGINS, fakeGoogle, FOUNDERS, OTHER_PASSWORD, PASSWORD, refused, sha256, uniqueEmail,
  world, type World,
} from './helpers.ts';

let w: World;
let google: ReturnType<typeof fakeGoogle>;
let admin: Awaited<ReturnType<World['org']>>;
beforeAll(async () => {
  google = fakeGoogle();
  w = await world();
  admin = await w.org();
});
afterAll(async () => {
  await w?.t.drop();
  vi.unstubAllGlobals();
});
afterEach(() => void vi.restoreAllMocks());

const person = async (org: string, email: string) => (await w.inOrg(org, 'SELECT * FROM persons WHERE email = $1', [email]))[0];
const me = async (b: typeof admin.b) => (await b.get('/api/me')).json() as Promise<any>;

async function invite(email = uniqueEmail('invited'), by = admin) {
  expect((await by.b.post('/api/admin/people', { email })).status).toBe(200);
  return { email, token: await w.mail.token(email, '/invite') };
}
const accept = (token: string, password?: string, b = w.browser()) =>
  b.post('/auth/accept-invite', { token, ...(password && { name: 'New Person', password }) });

describe('creating an organization', () => {
  it('makes its creator the first admin, audited', async () => {
    const u = await w.user(FOUNDERS[0]);
    const res = await u.b.post('/api/orgs', { name: 'Initech', timeZone: 'Asia/Kolkata' });
    expect(res.status).toBe(200);
    const { orgId } = (await res.json()) as { orgId: string };
    const mine = (await person(orgId, u.email))!;
    expect(mine).toMatchObject({ account_id: u.id, status: 'active', is_admin: true, time_zone: 'Asia/Kolkata' });
    expect(await w.inOrg(orgId, 'SELECT actor_person_id, action FROM audit_log')).toContainEqual({
      actor_person_id: mine.id,
      action: 'org.create',
    });
    expect((await u.b.post('/auth/switch-org', { orgId })).status).toBe(200);
    expect(await me(u.b)).toMatchObject({
      email: u.email,
      person: { id: mine.id, orgId, isAdmin: true, timeZone: 'Asia/Kolkata', digestTime: '09:00' },
      orgs: [{ id: orgId, name: 'Initech' }],
      slackLinked: false,
    });
  });

  it('is refused with 403 outside the allowlist, and 401 signed out', async () => {
    const u = await w.user(uniqueEmail('founder'));
    const count = async () => (await w.sql('SELECT id FROM orgs')).length;
    const before = await count();
    expect(await answer(await u.b.post('/api/orgs', { name: 'Nope' }))).toEqual([403, { error: 'forbidden' }]);
    expect((await w.browser().post('/api/orgs', { name: 'Nope' })).status).toBe(401);
    expect(await count()).toBe(before);
    expect(await me(u.b)).toMatchObject({ person: null, orgs: [] });
    expect((await u.b.get('/test/person')).status).toBe(401);
  });
});

describe('invitations', () => {
  it('mail a link whose token is stored hashed and lasts 7 days', async () => {
    const { email, token } = await invite();
    expect(await w.mail.link(email, '/invite')).toBe(inviteLink(BASE, token));
    const row = (await person(admin.org, email))!;
    expect(row).toMatchObject({ status: 'invited', account_id: null, invite_token_hash: sha256(token) });
    expect(Math.abs(row.invite_expires_at.getTime() - Date.now() - 7 * 86_400_000)).toBeLessThan(60_000);
  });

  it('let a new person in with the token and a password, once', async () => {
    const { email, token } = await invite();
    expect((await accept(token, PASSWORD)).status).toBe(200);
    const account = (await w.account(email))!;
    expect(account.email_verified_at).not.toBeNull();
    expect(await person(admin.org, email)).toMatchObject({
      status: 'active',
      account_id: account.id,
      name: account.name,
      is_admin: false,
      invite_token_hash: null,
    });
    refused(await accept(token, OTHER_PASSWORD));
    expect(await w.passwordWorks(email, OTHER_PASSWORD)).toBe(false);
    const b = w.browser();
    await w.login(b, email);
    expect((await b.post('/auth/switch-org', { orgId: admin.org })).status).toBe(200);
    expect((await me(b)).person.orgId).toBe(admin.org);
  });

  it('work once when two requests arrive together', async () => {
    const { token } = await invite();
    const both = await Promise.all([accept(token, PASSWORD), accept(token, OTHER_PASSWORD)]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('end after 7 days, to the limit', async () => {
    const expire = (email: string, minutes: number) =>
      w.inOrg(admin.org, 'UPDATE persons SET invite_expires_at = clock_timestamp() + make_interval(mins => $2) WHERE email = $1', [
        email,
        minutes,
      ]);
    const late = await invite();
    await expire(late.email, 0);
    refused(await accept(late.token, PASSWORD));
    expect((await person(admin.org, late.email))!.status).toBe('invited');
    const inTime = await invite();
    await expire(inTime.email, 1);
    expect((await accept(inTime.token, PASSWORD)).status).toBe(200);
  });

  it('need a password of the usual strength from a new person', async () => {
    const { email, token } = await invite();
    for (const password of ['eleven-char', 'password1234']) expect((await accept(token, password)).status).toBe(400);
    refused(await accept(token));
    expect((await person(admin.org, email))!.status).toBe('invited');
  });

  it('refuse an unknown token', async () => {
    refused(await accept('no-such-token', PASSWORD));
  });

  it('remove a planted password and sessions from an unverified account (R51)', async () => {
    const email = uniqueEmail('victim');
    await w.signup(email, 'planted by the attacker');
    const planted = (await w.account(email))!;
    await w.sql(
      "INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [sha256(email), planted.id],
    );
    const { token } = await invite(email);
    expect((await accept(token, PASSWORD)).status).toBe(200);
    expect(await w.sql('SELECT 1 FROM sessions WHERE token_hash = $1', [sha256(email)])).toEqual([]);
    expect((await w.account(email))!.email_verified_at).not.toBeNull();
    expect(await w.passwordWorks(email, 'planted by the attacker')).toBe(false);
    expect(await w.passwordWorks(email, PASSWORD)).toBe(true);
  });

  it('never let the token alone replace a verified account’s password', async () => {
    const u = await w.user();
    const { token } = await invite(u.email);
    const b = w.browser();
    refused(await accept(token, OTHER_PASSWORD, b));
    expect(await w.signedIn(b)).toBe(false);
    expect(await w.passwordWorks(u.email, OTHER_PASSWORD)).toBe(false);
    expect((await person(admin.org, u.email))!.status).toBe('invited');
    expect((await accept(token, undefined, u.b)).status).toBe(200);
    expect(await person(admin.org, u.email)).toMatchObject({ status: 'active', account_id: u.id });
  });

  it('are only for the account with that email, whatever the domain', async () => {
    const colleague = await w.user(); // same domain, a.test
    const { email, token } = await invite();
    refused(await accept(token, undefined, colleague.b));
    refused(await accept(token, OTHER_PASSWORD, colleague.b));
    expect((await person(admin.org, email))!.status).toBe('invited');
    expect(await me(colleague.b)).toMatchObject({ orgs: [] });
    refused(await colleague.b.post('/auth/switch-org', { orgId: admin.org }));
    expect(await w.passwordWorks(colleague.email, PASSWORD)).toBe(true);
  });

  it('can be accepted after signing in with Google (R42)', async () => {
    const { email, token } = await invite();
    const b = w.browser();
    await google.signIn(b, { email });
    expect((await accept(token, undefined, b)).status).toBe(200);
    expect((await person(admin.org, email))!.status).toBe('active');
  });

  it('give nothing before they are accepted, also after Google sign-in', async () => {
    const { email } = await invite();
    const b = w.browser();
    await google.signIn(b, { email });
    expect(await me(b)).toMatchObject({ person: null, orgs: [] });
    refused(await b.post('/auth/switch-org', { orgId: admin.org }));
    expect((await b.get('/test/person')).status).toBe(401);
  });

  it('are made by admins only', async () => {
    const u = await w.user();
    await w.member(admin.org, u.id, u.email);
    await u.b.post('/auth/switch-org', { orgId: admin.org });
    const email = uniqueEmail();
    expect((await u.b.post('/api/admin/people', { email })).status).toBe(403);
    expect(await person(admin.org, email)).toBeUndefined();
    expect((await w.browser().post('/api/admin/people', { email })).status).toBe(401);
  });

  it('keep the token and password out of logs', async () => {
    const logs = captureLogs();
    const { token } = await invite();
    const b = w.browser();
    await accept(token, PASSWORD, b);
    await accept(token, OTHER_PASSWORD);
    for (const secret of [token, PASSWORD, OTHER_PASSWORD, ...b.cookies.values()]) expect(logs()).not.toContain(secret);
  });
});

describe('two organizations', () => {
  it('are worked in one at a time', async () => {
    const one = await w.org();
    const two = await w.org();
    const u = await w.user();
    const inOne = await w.member(one.org, u.id, u.email);
    const inTwo = await w.member(two.org, u.id, u.email);

    for (const [org, id] of [[one.org, inOne], [two.org, inTwo]] as const) {
      expect((await u.b.post('/auth/switch-org', { orgId: org })).status).toBe(200);
      const seen = await me(u.b);
      expect(seen.person).toMatchObject({ id, orgId: org, isAdmin: false });
      expect(seen.orgs.map((o: any) => o.id).sort()).toEqual([one.org, two.org].sort());
      for (const path of ['/test/person', '/test/account']) {
        expect(await (await u.b.get(path)).json()).toEqual({ accountId: u.id, personId: id, orgId: org });
      }
    }
  });

  it('send admin changes to the one in use', async () => {
    const one = await w.org();
    const two = await w.org(one);
    const email = uniqueEmail();
    await invite(email, two);
    expect(await person(two.org, email)).toBeDefined();
    expect(await person(one.org, email)).toBeUndefined();
  });

  it('treat another organization’s id like an unknown one', async () => {
    const other = await w.org();
    const u = await w.user();
    await w.member(admin.org, u.id, u.email);
    await u.b.post('/auth/switch-org', { orgId: admin.org });
    const foreign = await answer(await u.b.post('/auth/switch-org', { orgId: other.org }));
    expect(foreign).toEqual(await answer(await u.b.post('/auth/switch-org', { orgId: randomUUID() })));
    expect(foreign).toEqual([404, { error: 'not_found' }]);
    expect((await me(u.b)).person.orgId).toBe(admin.org);

    const theirs = await answer(await admin.b.delete(`/api/admin/people/${other.person}`));
    expect(theirs).toEqual([404, { error: 'not_found' }]);
    expect(await answer(await admin.b.delete(`/api/admin/people/${randomUUID()}`))).toEqual(theirs);
    expect(await answer(await admin.b.delete('/api/admin/people/not-an-id'))).toEqual(theirs);
    expect((await person(other.org, other.email))!.status).toBe('active');
    expect(await w.signedIn(other.b)).toBe(true);
  });
});

describe('removing a person', () => {
  async function inBoth() {
    const other = await w.org();
    const u = await w.user();
    const here = await w.member(admin.org, u.id, u.email);
    await w.member(other.org, u.id, u.email);
    await u.b.post('/auth/switch-org', { orgId: admin.org });
    const elsewhere = w.browser();
    await w.login(elsewhere, u.email);
    await elsewhere.post('/auth/switch-org', { orgId: other.org });
    return { u, here, other, elsewhere };
  }

  it('ends their sessions there at once and leaves the other organization alone', async () => {
    const { u, here, other, elsewhere } = await inBoth();
    expect((await admin.b.delete(`/api/admin/people/${here}`)).status).toBe(200);
    expect((await u.b.get('/test/person')).status).toBe(401);
    expect((await u.b.get('/api/me')).status).toBe(401);
    expect(await w.sql('SELECT 1 FROM sessions WHERE person_id = $1', [here])).toEqual([]);
    expect((await elsewhere.get('/test/person')).status).toBe(200);
    expect((await me(elsewhere)).orgs.map((o: any) => o.id)).toEqual([other.org]);
    refused(await elsewhere.post('/auth/switch-org', { orgId: admin.org }));

    // Inviting them again brings no old session back.
    const { token } = await invite(u.email);
    expect((await accept(token, undefined, elsewhere)).status).toBe(200);
    expect(await w.signedIn(u.b)).toBe(false);
  });

  it('is checked on every request, however the removal happened (R53)', async () => {
    const { u, here, elsewhere } = await inBoth();
    await w.inOrg(admin.org, "UPDATE persons SET status = 'removed' WHERE id = $1", [here]);
    expect((await u.b.get('/test/person')).status).toBe(401);
    const account = await u.b.get('/test/account');
    if (account.status === 200) expect(await account.json()).toMatchObject({ personId: null, orgId: null });
    else expect(account.status).toBe(401);
    expect((await elsewhere.get('/test/person')).status).toBe(200);
  });

  it('cancels an invitation only while it is one', async () => {
    const { here } = await inBoth();
    const cancel = (id: string) => admin.b.req('DELETE', `/api/admin/people/${id}`, { body: { invited: true } });
    expect((await cancel(here)).status).toBe(409);
    expect(await w.inOrg(admin.org, 'SELECT status FROM persons WHERE id = $1', [here])).toEqual([{ status: 'active' }]);
    const email = uniqueEmail();
    await invite(email);
    const [{ id }] = await w.inOrg(admin.org, 'SELECT id FROM persons WHERE email = $1', [email]) as [{ id: string }];
    expect((await cancel(id)).status).toBe(200);
  });

  it('is for admins of that organization, from our own origin', async () => {
    const { u, here } = await inBoth();
    expect((await u.b.delete(`/api/admin/people/${admin.person}`)).status).toBe(403);
    for (const origin of EVIL_ORIGINS) expect((await admin.b.delete(`/api/admin/people/${here}`, { origin })).status).toBe(403);
    expect((await w.browser().delete(`/api/admin/people/${here}`)).status).toBe(401);
    expect((await u.b.get('/test/person')).status).toBe(200);
  });
});
