import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePerson } from '../../src/slack/identity.ts';
import { liveWorkspace, revoke } from '../../src/slack/install.ts';
import { log } from '../../src/lib/log.ts';
import { createMessenger } from '../../src/slack/messenger.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { testApp } from '../helpers/app.ts';
import * as f from './helpers.ts';

vi.mock('@slack/web-api', async (original) => (await import('./fake.ts')).mockWebApi(await original()));

const SCOPES = [
  'app_mentions:read',
  'chat:write',
  'commands',
  'files:write',
  'im:history',
  'im:write',
  'users:read',
  'users:read.email',
];
const msg = { text: 'Daily digest', lines: ['Signups: 12'], buttons: [] };

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(() => f.resetSlack());

describe('starting an install', () => {
  it('sends an admin to Slack with a state bound to the browser', async () => {
    const o = await f.newOrg(t);
    const a = await f.startInstall(t, o);
    expect(a.res.status).toBe(302);
    const url = new URL(a.location);
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(url.searchParams.get('client_id')).toBe('111.222');
    expect(url.searchParams.get('redirect_uri')).toBe(`${f.BASE}/slack/oauth`);
    expect(url.searchParams.get('scope')!.split(',').sort()).toEqual(SCOPES);
    expect(a.location).not.toContain(f.CLIENT_SECRET);
    expect(a.state.length).toBeGreaterThanOrEqual(20);
    expect(a.setCookie.join()).toMatch(/HttpOnly/i);
    expect(a.setCookie.join()).toMatch(/SameSite=Lax/i);
    expect((await f.startInstall(t, o)).state).not.toBe(a.state);
  });

  it('refuses someone who is not an admin, and someone not signed in', async () => {
    const o = await f.newOrg(t);
    const person = await f.addPerson(t, o);
    const a = await f.startInstall(t, o, person.id);
    expect(a.location).not.toContain('slack.com');
    if (a.res.status === 302) expect(f.errorCode(a.res)).toBe('forbidden');
    else expect(a.res.status).toBe(403);

    const res = await f.appFor(t, null).app.request('/slack/install');
    expect(res.headers.get('location') ?? '').not.toContain('slack.com');
    expect([302, 401]).toContain(res.status);
  });

  it('asks in the manifest for exactly the bot scopes', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../src/slack/manifest.json', import.meta.url), 'utf8'));
    expect([...manifest.oauth_config.scopes.bot].sort()).toEqual(SCOPES);
  });
});

describe('finishing an install', () => {
  it('stores the workspace for that organization with the token encrypted', async () => {
    const o = await f.newOrg(t);
    const team = f.addTeam();
    const res = await f.install(t, o, team);
    f.expectSuccess(res);
    const rows = await f.workspaces(t, o);
    expect(rows).toEqual([expect.objectContaining({ team_id: team, installed_by: o.admin, removed_at: null })]);
    const stored = rows[0]!.bot_token_encrypted!;
    const token = f.tokenOf(team);
    expect(stored.toString('latin1')).not.toContain(token);
    expect(stored.toString('latin1')).not.toContain(Buffer.from(token).toString('base64').slice(0, 24));
    expect(res.headers.get('location')).not.toContain(token);
    expect(f.slack.of('oauth.v2.access')[0]!.args).toMatchObject({
      client_id: '111.222',
      client_secret: f.CLIENT_SECRET,
    });

    const audit = await t.db.asOrg(o.org, (tx) =>
      tx.query<{ actor_person_id: string; action: string; target: string; detail: object }>(
        'SELECT actor_person_id, action, target, detail FROM audit_log',
      ),
    );
    const mine = audit.filter((a) => /slack/i.test(`${a.action} ${a.target}`));
    expect(mine).toEqual([expect.objectContaining({ actor_person_id: o.admin })]);
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  describe('refuses, returning to the tools page with an error code', () => {
    const nothingHappened = async (o: f.Org, res: Response) => {
      f.errorCode(res);
      expect(await f.workspaces(t, o)).toEqual([]);
      expect(f.slack.of('oauth.v2.access')).toEqual([]);
    };

    it('a wrong or missing state', async () => {
      const o = await f.newOrg(t);
      const team = f.addTeam();
      const a = await f.startInstall(t, o);
      const code = f.codeFor(team);
      await nothingHappened(o, await f.callback(t, f.session(o), { code, state: `${a.state}x` }, a.cookie));
      await nothingHappened(o, await f.callback(t, f.session(o), { code }, a.cookie));
    });

    it('a browser that did not start it', async () => {
      const o = await f.newOrg(t);
      const a = await f.startInstall(t, o);
      const b = await f.startInstall(t, o);
      const code = f.codeFor(f.addTeam());
      await nothingHappened(o, await f.callback(t, f.session(o), { code, state: a.state }, ''));
      await nothingHappened(o, await f.callback(t, f.session(o), { code, state: a.state }, b.cookie));
    });

    it('a state started in another organization', async () => {
      const o = await f.newOrg(t);
      const other = await f.newOrg(t);
      const a = await f.startInstall(t, o);
      const res = await f.callback(t, f.session(other), { code: f.codeFor(f.addTeam()), state: a.state }, a.cookie);
      await nothingHappened(other, res);
      expect(await f.workspaces(t, o)).toEqual([]);
    });

    it('a person who is no longer an admin', async () => {
      const o = await f.newOrg(t);
      const second = await f.addPerson(t, o);
      const setAdmin = (value: boolean) =>
        t.db.asOrg(o.org, (tx) => tx.query('UPDATE persons SET is_admin = $2 WHERE id = $1', [second.id, value]));
      await setAdmin(true);
      const a = await f.startInstall(t, o, second.id);
      await setAdmin(false);
      const query = { code: f.codeFor(f.addTeam()), state: a.state };
      await nothingHappened(o, await f.callback(t, f.session(o, second.id), query, a.cookie));
    });

    it('a refusal at Slack', async () => {
      const o = await f.newOrg(t);
      const a = await f.startInstall(t, o);
      const res = await f.callback(t, f.session(o), { error: 'access_denied', state: a.state }, a.cookie);
      await nothingHappened(o, res);
    });

    it('a code Slack will not exchange', async () => {
      const o = await f.newOrg(t);
      const a = await f.startInstall(t, o);
      const res = await f.callback(t, f.session(o), { code: 'bogus', state: a.state }, a.cookie);
      f.errorCode(res);
      expect(await f.workspaces(t, o)).toEqual([]);
    });
  });
});

describe('one workspace, one organization (R47, R54)', () => {
  it('updates the install when the same organization installs again', async () => {
    const o = await f.newOrg(t);
    const person = await f.addPerson(t, o);
    const team = await f.installed(t, o);
    f.addUser(team, person.email);
    f.slack.teams.get(team)!.token = 'xoxb-test-rotated';
    f.expectSuccess(await f.install(t, o, team));
    expect(await f.workspaces(t, o)).toHaveLength(1);
    f.slack.calls.length = 0;
    await createMessenger(f.appFor(t).deps).sendDm(person.id, msg);
    expect(f.slack.of('chat.postMessage').map((c) => c.token)).toEqual(['xoxb-test-rotated']);
  });

  it('refuses a workspace installed for another organization and leaves it alone', async () => {
    const mine = await f.newOrg(t);
    const theirs = await f.newOrg(t);
    const team = await f.installed(t, mine);
    const before = await f.workspaces(t, mine);
    const res = await f.install(t, theirs, team);
    expect(f.errorCode(res)).toBe('conflict');
    expect(await f.workspaces(t, theirs)).toEqual([]);
    expect(await f.workspaces(t, mine)).toEqual(before);
  });

  it('deletes identities on uninstall, and then lets another organization take the workspace', async () => {
    const first = await f.newOrg(t);
    const second = await f.newOrg(t);
    const one = await f.addPerson(t, first);
    const two = await f.addPerson(t, second);
    const team = await f.installed(t, first);
    const user = f.addUser(team, one.email);
    const deps = f.appFor(t).deps;
    expect(await resolvePerson(deps, team, user)).toEqual({ orgId: first.org, personId: one.id });

    f.killToken(team);
    expect((await f.post(t, '/slack/events', f.uninstallEvent(team))).status).toBe(200);
    await vi.waitFor(async () => {
      expect((await f.workspaces(t, first))[0]!.removed_at).not.toBeNull();
      expect(await f.identities(t, first)).toEqual([]);
    });
    f.slack.calls.length = 0;
    expect(await resolvePerson(deps, team, user)).toHaveProperty('refused');
    expect(await createMessenger(deps).sendDm(one.id, msg)).toHaveProperty('undeliverable');
    expect(f.slack.calls).toEqual([]);

    f.newToken(team);
    f.expectSuccess(await f.install(t, second, team));
    f.slack.teams.get(team)!.users.get(user)!.profile.email = two.email;
    expect(await resolvePerson(deps, team, user)).toEqual({ orgId: second.org, personId: two.id });
  });

  it('can be installed again after an uninstall in the same organization', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    f.killToken(team);
    await f.post(t, '/slack/events', f.uninstallEvent(team));
    await vi.waitFor(async () => expect((await f.workspaces(t, o))[0]!.removed_at).not.toBeNull());
    f.newToken(team);
    f.expectSuccess(await f.install(t, o, team));
    const rows = await f.workspaces(t, o);
    expect(rows).toEqual([expect.objectContaining({ removed_at: null })]);
  });
});

describe('GET /api/admin/slack', () => {
  it('lists the organization’s own workspaces to an admin only, without tokens', async () => {
    const o = await f.newOrg(t);
    const other = await f.newOrg(t);
    const person = await f.addPerson(t, o);
    const team = await f.installed(t, o);
    await f.installed(t, other);
    const res = await f.appFor(t, f.session(o)).app.request('/api/admin/slack');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('xoxb');
    expect(JSON.parse(body).workspaces).toEqual([expect.objectContaining({ teamId: team, removedAt: null })]);
    expect((await f.appFor(t, f.session(o, person.id)).app.request('/api/admin/slack')).status).toBe(403);
  });
});

const audits = (o: f.Org) =>
  t.db.asOrg(o.org, (tx) =>
    tx.query<{ actor_person_id: string | null; action: string; detail: object }>(
      "SELECT actor_person_id, action, detail FROM audit_log WHERE action LIKE 'slack.%' ORDER BY at",
    ),
  );

describe('workspace name (R61)', () => {
  it('stores it, updates it on reinstall and lists it with whether an app is set up', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    const list = async (app = f.appFor(t, f.session(o)).app) => (await app.request('/api/admin/slack')).json();
    expect(await list()).toMatchObject({ configured: true, workspaces: [{ name: 'Invented Co' }] });
    f.slack.teams.get(team)!.name = 'Renamed Co';
    f.expectSuccess(await f.install(t, o, team));
    expect(await list()).toMatchObject({ workspaces: [{ name: 'Renamed Co' }] });
    expect((await audits(o)).at(-1)).toMatchObject({ detail: { name: 'Renamed Co' } });
    const bare = testApp({ db: t.db, as: f.session(o) }).app;
    expect(await list(bare)).toMatchObject({ configured: false, workspaces: [{ name: 'Renamed Co' }] });
  });
});

describe('removal noticed by Slack (R58)', () => {
  const revoked = (teamId: string, tokens: object) =>
    JSON.stringify({ type: 'event_callback', team_id: teamId, event_id: `Ev${teamId}${Object.keys(tokens)}`,
      event: { type: 'tokens_revoked', tokens } });
  const entry = (reason: string) => ({
    actor_person_id: null,
    action: 'slack.uninstall',
    detail: { name: 'Invented Co', source: 'slack', reason },
  });

  it('audits an uninstall with no actor', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    f.killToken(team);
    await f.post(t, '/slack/events', f.uninstallEvent(team));
    await vi.waitFor(async () => expect((await audits(o)).at(-1)).toEqual(entry('app_uninstalled')));
  });

  it('removes the install when our bot token is revoked, not for a user token', async () => {
    const o = await f.newOrg(t);
    const person = await f.addPerson(t, o);
    const team = await f.installed(t, o);
    await resolvePerson(f.appFor(t).deps, team, f.addUser(team, person.email));
    f.slack.calls.length = 0;
    f.killToken(team);
    await f.post(t, '/slack/events', revoked(team, { oauth: ['U1'] }));
    await settle();
    expect(f.slack.of('auth.test')).toEqual([]);
    expect((await f.workspaces(t, o))[0]!.removed_at).toBeNull();
    await f.post(t, '/slack/events', revoked(team, { bot: ['UBOT'] }));
    await vi.waitFor(async () => expect((await audits(o)).at(-1)).toEqual(entry('tokens_revoked')));
    expect((await f.workspaces(t, o))[0]!.removed_at).not.toBeNull();
    expect(await f.identities(t, o)).toEqual([]);
  });

  it('audits a token found revoked while sending with no actor', async () => {
    const o = await f.newOrg(t);
    const person = await f.addPerson(t, o);
    const team = await f.installed(t, o);
    f.slack.revoked.set(f.tokenOf(team), 'token_revoked');
    await createMessenger(f.appFor(t).deps).sendDm(person.id, msg);
    expect((await audits(o)).at(-1)).toEqual(entry('token_revoked'));
  });
});

const settle = () => new Promise((r) => setTimeout(r, 200));

describe('an uninstall event is confirmed with Slack', () => {
  const events = (teamId: string) => [
    f.uninstallEvent(teamId),
    JSON.stringify({ type: 'event_callback', team_id: teamId, event_id: `Ev2${teamId}`,
      event: { type: 'tokens_revoked', tokens: { bot: ['UBOT'] } } }),
  ];
  const deliverLate = async (team: string) => {
    f.slack.calls.length = 0;
    for (const body of events(team)) expect((await f.post(t, '/slack/events', body)).status).toBe(200);
    await settle();
  };

  it('leaves a reinstall in the same organization alone', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    f.newToken(team);
    f.expectSuccess(await f.install(t, o, team));
    await deliverLate(team);
    expect(f.slack.of('auth.test').map((c) => c.token)).toContain(f.tokenOf(team));
    expect((await f.workspaces(t, o))[0]!.removed_at).toBeNull();
  });

  it('leaves a workspace that moved to another organization alone', async () => {
    const first = await f.newOrg(t);
    const second = await f.newOrg(t);
    const team = await f.installed(t, first);
    f.killToken(team);
    await createMessenger(f.appFor(t).deps).sendDm((await f.addPerson(t, first)).id, msg); // notices it
    f.newToken(team);
    f.expectSuccess(await f.install(t, second, team));
    await deliverLate(team);
    expect((await f.workspaces(t, second))[0]!.removed_at).toBeNull();
  });

  it.each([
    ['cannot be reached', f.requestError],
    ['gives another error', () => f.platformError('internal_error')],
  ])('changes nothing when Slack %s', async (_name, failure) => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    f.slack.failing.set('auth.test', failure);
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
    await deliverLate(team);
    expect((await f.workspaces(t, o))[0]!.removed_at).toBeNull();
    expect(logged).toHaveBeenCalledWith('slack uninstall check failed', { code: expect.any(String) });
    expect(JSON.stringify(logged.mock.calls)).not.toContain('xoxb');
    logged.mockRestore();
  });

  it('removes the install when Slack no longer knows the token', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    f.slack.revoked.set(f.tokenOf(team), 'invalid_auth');
    await f.post(t, '/slack/events', f.uninstallEvent(team));
    await vi.waitFor(async () => expect((await f.workspaces(t, o))[0]!.removed_at).not.toBeNull());
  });

  it('answers Slack before asking', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    f.killToken(team);
    let release = () => {};
    f.slack.held = new Promise((resolve) => (release = resolve));
    expect((await f.post(t, '/slack/events', f.uninstallEvent(team))).status).toBe(200);
    expect((await f.workspaces(t, o))[0]!.removed_at).toBeNull();
    release();
    await vi.waitFor(async () => expect((await f.workspaces(t, o))[0]!.removed_at).not.toBeNull());
  });

  it('never lets a failure with an old token remove a newer install', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    const deps = f.appFor(t).deps;
    const old = (await liveWorkspace(deps, team))!;
    f.newToken(team);
    f.expectSuccess(await f.install(t, o, team));
    await revoke(deps, old);
    expect((await f.workspaces(t, o))[0]!.removed_at).toBeNull();
  });
});

describe('two install tabs', () => {
  it('finishing the older one does not spoil the newer one', async () => {
    const o = await f.newOrg(t);
    const older = await f.startInstall(t, o);
    const newer = await f.startInstall(t, o);
    const team = f.addTeam();
    // One browser: the newer cookie replaced the older.
    const res = await f.callback(t, f.session(o), { code: f.codeFor(team), state: older.state }, newer.cookie);
    expect(f.errorCode(res)).toBe('forbidden');
    expect(res.headers.getSetCookie()).toEqual([]);
    const done = await f.callback(t, f.session(o), { code: f.codeFor(team), state: newer.state }, newer.cookie);
    f.expectSuccess(done);
    expect(done.headers.getSetCookie().join()).toMatch(/pulse_slack_state=;/);
  });
});

describe('secrets', () => {
  it('never logs a bot token, a code or the client secret', async () => {
    let out = '';
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void (out += args.map(String).join(' ')));
    }
    try {
      const o = await f.newOrg(t);
      const person = await f.addPerson(t, o);
      const team = await f.installed(t, o);
      f.addUser(team, person.email);
      const messenger = createMessenger(f.appFor(t).deps);
      for (const failure of [f.requestError, f.rateLimited, () => f.platformError('token_revoked')]) {
        f.slack.failing.set('chat.postMessage', failure);
        await messenger.sendDm(person.id, msg).catch((e) => console.error(e.message, e.stack));
      }
      const a = await f.startInstall(t, o);
      await f.callback(t, f.session(o), { code: 'secret-code-123', state: a.state }, a.cookie);
      expect(out).not.toContain('xoxb');
      expect(out).not.toContain('secret-code-123');
      expect(out).not.toContain(f.CLIENT_SECRET);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
