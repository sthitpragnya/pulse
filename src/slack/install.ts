// Workspaces and the clients that talk to them: install, uninstall and each install's own token.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebClient } from '@slack/web-api';
import { audit, requireAdmin } from '../contracts/access.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { Tx } from '../lib/db.ts';
import { decryptJson, encryptJson } from '../lib/crypto.ts';
import { log } from '../lib/log.ts';

export const SCOPES = [
  'chat:write', 'im:write', 'im:history', 'app_mentions:read', 'commands', 'users:read', 'users:read.email', 'files:write',
];

/** Never sleeps or resends by itself: the outbox does the retrying. */
export const slackClient = (token?: string) =>
  new WebClient(token, { rejectRateLimitedCalls: true, retryConfig: { retries: 0 }, timeout: 10_000 });

/** All that is kept of a failed Slack call: the library's errors can carry the request. */
export class SlackError extends Error {
  readonly code: string;
  /** Seconds Slack asked to wait, on a rate limit. Delivery reads it off the thrown error. */
  readonly retryAfter: number | undefined;
  constructor(code: string, retryAfter?: number) {
    super(`slack: ${code}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}
export async function attempt<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    const { code, data, retryAfter } = error as { code?: string; data?: { error?: string }; retryAfter?: number };
    throw new SlackError(data?.error ?? code ?? 'unknown', retryAfter);
  }
}
/** The install's token no longer works. */
export const isRevoked = (error: unknown) =>
  error instanceof SlackError && (error.code === 'token_revoked' || error.code === 'account_inactive');

export type Workspace = { id: string; orgId: string; teamId: string; encrypted: Buffer };
const COLUMNS = 'id, org_id AS "orgId", team_id AS "teamId", bot_token_encrypted AS encrypted';
const aad = (orgId: string, teamId: string) => `slack-bot:${orgId}:${teamId}`;
export const botClient = (w: Workspace) => slackClient(decryptJson<string>(w.encrypted, aad(w.orgId, w.teamId)));

export const orgWorkspaces = (deps: AppDeps, orgId: string) =>
  deps.db.asOrg(orgId, (tx) =>
    tx.query<Workspace>(`SELECT ${COLUMNS} FROM slack_workspaces WHERE removed_at IS NULL ORDER BY created_at`),
  );

/** The live install of a Slack team. It alone says which organization a Slack request belongs to. */
export async function liveWorkspace(deps: AppDeps, teamId: string): Promise<Workspace | null> {
  if (!/^\w{1,64}$/.test(teamId)) return null;
  const [route] = await deps.db.asPlatform((tx) =>
    tx.query<{ org_id: string }>('SELECT org_id FROM slack_workspaces WHERE team_id = $1 AND removed_at IS NULL', [teamId]),
  );
  if (!route) return null;
  return (await orgWorkspaces(deps, route.org_id)).find((w) => w.teamId === teamId) ?? null;
}

/**
 * In asOrg. Removes the install, its token and its identities (R47). Slack reports this, so the audit entry has no
 * actor (R58). With `encrypted`, only if the install still has that token: a failure with an old one must not undo a
 * reinstall.
 */
export async function uninstall(tx: Tx, workspaceId: string, reason: string, encrypted?: Buffer): Promise<void> {
  const [row] = await tx.query<{ team_id: string; name: string | null }>(
    `UPDATE slack_workspaces SET removed_at = now(), bot_token_encrypted = NULL
     WHERE id = $1 AND removed_at IS NULL AND ($2::bytea IS NULL OR bot_token_encrypted = $2)
     RETURNING team_id, name`,
    [workspaceId, encrypted ?? null],
  );
  if (!row) return;
  await tx.query('DELETE FROM slack_identities WHERE team_id = $1', [row.team_id]);
  await audit(tx, null, 'slack.uninstall', row.team_id, { name: row.name, source: 'slack', reason });
}
export const revoke = (deps: AppDeps, w: Workspace, reason = 'token_revoked') =>
  deps.db.asOrg(w.orgId, (tx) => uninstall(tx, w.id, reason, w.encrypted));

/**
 * An uninstall event can arrive late, after a reinstall or after the team moved to another organization, so Slack is
 * asked about the token held now. No clear answer changes nothing: the next send would notice.
 */
export async function revokeIfDead(deps: AppDeps, w: Workspace, reason: string): Promise<void> {
  try {
    await attempt(botClient(w).auth.test());
  } catch (error) {
    // invalid_auth counts only here: this very token was just tested, after Slack said the app was removed.
    const { code } = error as SlackError;
    if (isRevoked(error) || code === 'invalid_auth') await revoke(deps, w, reason);
    else log.error('slack uninstall check failed', { code });
  }
}

// The state is a nonce signed for one admin of one organization; a cookie ties it to the browser that started.
const mac = (secret: string, nonce: string, orgId: string, personId: string) =>
  createHmac('sha256', secret).update(`slack-install:${nonce}:${orgId}:${personId}`).digest('base64url');

export function newState(secret: string, orgId: string, personId: string): string {
  const nonce = randomBytes(24).toString('base64url');
  return `${nonce}.${mac(secret, nonce, orgId, personId)}`;
}
export function validState(secret: string, state: string, cookie: string, orgId: string, personId: string): boolean {
  if (state !== cookie) return false;
  const [nonce = '', signed = ''] = state.split('.');
  const given = Buffer.from(signed);
  const expected = Buffer.from(mac(secret, nonce, orgId, personId));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Exchanges the code and stores the install. A team installed elsewhere breaks the unique index (23505). */
export async function completeInstall(deps: AppDeps, orgId: string, personId: string, code: string): Promise<void> {
  const slack = deps.env.slack!;
  const result = await attempt(
    slackClient().oauth.v2.access({
      client_id: slack.clientId,
      client_secret: slack.clientSecret,
      code,
      redirect_uri: `${deps.env.baseUrl}/slack/oauth`,
    }),
  );
  const teamId = result.team?.id;
  const name = result.team?.name ?? null;
  const token = result.access_token;
  if (!teamId || !token) throw new SlackError('no_team'); // an org-wide install has no team
  await deps.db.asOrg(orgId, async (tx) => {
    await requireAdmin(tx, personId);
    await tx.query(
      `INSERT INTO slack_workspaces (org_id, team_id, name, bot_token_encrypted, installed_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, team_id) DO UPDATE SET name = EXCLUDED.name,
         bot_token_encrypted = EXCLUDED.bot_token_encrypted, installed_by = EXCLUDED.installed_by, removed_at = NULL`,
      [orgId, teamId, name, encryptJson(token, aad(orgId, teamId)), personId],
    );
    await audit(tx, personId, 'slack.install', teamId, { name });
  });
}
