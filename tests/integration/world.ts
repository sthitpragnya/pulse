// The real parts, wired by buildDeps as both processes do it. Only what outside.ts and slack/fake.ts stand for is fake.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { sealCredentials } from '../../src/connectors/registry.ts';
import { encryptJson } from '../../src/lib/crypto.ts';
import type { Db } from '../../src/lib/db.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { createApp } from '../../src/server/app.ts';
import { buildDeps } from '../../src/server/deps.ts';
import type { TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';
import { addTeam, addUser, now as slackNow, sign, SIGNING_SECRET, slack, tokenOf } from '../slack/helpers.ts';
import { AI_ENDPOINT, hooks } from './outside.ts';

export const BASE = 'http://localhost:5180';
export const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unused',
  PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
  PULSE_PROXY_HOPS: '1', // so that a request can say where it comes from
  PULSE_SLACK_CLIENT_ID: '111.222',
  PULSE_SLACK_CLIENT_SECRET: 'test-client-secret',
  PULSE_SLACK_SIGNING_SECRET: SIGNING_SECRET,
  PULSE_AI_PROVIDER: 'azure',
  PULSE_AI_ENDPOINT: AI_ENDPOINT,
  PULSE_AI_KEY: 'test-key-not-real',
  PULSE_AI_MODEL: 'test-deployment',
  PULSE_AI_INPUT_USD_PER_MTOK: '0',
  PULSE_AI_OUTPUT_USD_PER_MTOK: '0',
});

export const mails: { to: string; subject: string; text: string }[] = [];

export function wire(t: TestDb): { deps: AppDeps; app: ReturnType<typeof createApp> } {
  const mailer = { send: async (to: string, subject: string, text: string) => void mails.push({ to, subject, text }) };
  const deps = buildDeps(env, { db: t.db, mailer });
  return { deps, app: createApp(deps) };
}
export type App = ReturnType<typeof wire>['app'];

/** A session of this person, as signing in leaves it. */
export async function signIn(db: Db, personId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.asPlatform((tx) =>
    tx.query(
      `INSERT INTO sessions (token_hash, account_id, person_id, expires_at)
       SELECT $1, account_id, id, now() + interval '1 hour' FROM persons WHERE id = $2`,
      [createHash('sha256').update(token).digest('hex'), personId],
    ),
  );
  return `pulse_session=${token}`;
}

export const request = (app: App, cookie: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: {
      cookie,
      'x-forwarded-for': `10.${randomBytes(3).join('.')}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

/** For set-up: the answer, which must be a success. */
export async function ok(res: Response | Promise<Response>): Promise<any> {
  const { status } = await res;
  const body = await (await res).json();
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

/** Puts a working install of a Slack workspace in place of whatever the seed left there. */
export async function connectSlack(db: Db, orgId: string, installedBy: string, teamId: string) {
  addTeam(teamId);
  await db.asOrg(orgId, async (tx) => {
    await tx.query('DELETE FROM slack_workspaces WHERE team_id = $1', [teamId]);
    await insert(tx, 'slack_workspaces', {
      org_id: orgId,
      team_id: teamId,
      installed_by: installedBy,
      bot_token_encrypted: encryptJson(tokenOf(teamId), `slack-bot:${orgId}:${teamId}`),
    });
  });
}

export async function connection(db: Db, orgId: string, id: string = randomUUID(), secret = 'invented') {
  await db.asOrg(orgId, (tx) =>
    tx.query(
      `INSERT INTO connections (id, org_id, kind, name, status, credentials_encrypted)
       VALUES ($1, $2, 'generic', 'Billing', 'connected', $3)
       ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, credentials_encrypted = excluded.credentials_encrypted`,
      [id, orgId, sealCredentials(orgId, id, { token: secret })],
    ),
  );
  return id;
}
export const genericConfig = (url = 'https://tool.test/value') => ({
  method: 'GET',
  url,
  headers: [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }],
  valuePath: 'value',
  combine: 'last',
});

const eventually = <T>(check: () => T) => vi.waitFor(check, { timeout: 15_000, interval: 10 });
const id = () => randomBytes(5).toString('hex');

/** A person typing and clicking in Slack. Each call resolves once they have their answer. */
export function slackUser(app: App, team: string, email: string) {
  const user = addUser(team, email);
  const dm = `D_${team}_${user}`;
  const responseUrl = `https://hooks.slack.com/actions/${id()}`;
  const send = async (path: string, body: string, contentType: string) => {
    const timestamp = slackNow();
    const headers = {
      'content-type': contentType,
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': sign(body, timestamp),
    };
    const res = await app.request(path, { method: 'POST', headers, body });
    expect(res.status).toBe(200);
  };
  const event = (event: object) =>
    send(
      '/slack/events',
      JSON.stringify({ type: 'event_callback', team_id: team, event_id: `Ev${id()}`, authorizations: [{ user_id: 'UBOT' }], event }),
      'application/json',
    );
  const form = (path: string, fields: Record<string, string>) =>
    send(path, String(new URLSearchParams(fields)), 'application/x-www-form-urlencoded');

  const to = (method: string, key: string, value: string) =>
    slack.calls.filter((c) => c.method === method && c.args[key] === value).length;
  const posted = () => hooks.filter((h) => h.url === responseUrl).length;
  /** Runs `act`, then waits until `count` has grown by `by`. */
  const until = async (count: () => number, by: number, act: () => Promise<void>) => {
    const before = count();
    await act();
    await eventually(() => expect(count()).toBeGreaterThanOrEqual(before + by));
  };

  const raw = {
    dm: (text: string) => event({ type: 'message', channel_type: 'im', channel: dm, user, text, ts: '1700000001.000100' }),
    mention: (text: string) => event({ type: 'app_mention', channel: 'CPUBLIC', user, text: `<@UBOT> ${text}`, ts: '1700000001.000200' }),
    slash: (text: string) =>
      form('/slack/commands', {
        command: '/metrics', team_id: team, user_id: user, channel_id: 'CPUBLIC', text, response_url: responseUrl, trigger_id: id(),
      }),
    click: (actionId: string, value: string, blockId = 'b1') =>
      form('/slack/interactions', {
        payload: JSON.stringify({
          type: 'block_actions',
          team: { id: team },
          user: { id: user, team_id: team },
          channel: { id: 'CPUBLIC' },
          container: { type: 'message', message_ts: id(), channel_id: 'CPUBLIC', is_ephemeral: true },
          actions: [{ type: 'button', action_id: actionId, block_id: blockId, value }],
          response_url: responseUrl,
          trigger_id: id(),
        }),
      }),
  };
  return {
    id: user,
    dmChannel: dm,
    /** Without waiting for the answer. */
    raw,
    // The placeholder is updated, or replaced at the response_url, by the answer.
    dm: (text: string) => until(() => to('chat.update', 'channel', dm), 1, () => raw.dm(text)),
    mention: (text: string) => until(() => to('chat.postEphemeral', 'user', user), 1, () => raw.mention(text)),
    slash: (text: string) => until(posted, 2, () => raw.slash(text)),
    click: (...args: Parameters<typeof raw.click>) => until(posted, 1, () => raw.click(...args)),
  };
}
