import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BASE, captureLogs, CLIENT_ID, fakeGoogle, PASSWORD, uniqueEmail, world, type Browser, type Claims, type World,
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
afterEach(() => void vi.restoreAllMocks());

const within = (res: Response) => {
  expect([302, 303]).toContain(res.status);
  const to = new URL(res.headers.get('location')!, BASE);
  expect(to.origin).toBe(BASE);
  return to;
};

/** Sent back to the sign-in page with an error code, and not signed in (R37). */
async function turnedAway(b: Browser, res: Response) {
  const to = within(res);
  expect(to.pathname).toBe('/login');
  expect(to.hash).toMatch(/^#error=(invalid|unauthenticated|forbidden|not_found|conflict|rate_limited|internal)$/);
  expect(await w.signedIn(b)).toBe(false);
}

describe('starting', () => {
  it('sends the browser to Google with state, nonce and PKCE, and back only to us (R42)', async () => {
    const to = await google.start(w.browser(), '/auth/google?token=an-invite-token&next=https://evil.test');
    expect(to.origin).toBe('https://accounts.google.com');
    const q = to.searchParams;
    expect(q.get('client_id')).toBe(CLIENT_ID);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('redirect_uri')).toBe(`${BASE}/auth/google/callback`);
    expect(q.get('scope')!.split(' ')).toEqual(expect.arrayContaining(['openid', 'email']));
    expect(q.get('code_challenge_method')).toBe('S256');
    for (const name of ['state', 'nonce', 'code_challenge']) expect(q.get(name)!.length, name).toBeGreaterThanOrEqual(16);
    expect(to.href).not.toContain('an-invite-token');
    expect(to.href).not.toContain('evil.test');
    const again = await google.start(w.browser());
    for (const name of ['state', 'nonce', 'code_challenge']) expect(again.searchParams.get(name)).not.toBe(q.get(name));
  });

  it('takes its own address from the settings, not from the request', async () => {
    const res = await w.app.request('http://evil.test/auth/google', {
      headers: { host: 'evil.test', 'x-forwarded-host': 'evil.test' },
    });
    expect(new URL(res.headers.get('location')!).searchParams.get('redirect_uri')).toBe(`${BASE}/auth/google/callback`);
  });
});

describe('signing in', () => {
  it('creates a verified account without a password and signs in, staying on our site', async () => {
    const email = uniqueEmail();
    const b = w.browser();
    const to = within(await b.get(`${google.consent(await google.start(b, '/auth/google?next=//evil.test'), { email })}&next=https://evil.test`));
    expect(to.pathname).not.toBe('/login');
    expect(to.search).toBe('');
    expect(await w.signedIn(b)).toBe(true);
    const account = (await w.account(email))!;
    expect(account.google_sub).toBeTruthy();
    expect(account.email_verified_at).not.toBeNull();
    expect(account.password_hash).toBeNull();
  });

  it('finds the same account next time', async () => {
    const email = uniqueEmail();
    await google.signIn(w.browser(), { email });
    const id = (await w.account(email))!.id;
    const b = w.browser();
    await google.signIn(b, { email });
    expect(await w.signedIn(b)).toBe(true);
    expect((await w.account(email))!.id).toBe(id);
  });

  it('links to a verified account and keeps its password', async () => {
    const u = await w.user();
    const b = w.browser();
    await google.signIn(b, { email: u.email.toUpperCase(), hd: 'a.test' }); // R82
    expect(await w.signedIn(b)).toBe(true);
    const account = (await w.account(u.email))!;
    expect(account.id).toBe(u.id);
    expect(account.google_sub).toBeTruthy();
    expect(await w.passwordWorks(u.email, PASSWORD)).toBe(true);
  });

  it('removes a planted password and sessions from an unverified account before linking it', async () => {
    const email = uniqueEmail('victim');
    await w.signup(email, 'planted by the attacker');
    const planted = (await w.account(email))!;
    await w.sql(
      "INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ('planted-session', $1, now() + interval '1 hour')",
      [planted.id],
    );
    const b = w.browser();
    await google.signIn(b, { email });
    expect(await w.signedIn(b)).toBe(true);
    const account = (await w.account(email))!;
    expect(account.password_hash).toBeNull();
    expect(account.email_verified_at).not.toBeNull();
    expect(await w.sql("SELECT 1 FROM sessions WHERE token_hash = 'planted-session'")).toEqual([]);
    expect(await w.passwordWorks(email, 'planted by the attacker')).toBe(false);
  });
});

describe('refused, with no session', () => {
  async function nothing(claims: Partial<Claims>) {
    const email = uniqueEmail();
    const b = w.browser();
    await turnedAway(b, await google.signIn(b, { email, ...claims }));
    expect(await w.account(email)).toBeUndefined();
  }

  it('email_verified false', () => nothing({ email_verified: false }));
  it('wrong nonce', () => nothing({ nonce: 'some-other-nonce-value' }));
  it('wrong audience', () => nothing({ aud: 'somebody-else.apps.google.test' }));
  it('wrong issuer', () => nothing({ iss: 'https://evil.test' }));

  it('email_verified false for an existing account, which stays as it was', async () => {
    const u = await w.user();
    const b = w.browser();
    await turnedAway(b, await google.signIn(b, { email: u.email, email_verified: false }));
    expect((await w.account(u.email))!.google_sub).toBeNull();
  });

  it('wrong state', async () => {
    const b = w.browser();
    const path = google.consent(await google.start(b), { email: uniqueEmail() });
    await turnedAway(b, await b.get(path.replace(/state=[^&]+/, 'state=some-other-state-value')));
  });

  it('a callback in another browser than the one that started', async () => {
    const attacker = w.browser();
    const path = google.consent(await google.start(attacker), { email: uniqueEmail() });
    const victim = w.browser();
    await turnedAway(victim, await victim.get(path));
    const busy = w.browser(); // has a flow of its own
    await google.start(busy);
    await turnedAway(busy, await busy.get(path));
  });

  it('a nonce from another browser’s flow', async () => {
    const other = await google.start(w.browser());
    await nothing({ nonce: other.searchParams.get('nonce')! });
  });

  it('a callback used twice', async () => {
    const b = w.browser();
    const path = google.consent(await google.start(b), { email: uniqueEmail() });
    const copy = new Map(b.cookies);
    await b.get(path);
    const replay = w.browser();
    replay.cookies = copy;
    await turnedAway(replay, await replay.get(path));
  });

  it('when Google reports an error, or sends nothing', async () => {
    const b = w.browser();
    const to = await google.start(b);
    await turnedAway(b, await b.get(`/auth/google/callback?error=access_denied&state=${to.searchParams.get('state')}`));
    await turnedAway(b, await b.get('/auth/google/callback'));
  });
});

describe('secrets', () => {
  it('never reach a log line', async () => {
    const logs = captureLogs();
    const b = w.browser();
    const to = await google.start(b);
    const path = google.consent(to, { email: uniqueEmail() });
    await b.get(path);
    const bad = w.browser();
    const wrong = google.consent(await google.start(bad), { email: uniqueEmail(), aud: 'x' });
    await bad.get(wrong);
    const codes = [path, wrong].map((p) => new URL(p, BASE).searchParams.get('code')!);
    for (const secret of [...codes, ...google.issued, ...b.cookies.values(), 'test-client-secret']) {
      expect(logs()).not.toContain(secret);
    }
  });
});
