// Helpers that drive the app the way Slack and a browser do.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { toolsErrorLink } from '../../src/contracts/paths.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { testApp, type SignedIn } from '../helpers/app.ts';
import type { TestDb } from '../helpers/db.ts';
import { createAccount, createOrg, insert } from '../helpers/seed.ts';
import { slack, type SlackUser } from './fake.ts';

export * from './fake.ts';

export const SIGNING_SECRET = 'test-signing-secret';
export const CLIENT_SECRET = 'test-client-secret';
export const BASE = 'http://localhost:5180';

export const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unused',
  PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
  PULSE_SLACK_CLIENT_ID: '111.222',
  PULSE_SLACK_CLIENT_SECRET: CLIENT_SECRET,
  PULSE_SLACK_SIGNING_SECRET: SIGNING_SECRET,
});

export function resetSlack() {
  slack.teams.clear();
  slack.codes.clear();
  slack.calls.length = 0;
  slack.failing.clear();
  slack.revoked.clear();
  slack.held = null;
  // Nothing may reach the real Slack by another road.
  vi.stubGlobal('fetch', async () => {
    throw new Error('a real network call');
  });
}

const rand = () => randomBytes(5).toString('hex');

export function addTeam(teamId = `T${rand()}`) {
  slack.teams.set(teamId, { token: `xoxb-test-${teamId}-${rand()}`, users: new Map() });
  return teamId;
}
export const tokenOf = (teamId: string) => slack.teams.get(teamId)!.token;

/** What Slack does to the token when the app is removed there. */
export const killToken = (teamId: string) => slack.revoked.set(tokenOf(teamId), 'account_inactive');
/** A reinstall after that gets a new one. */
export const newToken = (teamId: string) => void (slack.teams.get(teamId)!.token = `xoxb-test-${teamId}-${rand()}`);

export function addUser(teamId: string, email: string | undefined, over: Partial<SlackUser> = {}): string {
  const id = over.id ?? `U${rand()}`;
  slack.teams.get(teamId)!.users.set(id, {
    id,
    team_id: teamId,
    deleted: false,
    is_bot: false,
    is_restricted: false,
    is_ultra_restricted: false,
    is_stranger: false,
    is_email_confirmed: true,
    profile: email === undefined ? {} : { email },
    ...over,
  });
  return id;
}

export type Org = { org: string; admin: string; adminEmail: string };

export async function newOrg(t: TestDb): Promise<Org> {
  const adminEmail = `admin-${rand()}@a.test`;
  return { ...(await createOrg(t.db, `Org ${rand()}`, adminEmail)), adminEmail };
}

export async function addPerson(
  t: TestDb,
  o: Org,
  { email = `p-${rand()}@a.test`, status = 'active' }: { email?: string; status?: 'active' | 'invited' } = {},
) {
  const id = randomUUID();
  const account = status === 'active' ? await accountFor(t, email) : null;
  await t.db.asOrg(o.org, (tx) =>
    insert(tx, 'persons', { id, org_id: o.org, account_id: account, email, status }),
  );
  return { id, email };
}
// Accounts are global: one email, one account, however many organizations.
const accounts = new Map<string, string>();
async function accountFor(t: TestDb, email: string) {
  const key = `${t.ownerUrl} ${email}`;
  if (!accounts.has(key)) accounts.set(key, await createAccount(t.db, email));
  return accounts.get(key)!;
}

export const setStatus = (t: TestDb, o: Org, personId: string, status: string) =>
  t.db.asOrg(o.org, (tx) => tx.query('UPDATE persons SET status = $2 WHERE id = $1', [personId, status]));

export const appFor = (t: TestDb, as: SignedIn = null) => testApp({ db: t.db, env, as });
export const session = (o: Org, personId = o.admin): SignedIn => ({ accountId: randomUUID(), personId, orgId: o.org });

/** GET /slack/install, keeping what the browser would keep. */
export async function startInstall(t: TestDb, o: Org, personId = o.admin) {
  const res = await appFor(t, session(o, personId)).app.request('/slack/install');
  const location = res.headers.get('location') ?? '';
  const setCookie = res.headers.getSetCookie();
  return {
    res,
    location,
    setCookie,
    cookie: setCookie.map((c) => c.split(';')[0]).join('; '),
    state: location.startsWith('https://slack.com/') ? new URL(location).searchParams.get('state')! : '',
  };
}

export async function callback(t: TestDb, as: SignedIn, query: Record<string, string>, cookie: string) {
  return appFor(t, as).app.request(`/slack/oauth?${new URLSearchParams(query)}`, {
    headers: cookie ? { cookie } : {},
  });
}

export function codeFor(teamId: string) {
  const code = `code-${rand()}`;
  slack.codes.set(code, teamId);
  return code;
}

export async function install(t: TestDb, o: Org, teamId: string) {
  const { state, cookie } = await startInstall(t, o);
  return callback(t, session(o), { code: codeFor(teamId), state }, cookie);
}

export async function installed(t: TestDb, o: Org, teamId = addTeam()) {
  const res = await install(t, o, teamId);
  expectSuccess(res);
  return teamId;
}

export function expectSuccess(res: Response) {
  expect(res.status).toBe(302);
  const location = res.headers.get('location')!;
  expect(location.startsWith(`${BASE}/admin/tools`)).toBe(true);
  expect(location).not.toContain('error=');
}

/** The redirect of R37; returns the error code. */
export function errorCode(res: Response): string {
  expect(res.status).toBe(302);
  const location = res.headers.get('location')!;
  const code = location.split('#error=')[1]!;
  expect(location).toBe(toolsErrorLink(BASE, code as any));
  expect(['invalid', 'unauthenticated', 'forbidden', 'not_found', 'conflict', 'internal']).toContain(code);
  return code;
}

export const workspaces = (t: TestDb, o: Org) =>
  t.db.asOrg(o.org, (tx) =>
    tx.query<{ team_id: string; bot_token_encrypted: Buffer | null; removed_at: Date | null; installed_by: string }>(
      'SELECT team_id, bot_token_encrypted, removed_at, installed_by FROM slack_workspaces ORDER BY created_at',
    ),
  );
export const identities = (t: TestDb, o: Org) =>
  t.db.asOrg(o.org, (tx) =>
    tx.query<{ team_id: string; slack_user_id: string; person_id: string | null }>(
      'SELECT team_id, slack_user_id, person_id FROM slack_identities',
    ),
  );

export const now = () => Math.floor(Date.now() / 1000);
export const sign = (body: string, timestamp: number | string, secret = SIGNING_SECRET) =>
  `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;

/** A request as Slack sends it. `signature: null` leaves the header out. */
export function post(
  t: TestDb,
  path: string,
  body: string,
  {
    timestamp = now(),
    signature,
    contentType = 'application/json',
  }: { timestamp?: number | string | null; signature?: string | null; contentType?: string } = {},
) {
  const headers: Record<string, string> = { 'content-type': contentType };
  if (timestamp !== null) headers['x-slack-request-timestamp'] = String(timestamp);
  const value = signature === undefined ? sign(body, timestamp ?? '') : signature;
  if (value !== null) headers['x-slack-signature'] = value;
  return appFor(t).app.request(path, { method: 'POST', headers, body });
}

export const uninstallEvent = (teamId: string, eventId = `Ev${rand()}`) =>
  JSON.stringify({ type: 'event_callback', team_id: teamId, event_id: eventId, event: { type: 'app_uninstalled' } });
