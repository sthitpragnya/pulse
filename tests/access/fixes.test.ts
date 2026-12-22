import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { hashPassword, verifyPassword } from '../../src/access/passwords.ts';
import { ownerQuery } from '../helpers/db.ts';
import {
  answer, Browser, captureLogs, env, fakeGoogle, OTHER_PASSWORD, PASSWORD, sha256, uniqueEmail, world, type World,
} from './helpers.ts';

let w: World;
let google: ReturnType<typeof fakeGoogle>;
beforeAll(async () => {
  google = fakeGoogle();
  w = await world();
});
afterAll(async () => {
  await w?.t.drop();
  vi.unstubAllGlobals();
});
beforeEach(() => w.sql('DELETE FROM auth_attempts'));
afterEach(() => void vi.restoreAllMocks());

const settle = () => new Promise((r) => setTimeout(r, 300));
const location = (res: Response) => res.headers.get('location')!;
const fail = (b: Browser, email: string) => w.login(b, email, OTHER_PASSWORD);
const forgot = (email: string, b = w.browser()) => b.post('/auth/forgot', { email });
async function reset(email: string, password = OTHER_PASSWORD) {
  await forgot(email);
  const token = await w.mail.token(email, '/reset');
  expect((await w.browser().post('/auth/reset', { token, password })).status).toBe(200);
}
/** Runs `request` while a change to the database is made but not yet committed, then commits. */
async function duringOpenChange(change: string, params: unknown[], request: () => Promise<Response>) {
  const owner = new pg.Client({ connectionString: w.t.ownerUrl });
  await owner.connect();
  try {
    await owner.query('BEGIN');
    await owner.query(change, params);
    let done = false;
    const response = request().finally(() => (done = true));
    // Commit once the request waits for our lock, or has finished without waiting.
    await vi.waitFor(async () => {
      const waiting = await owner.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      expect(done || waiting.rowCount! > 0).toBe(true);
    }, { timeout: 30_000 });
    await owner.query('COMMIT');
    return await response;
  } finally {
    await owner.end();
  }
}
/** A browser whose address reaches the server through one proxy. */
function behindProxy() {
  const app = w.build(env({ PULSE_PROXY_HOPS: '1' }));
  return (address: string, email: string) =>
    new Browser(app).post('/auth/login', { email, password: OTHER_PASSWORD }, { headers: { 'x-forwarded-for': address } });
}

describe('Google linking (R82)', () => {
  it.each([
    ['a gmail.com address', () => `${uniqueEmail().split('@')[0]}@gmail.com`, {}, true],
    ['a Workspace address', () => uniqueEmail(), { hd: 'a.test' }, true],
    ['any other address', () => uniqueEmail(), {}, false],
  ])('links a confirmed account only when Google answers for %s', async (_, address, claims, linked) => {
    const u = await w.user(address());
    const b = w.browser();
    const res = await google.signIn(b, { email: u.email, ...claims });
    expect(await w.signedIn(b)).toBe(linked);
    expect(!!(await w.account(u.email))!.google_sub).toBe(linked);
    if (!linked) expect(location(res)).toContain('#error=conflict');
  });

  it('refuses a second Google identity for an account', async () => {
    const email = uniqueEmail();
    await google.signIn(w.browser(), { email, hd: 'a.test', sub: 'first' });
    const b = w.browser();
    expect(location(await google.signIn(b, { email, hd: 'a.test', sub: 'second' }))).toContain('#error=conflict');
    expect(await w.signedIn(b)).toBe(false);
    expect((await w.account(email))!.google_sub).toBe('first');
  });

  it('is unlinked by a password reset', async () => {
    const email = uniqueEmail();
    await google.signIn(w.browser(), { email }); // made by whoever held the address then
    await reset(email);
    expect((await w.account(email))!.google_sub).toBeNull();
    const b = w.browser();
    await google.signIn(b, { email });
    expect(await w.signedIn(b)).toBe(false);
  });

  it('refuses an address that is not plain ASCII', async () => {
    const u = await w.user(`k${uniqueEmail()}`);
    const b = w.browser();
    await google.signIn(b, { email: `\u212A${u.email.slice(1)}`, hd: 'a.test' });
    expect(await w.signedIn(b)).toBe(false);
    expect((await w.account(u.email))!.google_sub).toBeNull();
  });

  it('signs both in when two first sign-ins arrive together', async () => {
    for (let i = 0; i < 3; i++) {
      const email = uniqueEmail();
      const browsers = [w.browser(), w.browser()];
      await Promise.all(browsers.map((b) => google.signIn(b, { email })));
      for (const b of browsers) expect(await w.signedIn(b)).toBe(true);
    }
  });

  it('reports our own fault as internal and logs it', async () => {
    await ownerQuery(w.t.ownerUrl, "ALTER TABLE accounts ADD CONSTRAINT boom CHECK (name <> 'boom')");
    const logs = captureLogs();
    const res = await google.signIn(w.browser(), { email: uniqueEmail(), name: 'boom' });
    vi.restoreAllMocks();
    expect(location(res)).toContain('#error=internal');
    expect(logs()).toContain('"level":"error"');
    expect(location(await google.signIn(w.browser(), { email: uniqueEmail(), nonce: 'wrong-nonce-value' }))).toContain(
      '#error=unauthenticated',
    );
  });
});

describe('the hash queue', () => {
  it('is not filled by made-up reset tokens', async () => {
    const all = await Promise.all(
      Array.from({ length: 150 }, () => w.browser().post('/auth/reset', { token: 'made-up', password: PASSWORD })),
    );
    expect(new Set(all.map((r) => r.status))).toEqual(new Set([400]));
  });

  it('counts nothing for a sign-in it never checked', async () => {
    const u = await w.user();
    await w.sql('DELETE FROM auth_attempts');
    const busy = Array.from({ length: 102 }, () => verifyPassword(PASSWORD, null));
    const res = await w.login(w.browser(), u.email);
    await Promise.allSettled(busy);
    expect(res.status).toBe(429);
    expect(await w.sql('SELECT * FROM auth_attempts')).toEqual([]);
  });

  it('keeps a share for sign-in (R69)', async () => {
    const u = await w.user();
    const busy = Array.from({ length: 110 }, () => hashPassword(PASSWORD).catch(() => ''));
    const res = await w.login(w.browser(), u.email);
    await Promise.all(busy);
    expect(res.status).toBe(200);
  });
});

describe('common passwords (R84)', () => {
  it.each([
    'Password123!', 'Passw0rd123!', 'Welcome2024!', '123456789123', '1234567891011', 'aaaaaaaaaaaa', 'iloveyou12345',
    'admin123456789', 'qwertyuiopasdf', '1q2w3e4r5t6y7u', '2024 P@ssword 2024',
  ])('refuses %s', async (password) => {
    expect((await w.signup(uniqueEmail(), password)).status).toBe(400);
  });

  it.each([
    'Liverpool2024!', 'Charlie12345!', 'PasswordPassword1!', '2024-september-!', 'Wednesday!2024', 'master-7391-5582-0047',
    'P4ssw0rd2024!', '@dmin1234567', 'Pa$$w0rd2024!', 'W3lcome2024!', '!!!!!!!!!!!!', '202420242024', 'abababababab-ab',
  ])('refuses the common word in %s', async (password) => {
    expect((await w.signup(uniqueEmail(), password)).status).toBe(400);
  });

  it('says what to do instead', async () => {
    expect((await answer(await w.signup(uniqueEmail(), 'Liverpool2024!')))[1]).toMatchObject({
      message: expect.stringContaining('three or more unrelated words'),
    });
  });

  it.each([
    'my password is a heron', 'correct horse battery staple', 'summer winter spring autumn', 'the admin eats 7 plums',
    'зелёная лампа тихо поёт', 'नीला हाथी चाय पीता है', '青い象はお茶をゆっくり飲みます',
  ])(
    'keeps the passphrase %s',
    async (password) => {
      expect((await w.signup(uniqueEmail(), password)).status).toBe(200);
    },
  );

  it('bundles no entry that could be an email address', () => {
    for (const file of ['common-passwords.txt', 'common-words.txt']) {
      const text = readFileSync(new URL(`../../src/access/${file}`, import.meta.url), 'utf8');
      expect(text.split('\n').filter((line) => line.includes('@')), file).toEqual([]);
    }
  });
});

describe('sign-in limits (R83)', () => {
  it('do not lock a person out from another address, up to 100 for the email', async () => {
    const u = await w.user();
    const attacker = w.browser();
    for (let i = 0; i < 10; i++) expect((await fail(attacker, u.email)).status).toBe(401);
    expect((await fail(attacker, u.email)).status).toBe(429);
    expect((await w.login(w.browser(), u.email)).status).toBe(200);
    for (let i = 0; i < 90; i++) expect((await fail(w.browser(), u.email)).status, `try ${i}`).toBe(401);
    expect((await w.login(w.browser(), u.email)).status).toBe(429);
    await reset(u.email, PASSWORD); // a completed reset lifts it
    expect((await w.login(attacker, u.email)).status).toBe(200);
  });

  it('take the count back after a success', async () => {
    const u = await w.user();
    const b = w.browser();
    for (let i = 0; i < 12; i++) expect((await w.login(b, u.email)).status).toBe(200);
  });

  it.each([
    ['ports', (i: number) => `203.0.113.7:${4000 + i}`],
    ['an IPv6 /64', (i: number) => `2001:db8:1:2::${(i + 1).toString(16)}`],
    ['IPv6 with ports', (i: number) => `[2001:db8:1:3::${(i + 1).toString(16)}]:443`],
  ])('cannot be avoided with %s', async (_, address) => {
    const from = behindProxy();
    for (let i = 0; i < 50; i++) expect((await from(address(i), uniqueEmail())).status).toBe(401);
    expect((await from(address(50), uniqueEmail())).status).toBe(429);
  });

  it('keep IPv4-mapped addresses apart', async () => {
    const from = behindProxy();
    await from('::ffff:203.0.113.8', uniqueEmail());
    const [row] = await w.sql("SELECT key_hash FROM auth_attempts WHERE kind = 'login_ip'");
    expect(row!.key_hash).toBe(sha256('203.0.113.8'));
  });
});

describe('mail limits (R69)', () => {
  const mails = (to: string) => w.mail.sent.filter((m) => m.to === to).length;

  it('send 5 an hour to an email, also when asked at once, with the usual reply', async () => {
    const u = await w.user();
    await w.sql('DELETE FROM auth_attempts');
    const before = mails(u.email);
    const replies = await Promise.all(Array.from({ length: 12 }, () => forgot(u.email)));
    for (const res of replies) expect(await answer(res)).toEqual([200, {}]);
    await settle();
    expect(mails(u.email) - before).toBe(5);
  });

  it('count sign-ups and forgotten passwords apart, so neither blocks the other', async () => {
    const email = uniqueEmail();
    for (let i = 0; i < 6; i++) expect(await answer(await w.signup(email))).toEqual([200, {}]);
    await settle();
    expect(mails(email)).toBe(5);
    await forgot(email);
    await w.mail.link(email, '/reset');
  });

  it('count an unknown email like a known one', async () => {
    const u = await w.user();
    const count = async (email: string) => {
      await w.sql('DELETE FROM auth_attempts');
      for (let i = 0; i < 6; i++) await forgot(email);
      return (await w.sql('SELECT kind FROM auth_attempts ORDER BY kind')).map((r) => r.kind);
    };
    expect(await count(uniqueEmail())).toEqual(await count(u.email));
  });

  it('leave the account and its link alone past the limit', async () => {
    const email = uniqueEmail();
    for (let i = 0; i < 5; i++) await w.signup(email);
    const token = await w.mail.token(email, '/verify', 5);
    await w.signup(email, OTHER_PASSWORD);
    expect((await w.browser().post('/auth/verify', { token, password: PASSWORD })).status).toBe(200);
  });

  it('send 20 an hour for one address', async () => {
    const b = w.browser();
    const emails = Array.from({ length: 22 }, () => uniqueEmail());
    for (const email of emails) expect((await b.post('/auth/signup', { email, name: 'N', password: PASSWORD })).status).toBe(200);
    await settle();
    expect(emails.map(mails).reduce((a, n) => a + n)).toBe(20);
  });

  it('invite one email 5 times a day, and 200 times a day for an organization', async () => {
    const admin = await w.org();
    const invite = async (email: string) => answer(await admin.b.post('/api/admin/people', { email }));
    const email = uniqueEmail();
    for (let i = 0; i < 5; i++) expect((await invite(email))[0]).toBe(200);
    expect(await invite(email)).toEqual([429, { error: 'rate_limited' }]);
    for (let i = 5; i < 200; i++) expect((await invite(uniqueEmail()))[0], `invite ${i}`).toBe(200);
    expect(await invite(uniqueEmail())).toEqual([429, { error: 'rate_limited' }]);
  });
});

describe('tries with a link’s token (R69)', () => {
  it('are limited to 30 for one address across confirm, reset and accept, before any hashing', async () => {
    const email = uniqueEmail();
    await w.signup(email);
    const token = await w.mail.token(email, '/verify');
    const b = w.browser();
    const tries = [
      () => b.post('/auth/verify', { token, password: OTHER_PASSWORD }),
      () => b.post('/auth/reset', { token: 'made-up', password: PASSWORD }),
      () => b.post('/auth/accept-invite', { token: 'made-up', name: 'N', password: PASSWORD }),
    ];
    const statuses = (await Promise.all(Array.from({ length: 45 }, (_, i) => tries[i % 3]!()))).map((r) => r.status);
    expect(statuses.filter((s) => s !== 429)).toHaveLength(30);
    for (const attempt of tries) expect(await answer(await attempt())).toEqual([429, { error: 'rate_limited' }]);
    expect((await w.browser().post('/auth/verify', { token, password: PASSWORD })).status).toBe(200);
  });

  it('cannot keep other people out of the hash queue', async () => {
    const email = uniqueEmail();
    await w.signup(email);
    const token = await w.mail.token(email, '/verify');
    const b = w.browser();
    let refused = 0;
    const flood = Array.from({ length: 150 }, async () => {
      if ((await b.post('/auth/verify', { token, password: OTHER_PASSWORD })).status === 429) refused++;
    });
    // The first refusal: the flooder has been stopped, by the limit or else by a full queue.
    await vi.waitFor(() => expect(refused).toBeGreaterThan(0), { timeout: 30_000, interval: 5 });
    expect((await w.signup(uniqueEmail())).status).toBe(200);
    await Promise.all(flood);
  });
});

it('does not keep a Google sign-in that a reset is unlinking', async () => {
  const email = uniqueEmail();
  await google.signIn(w.browser(), { email });
  const b = w.browser();
  const callback = google.consent(await google.start(b), { email });
  await duringOpenChange('UPDATE accounts SET google_sub = NULL WHERE email = $1', [email], () => b.get(callback));
  expect(await w.signedIn(b)).toBe(false);
});

it('lets no simultaneous attempts slip past 100 for an email', async () => {
  const email = uniqueEmail();
  await w.sql("INSERT INTO auth_attempts (kind, key_hash) SELECT 'login_email', $1 FROM generate_series(1, 90)", [sha256(email)]);
  const all = await Promise.all(Array.from({ length: 30 }, () => fail(w.browser(), email)));
  expect(all.filter((r) => r.status === 401)).toHaveLength(10);
});

it('takes an invitation back off the count when its mail fails', async () => {
  const admin = await w.org();
  const email = uniqueEmail();
  const invite = async () => (await admin.b.post('/api/admin/people', { email })).status;
  captureLogs();
  const down = vi.spyOn(w.mail.mailer, 'send').mockRejectedValue(new Error('mail is down'));
  for (let i = 0; i < 6; i++) expect(await invite()).toBe(500);
  down.mockRestore();
  vi.restoreAllMocks();
  expect(await invite()).toBe(200);
});

describe('tries that succeed or name a weak password (R69)', () => {
  const tried = async () => (await w.sql("SELECT 1 FROM auth_attempts WHERE kind = 'token_ip'")).length;

  it('let a whole office of 35 join from one address, each refused a password first', async () => {
    const admin = await w.org();
    const office = w.browser().ip;
    for (let i = 0; i < 35; i++) {
      const email = uniqueEmail();
      expect((await admin.b.post('/api/admin/people', { email })).status).toBe(200);
      const token = await w.mail.token(email, '/invite');
      const b = w.browser(office);
      const accept = async (password: string) => (await b.post('/auth/accept-invite', { token, name: 'N', password })).status;
      expect(await accept('Liverpool2024!'), `person ${i}`).toBe(400);
      expect(await accept(PASSWORD), `person ${i}`).toBe(200);
    }
    expect(await tried()).toBe(0);
  });

  it('are not counted at confirm and reset either', async () => {
    const email = uniqueEmail();
    await w.signup(email);
    const b = w.browser();
    expect((await b.post('/auth/verify', { token: await w.mail.token(email, '/verify'), password: PASSWORD })).status).toBe(200);
    await forgot(email);
    const token = await w.mail.token(email, '/reset');
    for (let i = 0; i < 35; i++) expect((await b.post('/auth/reset', { token, password: 'Liverpool2024!' })).status).toBe(400);
    expect((await b.post('/auth/reset', { token, password: OTHER_PASSWORD })).status).toBe(200);
    expect(await tried()).toBe(0);
  });
});

describe('old rows', () => {
  it('are deleted: attempts after a day, sessions and tokens once expired', async () => {
    const u = await w.user();
    await forgot(u.email);
    await w.sql("INSERT INTO auth_attempts (kind, key_hash, created_at) VALUES ('old', 'x', now() - interval '25 hours')");
    await w.sql('UPDATE sessions SET expires_at = now() WHERE account_id = $1', [u.id]);
    await w.sql('UPDATE account_tokens SET expires_at = now() WHERE account_id = $1', [u.id]);
    await forgot(uniqueEmail());
    expect(await w.sql("SELECT 1 FROM auth_attempts WHERE kind = 'old'")).toEqual([]);
    expect(await w.sessions(u.email)).toEqual([]);
    expect(await w.sql('SELECT 1 FROM account_tokens WHERE account_id = $1', [u.id])).toEqual([]);
  });
});

it('gives an unconfirmed account its email as name when a reset confirms it', async () => {
  const email = uniqueEmail();
  await w.browser().post('/auth/signup', { email, name: 'Chosen By A Stranger', password: PASSWORD });
  await reset(email);
  expect((await w.account(email))!.name).toBe(email);
});

it('creates an organization with its time zone in one step', async () => {
  const u = await w.user();
  const create = (zone: string) => w.sql('SELECT app.create_org($1, $2, $3) AS id', ['Zoned', u.id, zone]);
  const count = async () => (await w.sql('SELECT id FROM orgs')).length;
  const before = await count();
  await expect(create('Not/AZone')).rejects.toThrow();
  expect(await count()).toBe(before);
  const [made] = await create('Asia/Kolkata');
  expect((await w.sql('SELECT time_zone FROM persons WHERE id = $1', [made!.id]))[0]!.time_zone).toBe('Asia/Kolkata');
});

describe('sessions', () => {
  it('replaces the browser’s previous one at sign-in', async () => {
    const u = await w.user();
    await w.login(u.b, u.email);
    expect(await w.sessions(u.email)).toHaveLength(1);
  });

  it('does not sign in with a password that a reset is replacing', async () => {
    const u = await w.user();
    const res = await duringOpenChange("UPDATE accounts SET password_hash = 'scrypt1$AAAA$AAAA' WHERE id = $1", [u.id], () =>
      w.login(w.browser(), u.email),
    );
    expect(res.status).toBe(401);
  });

  it('brings no old session back when a removed person joins again', async () => {
    const admin = await w.org();
    const u = await w.user();
    const person = await w.member(admin.org, u.id, u.email);
    await u.b.post('/auth/switch-org', { orgId: admin.org });
    await w.inOrg(admin.org, "UPDATE persons SET status = 'removed' WHERE id = $1", [person]);
    expect((await admin.b.post('/api/admin/people', { email: u.email })).status).toBe(200);
    const token = await w.mail.token(u.email, '/invite');
    const b = w.browser();
    await w.login(b, u.email);
    expect((await b.post('/auth/accept-invite', { token })).status).toBe(200);
    expect((await u.b.get('/test/person')).status).toBe(401);
  });
});
