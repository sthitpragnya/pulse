// Questions and buttons. Each handler claims the request, returns so that Slack gets its answer, and works on.
import { pathId } from '../contracts/api.ts';
import type { Ask, AskReply, ChartSpec } from '../contracts/ask.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { log } from '../lib/log.ts';
import { escape, toBlocks } from './blocks.ts';
import { resolvePerson } from './identity.ts';
import { attempt, botClient, isRevoked, liveWorkspace, revoke, type Workspace } from './install.ts';

const LOOKING = 'Looking that up…';
const SORRY = 'Something went wrong. Please try again.';
const UNAVAILABLE = "That metric isn't available.";
const CHART_SENT = 'Chart sent to your DM.';
const FOLLOWING = 'You now follow this metric.';
const HINT = 'Ask me about a metric, for example: signups last week';
const KEPT = 250; // of a question, in a button's block_id (Slack allows 255)

/** Names and codes only: messages can quote the question, a reply or a response_url. */
const safe = (error: unknown) => {
  const { name, code } = (error ?? {}) as { name?: string; code?: string };
  return { name, code };
};
const chars = (text: string, max: number) => [...text].slice(0, max).join('');

/** False when this was already taken: Slack redelivers, and people double-click. */
export async function claim(deps: AppDeps, orgId: string, key: string): Promise<boolean> {
  const rows = await deps.db.asOrg(orgId, (tx) =>
    tx.query('INSERT INTO slack_events (event_id, org_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING event_id', [key, orgId]),
  );
  return rows.length > 0;
}

/** Where a request is answered. All three are seen by the asker alone. */
type Where = { dm: string; thread?: string } | { channel: string; thread?: string } | { url: string; command: boolean };
type Message = { text: string; blocks?: object[] };

async function respond(url: string, body: object): Promise<void> {
  if (!url.startsWith('https://hooks.slack.com/')) throw new Error('unexpected response_url');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', ...body }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error('response_url refused');
}

function outlet(workspace: Workspace, userId: string, where: Where) {
  const client = botClient(workspace);
  const thread = 'thread' in where && where.thread ? { thread_ts: where.thread } : {};
  let placeholder: string | undefined;
  return {
    client,
    thread,
    /** A placeholder, where it can be replaced by the answer. */
    async wait() {
      if ('dm' in where) {
        placeholder = (await attempt(client.chat.postMessage({ channel: where.dm, ...thread, text: LOOKING }))).ts;
      } else if ('url' in where && where.command) await respond(where.url, { text: LOOKING });
    },
    async say(message: Message) {
      const body = message as { text: string; blocks?: never };
      if ('url' in where) await respond(where.url, { replace_original: where.command, ...body });
      else if ('channel' in where) {
        await attempt(client.chat.postEphemeral({ channel: where.channel, user: userId, ...thread, ...body }));
      } else if (placeholder) await attempt(client.chat.update({ channel: where.dm, ts: placeholder, ...body }));
      else await attempt(client.chat.postMessage({ channel: where.dm, ...thread, ...body }));
    },
  };
}
type Out = ReturnType<typeof outlet>;

/** Runs after Slack has its answer. Only a matched person of the workspace's organization gets anything. */
function work(
  deps: AppDeps,
  workspace: Workspace,
  userId: string,
  where: Where,
  act: (personId: string, out: Out) => Promise<void>,
): void {
  const run = async () => {
    const out = outlet(workspace, userId, where);
    try {
      const who = await resolvePerson(deps, workspace.teamId, userId);
      if ('refused' in who || who.orgId !== workspace.orgId) return;
      await act(who.personId, out);
    } catch (error) {
      log.error('slack request failed', safe(error));
      if (isRevoked(error)) await revoke(deps, workspace);
      else await out.say({ text: SORRY });
    }
  };
  void run().catch((error) => log.error('slack request failed', safe(error)));
}

async function sendChart(deps: AppDeps, out: Out, channel: () => Promise<string>, spec: ChartSpec): Promise<boolean> {
  try {
    const file = deps.renderPng(spec);
    await attempt(
      out.client.files.uploadV2({
        channel_id: await channel(),
        ...out.thread,
        file,
        filename: 'chart.png',
        title: chars(spec.title, 200),
        alt_text: chars(spec.title, 1000),
      }),
    );
    return true;
  } catch (error) {
    log.error('slack chart failed', safe(error));
    return false;
  }
}

function message(reply: AskReply, question: string, note: string[]): Message {
  const options = reply.kind === 'clarify' ? reply.options.slice(0, 25) : []; // one actions block
  const blocks = toBlocks({
    text: reply.text,
    lines: note,
    buttons: options.map((o) => ({ id: 'choose_metric', label: o.label, value: o.metricId })),
  });
  return {
    text: chars(escape(reply.text), 3000),
    // The click brings back only the button's block_id, so the question rides there.
    blocks: blocks.map((b) => ((b as { type: string }).type === 'actions' ? { ...b, block_id: chars(question, KEPT) } : b)),
  };
}

async function answer(
  deps: AppDeps,
  userId: string,
  where: Where,
  out: Out,
  input: Parameters<Ask>[0],
): Promise<void> {
  if (!input.question) return out.say({ text: HINT });
  await out.wait();
  let reply: AskReply;
  try {
    reply = await deps.ask(input);
  } catch (error) {
    log.error('ask failed', { name: (error as Error)?.name });
    return out.say({ text: SORRY });
  }
  const chart = reply.kind === 'answer' ? reply.chart : undefined;
  if ('dm' in where) {
    await out.say(message(reply, input.question, []));
    if (chart) await sendChart(deps, out, async () => where.dm, chart);
    return;
  }
  // An ephemeral message cannot carry a private file, so the chart goes to the asker's DM first.
  const dm = async () => (await attempt(out.client.conversations.open({ users: userId }))).channel!.id!;
  const sent = chart ? await sendChart(deps, out, dm, chart) : false;
  await out.say(message(reply, input.question, sent ? [CHART_SENT] : []));
}

/** Slack escapes these three in what people type. */
const decode = (text: string) => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim();

export async function onEvent(deps: AppDeps, payload: Record<string, any>): Promise<void> {
  const { event, event_id: eventId, team_id: teamId } = payload;
  const mention = event?.type === 'app_mention';
  if (!mention && !(event?.type === 'message' && event.channel_type === 'im')) return;
  // Bots, its own messages included, and anything edited, deleted or otherwise special.
  if (event.bot_id || event.subtype || event.edited || typeof event.user !== 'string' || typeof eventId !== 'string') return;
  const workspace = await liveWorkspace(deps, String(teamId));
  if (!workspace || !(await claim(deps, workspace.orgId, eventId))) return;

  const bot = String(payload.authorizations?.[0]?.user_id ?? '');
  const own = /^\w+$/.test(bot) ? new RegExp(`<@${bot}(\\|[^>]*)?>`, 'g') : /^\s*<@\w+>/;
  const question = decode(String(event.text ?? '').replace(own, ''));
  const channel = String(event.channel);
  const where: Where = mention ? { channel, thread: event.thread_ts } : { dm: channel, thread: event.thread_ts };
  const surface = mention ? 'slack_channel' : 'slack_dm';
  work(deps, workspace, event.user, where, (personId, out) =>
    answer(deps, event.user, where, out, { personId, question, surface }),
  );
}

export async function onCommand(deps: AppDeps, form: URLSearchParams): Promise<void> {
  const workspace = await liveWorkspace(deps, form.get('team_id') ?? '');
  const userId = form.get('user_id');
  const trigger = form.get('trigger_id');
  if (!workspace || !userId || !trigger) return;
  if (!(await claim(deps, workspace.orgId, `command:${workspace.teamId}:${trigger}`))) return;
  const where: Where = { url: form.get('response_url') ?? '', command: true };
  const question = decode(form.get('text') ?? '');
  work(deps, workspace, userId, where, (personId, out) =>
    answer(deps, userId, where, out, { personId, question, surface: 'slash' }),
  );
}

export async function onClick(deps: AppDeps, payload: Record<string, any>): Promise<void> {
  const action = payload.actions?.[0];
  const id = String(action?.action_id);
  const follow = id.startsWith('follow');
  if (payload.type !== 'block_actions' || !(follow || id.startsWith('choose_metric'))) return; // `open` is a plain link
  const workspace = await liveWorkspace(deps, String(payload.team?.id));
  const userId = payload.user?.id;
  if (!workspace || typeof userId !== 'string') return;
  const channel = String(payload.channel?.id);
  const { message_ts: ts, is_ephemeral: ephemeral } = payload.container ?? {};
  // Not the trigger id: each click of a double-click has its own.
  if (!(await claim(deps, workspace.orgId, `click:${workspace.teamId}:${channel}:${ts}:${id}:${userId}`))) return;

  // A click never replaces the message: others may be looking at it.
  const privately: Where = { url: String(payload.response_url), command: false };
  const inDm = !follow && !ephemeral && channel.startsWith('D');
  const where: Where = inDm ? { dm: channel } : privately;
  work(deps, workspace, userId, where, async (personId, out) => {
    const metricId = String(action.value);
    const visible =
      pathId.safeParse(metricId).success &&
      (await deps.db.asPerson(personId, (tx) =>
        tx.query('SELECT id FROM metrics WHERE id = $1 AND archived_at IS NULL', [metricId]),
      )).length > 0;
    if (!visible) return outlet(workspace, userId, privately).say({ text: UNAVAILABLE });
    if (follow) {
      await deps.db.asOrg(workspace.orgId, (tx) =>
        tx.query(
          'INSERT INTO subscriptions (org_id, person_id, metric_id) VALUES ($1, $2, $3) ON CONFLICT (person_id, metric_id) DO NOTHING',
          [workspace.orgId, personId, metricId],
        ),
      );
      return out.say({ text: FOLLOWING });
    }
    let question = String(action.block_id ?? '');
    if ([...question].length >= KEPT) {
      const [asked] = await deps.db.asPerson(personId, (tx) =>
        tx.query<{ question: string }>(
          'SELECT question FROM ask_log WHERE starts_with(question, $1) ORDER BY at DESC LIMIT 1',
          [question],
        ),
      );
      question = asked?.question ?? question;
    }
    await answer(deps, userId, where, out, { personId, metricId, question, surface: inDm ? 'slack_dm' : 'slack_channel' });
  });
}
