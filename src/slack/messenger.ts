import { pathId } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { Messenger } from '../contracts/messages.ts';
import { log } from '../lib/log.ts';
import { escape, toBlocks } from './blocks.ts';
import { refusal, type SlackUser } from './identity.ts';
import { attempt, botClient, isRevoked, orgWorkspaces, revoke, SlackError, type Workspace } from './install.ts';

/** The person's DM in this workspace, or null when they may not be messaged there. */
async function dmChannel(workspace: Workspace, email: string): Promise<string | null> {
  const client = botClient(workspace);
  try {
    const user = (await attempt(client.users.lookupByEmail({ email }))).user as SlackUser | undefined;
    if (!user?.id || refusal(user, workspace.teamId)) return null;
    return (await attempt(client.conversations.open({ users: user.id }))).channel!.id!;
  } catch (error) {
    if (error instanceof SlackError && error.code === 'users_not_found') return null;
    throw error;
  }
}

export function createMessenger(deps: AppDeps): Messenger {
  return {
    async sendDm(personId, msg, opts) {
      const [person] = pathId.safeParse(personId).success
        ? await deps.db.asPlatform((tx) =>
            tx.query<{ org_id: string; email: string; status: string }>(
              'SELECT org_id, email, status FROM persons WHERE id = $1',
              [personId],
            ),
          )
        : [];
      if (person?.status !== 'active') return { undeliverable: 'not an active person' };

      // Every workspace where they can be reached, the one holding the thread first.
      const reachable: { workspace: Workspace; channel: string }[] = [];
      let broken: { error: unknown } | undefined; // thrown only if no other workspace reaches them
      for (const workspace of await orgWorkspaces(deps, person.org_id)) {
        try {
          const channel = await dmChannel(workspace, person.email);
          if (!channel) continue;
          if (channel === opts?.thread?.channel) reachable.unshift({ workspace, channel });
          else reachable.push({ workspace, channel });
        } catch (error) {
          if (isRevoked(error)) await revoke(deps, workspace);
          else broken ??= { error };
        }
      }
      if (broken && !reachable.length) throw broken.error;

      for (const { workspace, channel } of reachable) {
        const client = botClient(workspace);
        const thread = channel === opts?.thread?.channel ? { thread_ts: opts.thread.ts } : {};
        let ts: string;
        try {
          const posted = await attempt(
            client.chat.postMessage({
              channel,
              ...thread,
              text: escape(msg.text),
              blocks: toBlocks(msg, deps.env.baseUrl) as never,
              unfurl_links: false,
            }),
          );
          ts = posted.ts!;
        } catch (error) {
          if (!isRevoked(error)) throw error;
          await revoke(deps, workspace);
          continue;
        }
        if (msg.png) {
          // The message is out: failing now would post it twice.
          await attempt(
            client.files.uploadV2({
              channel_id: channel,
              ...thread,
              file: msg.png.data,
              filename: 'chart.png',
              alt_text: msg.png.alt,
            }),
          ).catch((error: SlackError) => log.error('slack chart upload failed', { code: error.code }));
        }
        return { channel, ts };
      }
      return { undeliverable: 'no Slack user in a connected workspace' };
    },
  };
}
