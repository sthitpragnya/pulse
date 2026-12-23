import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { answer, Browser, env, FOUNDERS, OTHER_PASSWORD, PASSWORD, sha256, uniqueEmail, world, type World } from './helpers.ts';

let w: World;
beforeAll(async () => {
  w = await world();
});
afterAll(() => w?.t.drop());

describe('the address a sign-in is counted against (R60)', () => {
  async function counted(proxyHops: string, forwarded?: string) {
    await w.sql('DELETE FROM auth_attempts');
    const b = new Browser(w.build(env({ PULSE_PROXY_HOPS: proxyHops })));
    const res = await b.post('/auth/login', { email: uniqueEmail(), password: OTHER_PASSWORD }, {
      headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
    });
    expect(res.status).toBe(401);
    const [row] = await w.sql("SELECT key_hash FROM auth_attempts WHERE kind = 'login_ip'");
    return { key: row!.key_hash, socket: sha256(b.ip) };
  }

  it('with no proxy is the socket’s, whatever X-Forwarded-For claims', async () => {
    const { key, socket } = await counted('0', '192.0.2.9');
    expect(key).toBe(socket);
  });

  it('with one proxy is the entry that proxy added, not one the caller forged', async () => {
    expect((await counted('1', '192.0.2.9, 203.0.113.5')).key).toBe(sha256('203.0.113.5'));
  });

  it('with one proxy and no header is the socket’s', async () => {
    const { key, socket } = await counted('1');
    expect(key).toBe(socket);
  });
});

describe('invitation details and options (R59)', () => {
  it('names the organization and email for a live token only', async () => {
    const admin = await w.org();
    const email = uniqueEmail();
    expect((await admin.b.post('/api/admin/people', { email })).status).toBe(200);
    const token = await w.mail.token(email, '/invite');
    const [org] = await w.inOrg(admin.org, 'SELECT name FROM orgs');
    const b = w.browser();
    expect(await answer(await b.post('/auth/invite', { token }))).toEqual([200, { orgName: org!.name, email }]);
    expect(await answer(await b.post('/auth/invite', { token: 'no-such-token' }))).toEqual([404, { error: 'not_found' }]);
    expect((await b.post('/auth/accept-invite', { token, name: 'N', password: PASSWORD })).status).toBe(200);
    expect((await b.post('/auth/invite', { token })).status).toBe(404);
  });

  it('says whether Google sign-in is set up', async () => {
    expect(await answer(await w.browser().get('/auth/options'))).toEqual([200, { google: true }]);
    const without = new Browser(w.build(env({ PULSE_GOOGLE_CLIENT_ID: '', PULSE_GOOGLE_CLIENT_SECRET: '' })));
    expect(await answer(await without.get('/auth/options'))).toEqual([200, { google: false }]);
  });
});

describe('signing up again before confirming (R59)', () => {
  it('replaces name and password, and the old link stops working', async () => {
    const email = uniqueEmail();
    await w.signup(email, PASSWORD);
    const old = await w.mail.token(email, '/verify');
    await w.browser().post('/auth/signup', { email, name: 'Second Name', password: OTHER_PASSWORD });
    const fresh = await w.mail.token(email, '/verify', 2);
    expect((await w.browser().post('/auth/verify', { token: old, password: OTHER_PASSWORD })).status).toBe(400);
    expect((await w.browser().post('/auth/verify', { token: fresh, password: OTHER_PASSWORD })).status).toBe(200);
    expect((await w.account(email))!.name).toBe('Second Name');
  });
});

describe('audit entries for people (R58)', () => {
  it('use the fixed actions and keep the name', async () => {
    const admin = await w.org(await w.user(FOUNDERS[1]));
    const invite = async (email: string) => {
      const res = await admin.b.post('/api/admin/people', { email });
      return ((await res.json()) as { person: { id: string } }).person.id;
    };
    const joined = uniqueEmail();
    const joinedId = await invite(joined);
    await w.browser().post('/auth/accept-invite', { token: await w.mail.token(joined, '/invite'), name: 'Jo', password: PASSWORD });
    await admin.b.delete(`/api/admin/people/${joinedId}`);
    const cancelled = uniqueEmail();
    await admin.b.delete(`/api/admin/people/${await invite(cancelled)}`);

    const rows = await w.inOrg(admin.org, "SELECT actor_person_id, action, detail->>'name' AS name FROM audit_log WHERE action <> 'org.create' ORDER BY at");
    expect(rows.map((r) => [r.action, r.name, r.actor_person_id])).toEqual([
      ['person.invite', joined, admin.person],
      ['person.join', 'Jo', joinedId],
      ['person.remove', 'Jo', admin.person],
      ['person.invite', cancelled, admin.person],
      ['invite.cancel', cancelled, admin.person],
    ]);
  });

  it('refuses to remove the last admin', async () => {
    const admin = await w.org();
    expect(await answer(await admin.b.delete(`/api/admin/people/${admin.person}`))).toEqual([409, { error: 'last_admin' }]);
    expect((await admin.b.get('/test/person')).status).toBe(200);
  });
});

it('refuses sign-ins beyond the queue of password hashes instead of holding them all', async () => {
  const { verifyPassword } = await import('../../src/access/passwords.ts');
  const all = await Promise.allSettled(Array.from({ length: 110 }, () => verifyPassword(PASSWORD, null)));
  expect(all.filter((r) => r.status === 'rejected')).toHaveLength(8);
  expect(await verifyPassword(PASSWORD, null)).toBe(false); // the places are free again
});
