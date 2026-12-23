import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { inspect } from 'node:util';
import { expect, vi } from 'vitest';
import { createSession } from '../../src/access/session.ts';
import { loadEnv } from '../../src/lib/env.ts';
import type { Mailer } from '../../src/lib/mailer.ts';
import { testApp } from '../helpers/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';

export const BASE = 'http://localhost:5180';
export const EVIL_ORIGINS = ['https://evil.test', 'null', 'http://localhost.evil.test:5180', 'http://localhost:9999'];
export const PASSWORD = 'correct horse battery staple';
export const OTHER_PASSWORD = 'another long passphrase 42';
export const CLIENT_ID = 'pulse-test.apps.google.test';
export const FOUNDERS = Array.from({ length: 8 }, (_, i) => `founder${i}@a.test`);

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const uniqueEmail = (name = 'user') => `${name}-${randomBytes(5).toString('hex')}@a.test`;
let hosts = 0;
export const freshIp = () => `10.${(hosts >> 8) & 255}.${hosts++ & 255}.7`;

export function env(extra: Record<string, string> = {}) {
  return loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://unused',
    PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    PULSE_SIGNUP_ALLOWLIST: FOUNDERS.join(','),
    PULSE_GOOGLE_CLIENT_ID: CLIENT_ID,
    PULSE_GOOGLE_CLIENT_SECRET: 'test-client-secret',
    ...extra,
  });
}

export type Mail = { to: string; subject: string; text: string };
export function fakeMailer() {
  const sent: Mail[] = [];
  const mailer: Mailer = { send: async (to, subject, text) => void sent.push({ to, subject, text }) };
  const links = (to: string, page: string) =>
    sent
      .filter((m) => m.to === to)
      .flatMap((m) => m.text.match(/https?:\/\/\S+/g) ?? [])
      .filter((l) => new URL(l).pathname === page);
  /** Mail may be sent after the reply, so wait for it. */
  const link = (to: string, page: '/verify' | '/reset' | '/invite', count = 1) =>
    vi.waitFor(
      () => {
        const found = links(to, page);
        expect(found.length, `mails to ${to} linking ${page}`).toBeGreaterThanOrEqual(count);
        return found.at(-1)!;
      },
      { timeout: 5000 },
    );
  const token = async (to: string, page: '/verify' | '/reset' | '/invite', count = 1) =>
    new URLSearchParams(new URL(await link(to, page, count)).hash.slice(1)).get('token')!;
  return { mailer, sent, links, link, token };
}

type Request = { body?: unknown; headers?: Record<string, string>; origin?: string | null };
type App = ReturnType<typeof testApp>['app'];

/** A cookie jar and a client address. */
export class Browser {
  cookies = new Map<string, string>();
  setCookies: string[] = [];
  readonly app: App;
  readonly ip: string;
  readonly base: string;
  constructor(app: App, base = BASE, ip = freshIp()) {
    this.app = app;
    this.base = base;
    this.ip = ip;
  }

  async req(method: string, path: string, { body, headers = {}, origin = this.base }: Request = {}) {
    const h: Record<string, string> = { ...headers };
    if (method !== 'GET' && origin !== null) h.origin = origin;
    if (this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await this.app.request(
      path,
      { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) },
      // What @hono/node-server puts in c.env; getConnInfo reads the address from it.
      { incoming: { socket: { remoteAddress: this.ip, remotePort: 40000, remoteFamily: 'IPv4' } } },
    );
    for (const line of res.headers.getSetCookie()) {
      this.setCookies.push(line);
      const [pair, ...attributes] = line.split(';');
      const at = pair!.indexOf('=');
      const name = pair!.slice(0, at).trim();
      const value = pair!.slice(at + 1).trim();
      const expired = attributes.some((a) => {
        const [k, v = ''] = a.trim().split('=');
        return (k!.toLowerCase() === 'max-age' && Number(v) <= 0) || (k!.toLowerCase() === 'expires' && Date.parse(v) <= Date.now());
      });
      if (expired || !value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }
  get = (path: string, o?: Request) => this.req('GET', path, o);
  post = (path: string, body: unknown = {}, o?: Request) => this.req('POST', path, { ...o, body });
  delete = (path: string, o?: Request) => this.req('DELETE', path, { body: {}, ...o });
}

export const answer = async (res: Response) => [res.status, await res.json().catch(() => null)] as const;
/** A refusal, whichever 4xx the code picks. */
export function refused(res: Response) {
  expect([400, 401, 403, 404, 409]).toContain(res.status);
}

export async function world() {
  const t: TestDb = await createTestDb();
  const mail = fakeMailer();
  const build = (settings = env()) => {
    const session = createSession({ db: t.db, env: settings });
    const { app } = testApp({ db: t.db, env: settings, mailer: mail.mailer, session });
    for (const method of ['get', 'post', 'patch', 'put', 'delete'] as const) {
      app[method]('/test/person', session.requirePerson, (c) => c.json({ ...c.var }));
      app[method]('/test/account', session.requireAccount, (c) => c.json({ ...c.var }));
    }
    return app;
  };
  const app = build();
  const browser = (ip?: string) => new Browser(app, BASE, ip);

  const sql = <T = Record<string, any>>(text: string, params: unknown[] = []) =>
    t.db.asPlatform((tx) => tx.query<T>(text, params));
  const inOrg = <T = Record<string, any>>(org: string, text: string, params: unknown[] = []) =>
    t.db.asOrg(org, (tx) => tx.query<T>(text, params));

  const account = async (email: string) => (await sql('SELECT * FROM accounts WHERE email = $1', [email]))[0];
  const sessions = async (email: string) =>
    sql('SELECT s.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE a.email = $1', [email]);

  const signup = (email: string, password = PASSWORD, b = browser()) =>
    b.post('/auth/signup', { email, name: 'Test Person', password });
  const login = (b: Browser, email: string, password = PASSWORD) => b.post('/auth/login', { email, password });
  const signedIn = async (b: Browser) => (await b.get('/test/account')).status === 200;
  /** Can this password sign in from a new browser? */
  const passwordWorks = async (email: string, password: string) => {
    const b = browser();
    await login(b, email, password);
    return signedIn(b);
  };

  /** A verified account, signed in. */
  async function user(email = uniqueEmail(), password = PASSWORD) {
    const b = browser();
    expect((await signup(email, password, b)).status).toBe(200);
    expect((await b.post('/auth/verify', { token: await mail.token(email, '/verify'), password })).status).toBe(200);
    expect((await login(b, email, password)).status).toBe(200);
    return { b, email, id: (await account(email))!.id as string };
  }

  /** An organization made straight in the database, with its admin's browser switched into it. */
  async function org(founder?: Awaited<ReturnType<typeof user>>) {
    const who = founder ?? (await user(uniqueEmail('admin')));
    const [row] = await sql<{ id: string }>('SELECT app.create_org($1, $2) AS id', [`Org ${uniqueEmail()}`, who.id]);
    const admin = row!.id;
    const [mine] = await sql<{ org_id: string }>('SELECT org_id FROM persons WHERE id = $1', [admin]);
    expect((await who.b.post('/auth/switch-org', { orgId: mine!.org_id })).status).toBe(200);
    return { ...who, org: mine!.org_id, person: admin };
  }

  /** An active member, put straight in the database. */
  async function member(orgId: string, accountId: string, email: string) {
    const [row] = await t.db.asOrg(orgId, async (tx) => {
      await insert(tx, 'persons', { org_id: orgId, account_id: accountId, email, status: 'active' });
      return tx.query<{ id: string }>('SELECT id FROM persons WHERE email = $1', [email]);
    });
    return row!.id;
  }

  return { t, mail, app, build, browser, sql, inOrg, account, sessions, signup, login, signedIn, passwordWorks, user, org, member };
}
export type World = Awaited<ReturnType<typeof world>>;

/** Everything written to the console from now on. */
export function captureLogs() {
  const lines: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' ')));
  }
  return () => lines.join('\n');
}

// An in-process Google: global fetch answers Google's discovery, key and token addresses, and nothing else.

const ISSUER = 'https://accounts.google.com';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export type Claims = { sub: string; email: string; email_verified: boolean; name?: string; nonce?: string; aud?: string; iss?: string; hd?: string };

export function fakeGoogle() {
  const codes = new Map<string, { claims: Claims; challenge: string; redirectUri: string }>();
  const issued: string[] = [];
  const json = (body: object, status = 200) => Response.json(body, { status });

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const address = url.origin + url.pathname;
    if (address === `${ISSUER}/.well-known/openid-configuration`) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/o/oauth2/v2/auth`,
        token_endpoint: 'https://oauth2.googleapis.com/token',
        jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (address === 'https://www.googleapis.com/oauth2/v3/certs') {
      return json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] });
    }
    if (address === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(String(init?.body ?? (input instanceof Request ? await input.text() : '')));
      const grant = codes.get(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      if (
        !grant ||
        form.get('grant_type') !== 'authorization_code' ||
        form.get('redirect_uri') !== grant.redirectUri ||
        createHash('sha256').update(verifier).digest('base64url') !== grant.challenge
      ) {
        return json({ error: 'invalid_grant' }, 400);
      }
      codes.delete(form.get('code')!);
      const now = Math.floor(Date.now() / 1000);
      const body = `${b64({ alg: 'RS256', kid: 'test' })}.${b64({ iss: ISSUER, aud: CLIENT_ID, iat: now, exp: now + 300, ...grant.claims })}`;
      const idToken = `${body}.${sign('sha256', Buffer.from(body), keys.privateKey).toString('base64url')}`;
      issued.push(idToken);
      return json({ access_token: 'fake-access-token', token_type: 'Bearer', expires_in: 300, id_token: idToken });
    }
    throw new Error(`unexpected outbound request: ${address}`);
  });

  /** Goes to /auth/google and returns where Google was asked to go. */
  async function start(b: Browser, path = '/auth/google') {
    const res = await b.get(path);
    expect([302, 303]).toContain(res.status);
    return new URL(res.headers.get('location')!);
  }
  /** The person consents at Google: the callback path the browser is sent back to. */
  function consent(to: URL, claims: Partial<Claims> & { email: string }) {
    const code = randomBytes(16).toString('hex');
    codes.set(code, {
      claims: {
        sub: `sub-${sha256(claims.email.toLowerCase()).slice(0, 16)}`,
        email_verified: true,
        name: 'Google Person',
        nonce: to.searchParams.get('nonce')!,
        ...claims,
      },
      challenge: to.searchParams.get('code_challenge')!,
      redirectUri: to.searchParams.get('redirect_uri')!,
    });
    return `/auth/google/callback?${new URLSearchParams({ code, state: to.searchParams.get('state')! })}`;
  }
  const signIn = async (b: Browser, claims: Partial<Claims> & { email: string }) => b.get(consent(await start(b), claims));
  return { start, consent, signIn, issued };
}
