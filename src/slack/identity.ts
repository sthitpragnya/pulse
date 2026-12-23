import type { AppDeps } from '../contracts/deps.ts';
import { log } from '../lib/log.ts';
import { attempt, botClient, isRevoked, liveWorkspace, revoke, SlackError, type Workspace } from './install.ts';

export type SlackUser = {
  id?: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_stranger?: boolean;
  is_email_confirmed?: boolean;
  profile?: { email?: string };
};

const NOTE = "I can't match you to a Pulse account. Please ask your Pulse admin to send you an invitation.";

/** Why this Slack user may not be anyone in Pulse, or null. */
export function refusal(user: SlackUser, teamId: string): string | null {
  if (user.is_bot || user.id === 'USLACKBOT') return 'bot';
  if (user.deleted) return 'deleted';
  if (user.is_restricted || user.is_ultra_restricted) return 'guest';
  if (user.is_stranger || user.team_id !== teamId) return 'external';
  if (!user.profile?.email || user.is_email_confirmed === false) return 'no_email';
  return null;
}

type Result = { orgId: string; personId: string } | { refused: string };

/**
 * Who a Slack user is in the organization that owns the workspace. Status is read always; Slack again after an hour,
 * or after 5 minutes when the answer was a refusal, so that accepting an invitation soon lets them in.
 */
export async function resolvePerson(deps: AppDeps, teamId: string, slackUserId: string): Promise<Result> {
  const workspace = await liveWorkspace(deps, teamId);
  if (!workspace || !/^\w{1,64}$/.test(slackUserId)) return { refused: 'no_install' };
  const { orgId } = workspace;

  const [known] = await deps.db.asOrg(orgId, (tx) =>
    tx.query<{ personId: string | null; active: boolean }>(
      `SELECT i.person_id AS "personId", coalesce(p.status = 'active', false) AS active
       FROM slack_identities i LEFT JOIN persons p ON p.id = i.person_id
       WHERE i.team_id = $1 AND i.slack_user_id = $2
         AND i.checked_at > now() - CASE WHEN p.status = 'active' THEN interval '1 hour' ELSE interval '5 minutes' END`,
      [teamId, slackUserId],
    ),
  );
  let result: Result;
  if (known) {
    result = known.active ? { orgId, personId: known.personId! } : { refused: 'unknown_person' };
  } else {
    try {
      result = await readFromSlack(deps, workspace, slackUserId);
    } catch (error) {
      if (!isRevoked(error)) throw error;
      await revoke(deps, workspace);
      return { refused: 'no_install' };
    }
  }
  if ('refused' in result) await sendNote(deps, workspace, slackUserId);
  return result;
}

async function readFromSlack(deps: AppDeps, workspace: Workspace, slackUserId: string): Promise<Result> {
  const { orgId, teamId } = workspace;
  let user: SlackUser | undefined;
  try {
    user = (await attempt(botClient(workspace).users.info({ user: slackUserId }))).user as SlackUser | undefined;
  } catch (error) {
    if (!(error instanceof SlackError) || error.code !== 'user_not_found') throw error;
  }
  const reason = user ? refusal(user, teamId) : 'deleted';

  return deps.db.asOrg(orgId, async (tx): Promise<Result> => {
    // Holds off an uninstall, which would otherwise leave this row behind and keep the user id taken (R47).
    const live = await tx.query('SELECT id FROM slack_workspaces WHERE id = $1 AND removed_at IS NULL FOR SHARE', [workspace.id]);
    if (!live.length) return { refused: 'no_install' };
    const [person] = reason
      ? []
      : await tx.query<{ id: string }>("SELECT id FROM persons WHERE email = lower($1) AND status = 'active'", [
          user!.profile!.email,
        ]);
    // Bots and deleted users are marked as already told.
    await tx.query(
      `INSERT INTO slack_identities (org_id, team_id, slack_user_id, person_id, checked_at, link_prompted_at)
       VALUES ($1, $2, $3, $4, now(), CASE WHEN $5::boolean THEN now() END)
       ON CONFLICT (team_id, slack_user_id) DO UPDATE SET person_id = EXCLUDED.person_id, checked_at = now(),
         link_prompted_at = coalesce(slack_identities.link_prompted_at, EXCLUDED.link_prompted_at)`,
      [orgId, teamId, slackUserId, person?.id ?? null, reason === 'bot' || reason === 'deleted'],
    );
    return person ? { orgId, personId: person.id } : { refused: reason ?? 'unknown_person' };
  });
}

/** Once per Slack user: the row is claimed first, so concurrent requests send one note. */
async function sendNote(deps: AppDeps, workspace: Workspace, slackUserId: string): Promise<void> {
  const mark = (value: string, condition: string) =>
    deps.db.asOrg(workspace.orgId, (tx) =>
      tx.query(
        `UPDATE slack_identities SET link_prompted_at = ${value}
         WHERE team_id = $1 AND slack_user_id = $2 ${condition} RETURNING id`,
        [workspace.teamId, slackUserId],
      ),
    );
  if (!(await mark('now()', 'AND link_prompted_at IS NULL')).length) return;
  try {
    await attempt(botClient(workspace).chat.postMessage({ channel: slackUserId, text: NOTE }));
  } catch (error) {
    log.error('slack invitation note failed', { code: (error as SlackError).code });
    await mark('NULL', ''); // try again at the next check
  }
}
