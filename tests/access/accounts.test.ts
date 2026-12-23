import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetLink, verifyLink } from '../../src/contracts/paths.ts';
import {
  answer, BASE, Browser, captureLogs, env, EVIL_ORIGINS, OTHER_PASSWORD, PASSWORD, refused, sha256, uniqueEmail, world,
  type World,
} from './helpers.ts';
import { ownerQuery } from '../helpers/db.ts';

// Every password hash the code computes, to compare the work done for known and unknown emails.
const hashes = vi.hoisted(() => [] as { salt: string; cost: string }[]);
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  const record = (salt: unknown, keylen: unknown, options: unknown) =>
    hashes.push({
      salt: Buffer.from(salt as string).toString('hex'),
      cost: JSON.stringify([keylen, typeof options === 'object' ? options : null]),
    });
  const scrypt = (...a: any[]) => {
    record(a[1], a[2], a[3]);
    return (real.scrypt as any)(...a);
  };
  const scryptSync = (...a: any[]) => {
    record(a[1], a[2], a[3]);
    return (real.scryptSync as any)(...a);
  };
  return { ...real, default: { ...real, scrypt, scryptSync }, scrypt, scryptSync };
});

let w: World;
beforeAll(async () => {
  w = await world();
});
afterAll(() => w?.t.drop());
afterEach(() => void vi.restoreAllMocks());

const settle = () => new Promise((r) => setTimeout(r, 300));
const age = (email: string, minutes = 0) =>
  w.sql(
    `UPDATE account_tokens SET expires_at = clock_timestamp() + make_interval(mins => $2)
     WHERE account_id = (SELECT id FROM accounts WHERE email = $1)`,
    [email, minutes],
  );
const lifetime = async (token: string) =>
  (await w.sql('SELECT extract(epoch FROM expires_at - created_at) AS s FROM account_tokens WHERE token_hash = $1', [sha256(token)]))[0]!.s;
const attempts = () => w.sql('SELECT * FROM auth_attempts');
const clearAttempts = () => w.sql('DELETE FROM auth_attempts');

/** Signs up and returns the mailed verification token. */
async function pending(email = uniqueEmail(), password = PASSWORD) {
  expect((await w.signup(email, password)).status).toBe(200);
  return { email, token: await w.mail.token(email, '/verify') };
}

describe('sign-up and verification', () => {
  it('mails a link, gives no session, and works only after the link and the sign-up password', async () => {
    const email = uniqueEmail();
    const b = w.browser();
    expect(await answer(await w.signup(email, PASSWORD, b))).toEqual([200, {}]);
    const link = await w.mail.link(email, '/verify');
    const token = await w.mail.token(email, '/verify');
    expect(link).toBe(verifyLink(BASE, token));
    expect(new URL(link).search).toBe('');
    expect(await w.signedIn(b)).toBe(false);
    expect((await w.account(email))!.email_verified_at).toBeNull();
    expect((await w.login(b, email)).status).toBe(401);
    expect(await w.signedIn(b)).toBe(false);

    expect((await b.post('/auth/verify', { token, password: PASSWORD })).status).toBe(200);
    expect((await w.account(email))!.email_verified_at).not.toBeNull();
    expect((await w.login(b, email.toUpperCase())).status).toBe(200);
    expect(await w.signedIn(b)).toBe(true);
  });

  it('does not verify without the sign-up password (R52)', async () => {
    const { email, token } = await pending();
    const b = w.browser();
    expect((await b.post('/auth/verify', { token })).status).toBe(400);
    refused(await b.post('/auth/verify', { token, password: OTHER_PASSWORD }));
    expect((await w.account(email))!.email_verified_at).toBeNull();
    expect(await w.signedIn(b)).toBe(false);
    expect(await w.passwordWorks(email, PASSWORD)).toBe(false);
  });

  it('never activates a password that somebody else planted (R52)', async () => {
    const email = uniqueEmail('victim');
    await w.signup(email, 'planted by the attacker');
    await w.signup(email, PASSWORD); // the owner of the address signs up too
    await w.mail.link(email, '/verify');
    await settle();
    for (const link of w.mail.links(email, '/verify')) {
      const token = new URLSearchParams(new URL(link).hash.slice(1)).get('token');
      await w.browser().post('/auth/verify', { token, password: PASSWORD });
    }
    expect(await w.passwordWorks(email, 'planted by the attacker')).toBe(false);
  });

  it('works once', async () => {
    const { token } = await pending();
    expect((await w.browser().post('/auth/verify', { token, password: PASSWORD })).status).toBe(200);
    refused(await w.browser().post('/auth/verify', { token, password: PASSWORD }));
  });

  it('works once when two requests arrive together', async () => {
    const { token } = await pending();
    const both = await Promise.all([1, 2].map(() => w.browser().post('/auth/verify', { token, password: PASSWORD })));
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('lasts 24 hours, to the limit', async () => {
    const first = await pending();
    expect(Math.abs((await lifetime(first.token)) - 24 * 3600)).toBeLessThan(60);
    await age(first.email);
    refused(await w.browser().post('/auth/verify', { token: first.token, password: PASSWORD }));
    const second = await pending();
    await age(second.email, 1);
    expect((await w.browser().post('/auth/verify', { token: second.token, password: PASSWORD })).status).toBe(200);
  });

  it('stores only a hash of the token', async () => {
    const { email, token } = await pending();
    const rows = await w.sql('SELECT * FROM account_tokens WHERE account_id = $1', [(await w.account(email))!.id]);
    expect(rows.map((r) => r.token_hash)).toContain(sha256(token));
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it('does not take over an existing account', async () => {
    const u = await w.user();
    await w.signup(u.email, OTHER_PASSWORD);
    await settle();
    expect(await w.passwordWorks(u.email, OTHER_PASSWORD)).toBe(false);
    expect(await w.passwordWorks(u.email, PASSWORD)).toBe(true);
  });
});

describe('passwords', () => {
  const COMMON = ['123456789012', 'password1234', 'passwordpassword'];

  it('need 12 characters and may not be common', async () => {
    for (const password of ['eleven-char', ...COMMON]) {
      const email = uniqueEmail();
      expect((await w.signup(email, password)).status, password).toBe(400);
      expect(await w.account(email), password).toBeUndefined();
    }
    expect((await w.signup(uniqueEmail(), 'twelve-chars')).status).toBe(200);
  });

  it('are held to the same rule at reset', async () => {
    const u = await w.user();
    await w.browser().post('/auth/forgot', { email: u.email });
    const token = await w.mail.token(u.email, '/reset');
    for (const password of ['eleven-char', ...COMMON]) {
      expect((await w.browser().post('/auth/reset', { token, password })).status, password).toBe(400);
    }
    expect(await w.passwordWorks(u.email, PASSWORD)).toBe(true);
  });

  it('are kept only as a salted scrypt hash', async () => {
    hashes.length = 0;
    const a = await pending();
    const b = await pending();
    const [first, second] = [(await w.account(a.email))!, (await w.account(b.email))!];
    expect(first.password_hash).toBeTruthy();
    expect(first.password_hash).not.toBe(second.password_hash);
    for (const plain of [PASSWORD, Buffer.from(PASSWORD).toString('base64'), Buffer.from(PASSWORD).toString('hex')]) {
      expect(JSON.stringify(first)).not.toContain(plain);
    }
    expect(hashes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(hashes.map((h) => h.salt)).size).toBe(hashes.length);
  });
});

describe('the same reply and work whether or not the email exists', () => {
  async function observe(run: () => Promise<Response>) {
    hashes.length = 0;
    const res = await run();
    return { reply: await answer(res), cookies: res.headers.getSetCookie(), work: hashes.map((h) => h.cost) };
  }

  it('sign-up', async () => {
    const u = await w.user();
    const known = await observe(() => w.signup(u.email));
    const unknown = await observe(() => w.signup(uniqueEmail()));
    expect(known).toEqual(unknown);
    expect(known.reply).toEqual([200, {}]);
    expect(known.work.length).toBeGreaterThan(0);
  });

  it('sign-in', async () => {
    const u = await w.user();
    const unverified = await pending();
    const googleOnly = uniqueEmail();
    await w.sql('INSERT INTO accounts (email, name, email_verified_at) VALUES ($1, $1, now())', [googleOnly]);
    const unknown = await observe(() => w.login(w.browser(), uniqueEmail(), OTHER_PASSWORD));
    expect(unknown.reply).toEqual([401, { error: 'unauthenticated' }]);
    expect(unknown.work.length).toBeGreaterThan(0);
    for (const [email, password] of [
      [u.email, OTHER_PASSWORD],
      [unverified.email, PASSWORD],
      [googleOnly, OTHER_PASSWORD],
    ] as const) {
      expect(await observe(() => w.login(w.browser(), email, password)), email).toEqual(unknown);
    }
  });

  it('forgot password', async () => {
    const u = await w.user();
    const stranger = uniqueEmail();
    const known = await observe(() => w.browser().post('/auth/forgot', { email: u.email }));
    const unknown = await observe(() => w.browser().post('/auth/forgot', { email: stranger }));
    expect(known).toEqual(unknown);
    expect(known.reply).toEqual([200, {}]);
    await w.mail.link(u.email, '/reset');
    await settle();
    expect(w.mail.links(stranger, '/reset')).toEqual([]);
    expect(await w.account(stranger)).toBeUndefined();
  });
});

describe('password reset', () => {
  async function asked() {
    const u = await w.user();
    expect((await w.browser().post('/auth/forgot', { email: u.email })).status).toBe(200);
    const link = await w.mail.link(u.email, '/reset');
    const token = await w.mail.token(u.email, '/reset');
    expect(link).toBe(resetLink(BASE, token));
    return { ...u, token };
  }
  const reset = (token: string, password = OTHER_PASSWORD) => w.browser().post('/auth/reset', { token, password });

  it('changes the password and ends every other session', async () => {
    const u = await asked();
    const second = w.browser();
    await w.login(second, u.email);
    expect((await reset(u.token)).status).toBe(200);
    expect(await w.signedIn(u.b)).toBe(false);
    expect(await w.signedIn(second)).toBe(false);
    expect(await w.passwordWorks(u.email, PASSWORD)).toBe(false);
    expect(await w.passwordWorks(u.email, OTHER_PASSWORD)).toBe(true);
  });

  it('works once, also when two requests arrive together', async () => {
    const u = await asked();
    const both = await Promise.all([reset(u.token), reset(u.token, 'yet another passphrase')]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    refused(await reset(u.token));
  });

  it('lasts 1 hour, to the limit', async () => {
    const late = await asked();
    expect(Math.abs((await lifetime(late.token)) - 3600)).toBeLessThan(60);
    await age(late.email);
    refused(await reset(late.token));
    const inTime = await asked();
    await age(inTime.email, 1);
    expect((await reset(inTime.token)).status).toBe(200);
  });

  it('stores only a hash, and takes no verification token', async () => {
    const u = await asked();
    const rows = await w.sql("SELECT * FROM account_tokens WHERE account_id = $1 AND purpose = 'reset'", [u.id]);
    expect(rows.map((r) => r.token_hash)).toEqual([sha256(u.token)]);
    const other = await pending();
    refused(await reset(other.token));
    refused(await w.browser().post('/auth/verify', { token: u.token, password: PASSWORD }));
  });
});

describe('sign-in limits', () => {
  const fail = (email: string, b = w.browser()) => w.login(b, email, OTHER_PASSWORD);
  // auth_attempts may not be updated by the app role, so ageing goes through the owner.
  const ageAttempts = (minutes: number) =>
    ownerQuery(w.t.ownerUrl, `UPDATE auth_attempts SET created_at = created_at - interval '${minutes} minutes'`);

  it('counts a failed attempt although it answered 401, under a hash (R44, R53)', async () => {
    await clearAttempts();
    const u = await w.user();
    await clearAttempts();
    const b = w.browser();
    expect((await fail(u.email, b)).status).toBe(401);
    const rows = await attempts();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.key_hash).not.toContain(u.email);
      expect(row.key_hash).not.toContain(b.ip);
      expect(row.key_hash.length).toBeGreaterThanOrEqual(32);
    }
  });

  it('answers 429 after 10 failures for one email, for 15 minutes', async () => {
    const u = await w.user();
    await clearAttempts();
    const b = w.browser(); // one address: 10 is the limit for an email and address together (R83)
    for (let i = 0; i < 10; i++) expect((await fail(i % 2 ? u.email : u.email.toUpperCase(), b)).status, `try ${i}`).toBe(401);
    expect(await answer(await w.login(b, u.email))).toEqual([429, { error: 'rate_limited' }]);
    expect(await w.signedIn(b)).toBe(false);
    await ageAttempts(14);
    expect((await w.login(b, u.email)).status).toBe(429);
    await ageAttempts(2);
    expect((await w.login(b, u.email)).status).toBe(200);
  });

  it('limits an unknown email in the same way', async () => {
    await clearAttempts();
    const email = uniqueEmail();
    const b = w.browser();
    for (let i = 0; i < 10; i++) expect((await fail(email, b)).status).toBe(401);
    expect((await fail(email, b)).status).toBe(429);
  });

  it('answers 429 after 50 failures from one address, whatever it claims to forward', async () => {
    await clearAttempts();
    const u = await w.user();
    await clearAttempts();
    const b = w.browser();
    for (let i = 0; i < 50; i++) {
      const res = await b.post('/auth/login', { email: uniqueEmail(), password: OTHER_PASSWORD }, {
        headers: { 'x-forwarded-for': `192.0.2.${i}` },
      });
      expect(res.status, `try ${i}`).toBe(401);
    }
    expect((await w.login(b, u.email)).status).toBe(429);
    expect((await w.login(w.browser(), u.email)).status).toBe(200);
  });

  it('lets no concurrent attempts slip past the email limit', async () => {
    await clearAttempts();
    const email = uniqueEmail();
    const b = w.browser();
    const all = await Promise.all(Array.from({ length: 30 }, () => fail(email, b)));
    const statuses = all.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(10);
    expect(statuses.filter((s) => s !== 401 && s !== 429)).toEqual([]);
  });

  it('lets no concurrent attempts slip past the address limit', async () => {
    await clearAttempts();
    const b = w.browser();
    const all = await Promise.all(Array.from({ length: 70 }, () => fail(uniqueEmail(), b)));
    const statuses = all.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(50);
    expect(statuses.filter((s) => s !== 401 && s !== 429)).toEqual([]);
  });
});

describe('the session cookie', () => {
  it('is HttpOnly, SameSite=Lax and, outside local development, Secure', async () => {
    const u = await w.user();
    const production = w.build(env({ NODE_ENV: 'production', PULSE_BASE_URL: 'https://pulse.test' }));
    const b = new Browser(production, 'https://pulse.test');
    expect((await w.login(b, u.email)).status).toBe(200);
    expect(b.cookies.size).toBe(1);
    const cookie = b.setCookies.at(-1)!;
    for (const attribute of [/;\s*HttpOnly/i, /;\s*SameSite=Lax/i, /;\s*Secure/i, /;\s*Path=\/(;|$)/i]) {
      expect(cookie).toMatch(attribute);
    }
    const maxAge = /max-age=(\d+)/i.exec(cookie)?.[1];
    if (maxAge) expect(Number(maxAge)).toBeLessThanOrEqual(12 * 3600);
  });

  it('is stored only as its hash, and is new at every sign-in', async () => {
    const u = await w.user();
    const b = w.browser();
    await w.login(b, u.email);
    const [value] = [...b.cookies.values()];
    const [name] = [...b.cookies.keys()];
    const rows = await w.sessions(u.email);
    expect(rows.map((r) => r.token_hash)).toContain(sha256(value!));
    expect(JSON.stringify(rows)).not.toContain(value);

    const fixed = w.browser();
    fixed.cookies.set(name!, 'chosen-by-somebody-else');
    await w.login(fixed, u.email);
    expect(fixed.cookies.get(name!)).not.toBe('chosen-by-somebody-else');
    expect(fixed.cookies.get(name!)).not.toBe(value);
  });

  it('expires after 12 hours, to the limit', async () => {
    const u = await w.user();
    const [s] = await w.sql(
      'SELECT extract(epoch FROM expires_at - created_at) AS s FROM sessions WHERE account_id = $1',
      [u.id],
    );
    expect(Math.abs(s!.s - 12 * 3600)).toBeLessThan(60);
    await w.sql("UPDATE sessions SET expires_at = clock_timestamp() + interval '1 minute' WHERE account_id = $1", [u.id]);
    expect(await w.signedIn(u.b)).toBe(true);
    await w.sql('UPDATE sessions SET expires_at = clock_timestamp() WHERE account_id = $1', [u.id]);
    expect(await answer(await u.b.get('/test/account'))).toEqual([401, { error: 'unauthenticated' }]);
  });

  it('is deleted by logout, and only that one', async () => {
    const u = await w.user();
    const other = w.browser();
    await w.login(other, u.email);
    const before = (await w.sessions(u.email)).length;
    const stolen = new Map(u.b.cookies);
    expect((await u.b.post('/auth/logout')).status).toBe(200);
    expect(await w.sessions(u.email)).toHaveLength(before - 1);
    expect(u.b.cookies.size).toBe(0);
    u.b.cookies = stolen;
    expect(await w.signedIn(u.b)).toBe(false);
    expect(await w.signedIn(other)).toBe(true);
  });
});

describe('a foreign Origin', () => {
  it('gets 403 from every public POST route, which then does nothing', async () => {
    const u = await w.user();
    const waiting = await pending();
    await w.browser().post('/auth/forgot', { email: u.email });
    const reset = await w.mail.token(u.email, '/reset');
    const email = uniqueEmail();
    const mails = w.mail.sent.length;
    const routes: [string, object][] = [
      ['/auth/signup', { email, name: 'X', password: PASSWORD }],
      ['/auth/verify', { token: waiting.token, password: PASSWORD }],
      ['/auth/login', { email: u.email, password: PASSWORD }],
      ['/auth/forgot', { email: u.email }],
      ['/auth/reset', { token: reset, password: OTHER_PASSWORD }],
      ['/auth/accept-invite', { token: 'x', password: PASSWORD }],
      ['/auth/logout', {}],
      ['/auth/switch-org', { orgId: '00000000-0000-4000-8000-000000000000' }],
      ['/api/orgs', { name: 'X' }],
    ];
    for (const [path, body] of routes) {
      for (const origin of EVIL_ORIGINS) {
        expect(await answer(await u.b.post(path, body, { origin })), `${path} from ${origin}`).toEqual([
          403,
          { error: 'forbidden' },
        ]);
      }
    }
    await settle();
    expect(await w.account(email)).toBeUndefined();
    expect((await w.account(waiting.email))!.email_verified_at).toBeNull();
    expect(w.mail.sent.length).toBe(mails);
    expect(await w.signedIn(u.b)).toBe(true);
    expect(await w.passwordWorks(u.email, PASSWORD)).toBe(true);
  });

  it('gets 403 from requireAccount and requirePerson on every changing method, not on GET', async () => {
    const admin = await w.org();
    for (const path of ['/test/account', '/test/person']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const origin of EVIL_ORIGINS) {
          expect((await admin.b.req(method, path, { origin })).status, `${method} ${path} from ${origin}`).toBe(403);
        }
        expect((await admin.b.req(method, path)).status, `${method} ${path}`).toBe(200);
      }
      expect((await admin.b.get(path, { headers: { origin: 'https://evil.test' } })).status).toBe(200);
    }
  });
});

describe('dev login', () => {
  it('signs in by email only when switched on', async () => {
    const u = await w.user();
    const path = `/auth/dev?email=${encodeURIComponent(u.email)}`;
    const off = w.browser();
    expect((await off.get(path)).status).toBe(404);
    expect(await w.signedIn(off)).toBe(false);
    const on = new Browser(w.build(env({ PULSE_DEV_LOGIN: '1' })));
    expect((await on.get(path)).status).toBeLessThan(400);
    expect(await w.signedIn(on)).toBe(true);
  });
});

describe('secrets', () => {
  it('never reach a log line', async () => {
    const logs = captureLogs();
    const u = await w.user();
    const secrets = [PASSWORD, OTHER_PASSWORD, ...u.b.cookies.values(), await w.mail.token(u.email, '/verify')];
    await w.browser().post('/auth/forgot', { email: u.email });
    const token = await w.mail.token(u.email, '/reset');
    await w.browser().post('/auth/reset', { token, password: OTHER_PASSWORD });
    await w.browser().post('/auth/reset', { token, password: OTHER_PASSWORD }); // refused
    await w.browser().post('/auth/verify', { token: secrets.at(-1), password: PASSWORD }); // refused
    await w.login(w.browser(), u.email, PASSWORD); // wrong now
    await w.browser().req('POST', '/auth/login', { body: undefined });
    await w.app.request('/auth/login', { method: 'POST', headers: { origin: BASE }, body: `{"password":"${PASSWORD}"` });
    for (const secret of [...secrets, token]) expect(logs()).not.toContain(secret);
  });
});
