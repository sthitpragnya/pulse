// Questions and buttons. Each handler claims the request, returns so that Slack gets its answer, and works on.
import { pathId } from '../contracts/api.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Ask, AskReply, ChartSpec } from '../contracts/ask.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { log } from '../lib/log.ts';
import { escape, head, toBlocks } from './blocks.ts';
import { resolvePerson } from './identity.ts';
import { attempt, botClient, isRevoked, liveWorkspace, revoke, type Workspace } from './install.ts';

const LOOKING = 'Looking that up…';
const SORRY = 'Something went wrong. Please try again.';
const UNAVAILABLE = "That metric isn't available.";
const CHART_SENT = 'Chart sent to your DM.';
const FOLLOWING = 'You now follow this metric.';
const RESTARTING = 'Sorry, Pulse is restarting. Please ask again.';
const HINT = 'Ask me about a metric, for example: signups last week';
const SPREAD = 10; // seconds over which the messages of a refused burst are sent again
const KEPT = 245; // of a question, in a button's block_id, after its length (Slack allows 255 in all)

/** Never the message: it can quote the question, a reply or a response_url. Of the stack, only where. */
const safe = (error: unknown) => {
  const { name, code, message, stack } = (error ?? {}) as Partial<Error> & { code?: string };
  const after = message ? stack?.split(message).pop() : stack;
  return { name, code, stack: after?.split('\n').filter((line) => /^\s+at /.test(line)).join('\n') };
};

const CLAIM = 'INSERT INTO slack_events (event_id, org_id) VALUES ($1, $2) ON CONFLICT';
const FOR_GOOD = `${CLAIM} DO NOTHING RETURNING received_at::text AS at`;
// A click may be taken again later: after a crash, or Follow after an unfollow.
const FOR_A_WHILE = `${CLAIM} (event_id) DO UPDATE SET received_at = now()
  WHERE slack_events.received_at < now() - interval '2 minutes' RETURNING received_at::text AS at`;

/** When it was taken, or undefined when it already was: Slack redelivers, and people double-click. */
export async function claim(deps: AppDeps, orgId: string, key: string, sql = FOR_GOOD): Promise<string | undefined> {
  return (await deps.db.asOrg(orgId, (tx) => tx.query<{ at: string }>(sql, [key, orgId])))[0]?.at;
}

/** Where a request is answered. All three are seen by the asker alone. */
type Where =
  | { dm: string; thread?: string }
  | { channel: string; thread?: string }
  | { url: string; command: boolean; thread?: string };
type Message = { text: string; blocks?: object[] };

async function respond(url: string, body: object): Promise<void> {
  if (!url.startsWith('https://hooks.slack.com/')) throw new Error('unexpected response_url');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', ...body }),
    redirect: 'error', // the answer goes to Slack and nowhere else
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return;
  const retryAfter = res.status === 429 ? Number(res.headers.get('retry-after') ?? 1) : undefined;
  throw Object.assign(new Error('response_url refused'), { retryAfter });
}

const running = new Set<Promise<void>>();
/** Work that outlives its request. It must not reject. */
export function track(task: Promise<void>): void {
  running.add(task);
  void task.then(() => running.delete(task));
}
/** For shutdown: resolves when nothing runs any more. Take no new request first, and bound the wait. */
export async function answersDone(): Promise<void> {
  while (running.size) await Promise.all(running);
}

/** One for each person who waits for an answer. */
const waiting = new Set<() => Promise<void>>();
/** For shutdown, when the time is up: asks those who still wait to ask again. Their answers are not posted any more. */
export const apologise = async (): Promise<void> => void (await Promise.allSettled([...waiting].map((sorry) => sorry())));

function outlet(workspace: Workspace, userId: string, where: Where) {
  const client = botClient(workspace);
  const thread = where.thread ? { thread_ts: where.thread } : {};
  let placeholder: Promise<string | undefined> | undefined;
  let posting: Promise<void> | undefined;
  let over = false; // the last message went out, or is on its way
  const post = async (message: Message) => {
    const body = message as { text: string; blocks?: never };
    const ts = await placeholder?.catch(() => undefined);
    if ('url' in where) await respond(where.url, { replace_original: where.command, ...thread, ...body });
    else if ('channel' in where) {
      await attempt(client.chat.postEphemeral({ channel: where.channel, user: userId, ...thread, ...body }));
    } else if (ts) await attempt(client.chat.update({ channel: where.dm, ts, ...body }));
    else await attempt(client.chat.postMessage({ channel: where.dm, ...thread, ...body }));
  };
  /** False when `allowed` says no, asked directly before the post, or when it is too late. */
  const send = async (message: Message, allowed: () => Promise<boolean>): Promise<boolean> => {
    const still = await allowed();
    if (over) return false;
    over = true;
    try {
      await (posting = post(still ? message : { text: UNAVAILABLE }));
    } catch (error) {
      over = false;
      throw error;
    }
    return still;
  };
  return {
    client,
    thread,
    /** A placeholder, where it can be replaced by the answer. */
    async wait() {
      if ('dm' in where) {
        placeholder = attempt(client.chat.postMessage({ channel: where.dm, ...thread, text: LOOKING })).then((r) => r.ts);
        await placeholder;
      } else if ('url' in where && where.command) await respond(where.url, { text: LOOKING });
    },
    /**
     * A paid answer is not thrown away over a rate limit: one more try after the wait Slack asks for, if the person may
     * still have it then (R100). False when not.
     */
    async say(message: Message, allowed = async () => true): Promise<boolean> {
      try {
        return await send(message, allowed);
      } catch (error) {
        const { retryAfter } = error as { retryAfter?: number };
        if (retryAfter === undefined) throw error;
        await sleep((Math.min(retryAfter, 60) + Math.random() * SPREAD) * 1000);
        return send(message, allowed);
      }
    },
    /** In place of an answer that will not come. A message that is on its way is waited for instead. */
    async giveUp(): Promise<void> {
      await posting?.catch(() => {});
      if (!over) await send({ text: RESTARTING }, async () => true);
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
  release = async () => {}, // lets a click be pressed again
): void {
  const run = async () => {
    const out = outlet(workspace, userId, where);
    const sorry = async () => void (await Promise.all([out.giveUp(), release()]));
    try {
      const who = await resolvePerson(deps, workspace.teamId, userId);
      if ('refused' in who || who.orgId !== workspace.orgId) return await release();
      waiting.add(sorry);
      await act(who.personId, out);
    } catch (error) {
      log.error('slack request failed', safe(error));
      await release();
      if (isRevoked(error)) await revoke(deps, workspace);
      else await out.say({ text: SORRY });
    } finally {
      waiting.delete(sorry);
    }
  };
  track(run().catch((error) => log.error('slack request failed', safe(error))));
}

async function sendChart(
  deps: AppDeps,
  out: Out,
  channel: () => Promise<string>,
  spec: ChartSpec,
  allowed: () => Promise<boolean>,
  thread: { thread_ts?: string } = {}, // only one of the conversation it is uploaded to
): Promise<boolean> {
  try {
    const file = deps.renderPng(spec);
    const to = await channel();
    if (!(await allowed())) return false;
    await attempt(
      out.client.files.uploadV2({
        channel_id: to,
        ...(thread as { thread_ts: string }),
        file,
        filename: 'chart.png',
        title: head(spec.title, 200),
        alt_text: head(spec.title, 1000),
      }),
    );
    return true;
  } catch (error) {
    log.error('slack chart failed', safe(error));
    return false;
  }
}

function message(reply: AskReply, { question, surface }: Parameters<Ask>[0], note: string[]): Message {
  const options = reply.kind === 'clarify' ? reply.options.slice(0, 25) : []; // one actions block
  const blocks = toBlocks({
    text: reply.text,
    lines: note,
    buttons: options.map((o) => ({ id: 'choose_metric', label: o.label, value: o.metricId })),
  });
  // `/` marks /metrics; the length tells a long question from another with the same start. It counts whole characters,
  // like char_length where the click looks the question up; only the cut is in UTF-16 units.
  const blockId = `${surface === 'slash' ? '/' : ''}${[...question].length}:${head(question, KEPT)}`;
  return {
    text: head(escape(reply.text), 3000),
    // The click brings back only the button's block_id, so the question rides there.
    blocks: blocks.map((b) => ((b as { type: string }).type === 'actions' ? { ...b, block_id: blockId } : b)),
  };
}

/** Does the person see all of these metrics now? */
async function sees(deps: AppDeps, personId: string, ids: string[]): Promise<boolean> {
  const seen = await deps.db.asPerson(personId, (tx) =>
    tx.query('SELECT FROM metrics WHERE id = ANY($1::uuid[]) AND archived_at IS NULL', [ids]),
  );
  return seen.length === new Set(ids).size;
}

async function answer(
  deps: AppDeps,
  userId: string,
  where: Where,
  out: Out,
  input: Parameters<Ask>[0],
  release = async () => {},
): Promise<void> {
  if (!input.question) return void (await out.say({ text: HINT }));
  await out.wait();
  let reply: AskReply;
  try {
    reply = await deps.ask(input);
  } catch (error) {
    log.error('ask failed', safe(error));
    await release();
    return void (await out.say({ text: SORRY }));
  }
  const chart = reply.kind === 'answer' ? reply.chart : undefined;
  const about = reply.kind === 'answer' ? reply.metricIds : reply.kind === 'clarify' ? reply.options.map((o) => o.metricId) : [];
  const allowed = () => sees(deps, input.personId, about);
  if ('dm' in where) {
    const said = await out.say(message(reply, input, []), allowed);
    if (chart && said) await sendChart(deps, out, async () => where.dm, chart, allowed, out.thread);
    return;
  }
  // An ephemeral message cannot carry a private file, so the chart goes to the asker's DM first.
  const dm = async () => (await attempt(out.client.conversations.open({ users: userId }))).channel!.id!;
  const sent = chart ? await sendChart(deps, out, dm, chart, allowed) : false;
  await out.say(message(reply, input, sent ? [CHART_SENT] : []), allowed);
}

/** Slack escapes these three in what people type. */
const decode = (text: string) => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim();

export async function onEvent(deps: AppDeps, payload: Record<string, any>): Promise<void> {
  const { event, event_id: eventId, team_id: teamId } = payload;
  const mention = event?.type === 'app_mention';
  if (!mention && !(event?.type === 'message' && event.channel_type === 'im')) return;
  // Bots, its own messages included, and anything edited, deleted or otherwise special.
  if (event.bot_id || (event.subtype && event.subtype !== 'file_share') || event.edited || typeof event.user !== 'string' || typeof eventId !== 'string') return;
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

/** Nobody redelivers a command or a click, so Slack is answered at once and a failure is told to the person. */
function inBackground(url: string, task: Promise<void>): void {
  track(
    task.catch(async (error) => {
      log.error('slack request failed', safe(error));
      await respond(url, { replace_original: false, text: SORRY }).catch((e) => log.error('slack apology failed', safe(e)));
    }),
  );
}

export const onCommand = (deps: AppDeps, form: URLSearchParams) =>
  inBackground(form.get('response_url') ?? '', command(deps, form));
export function onClick(deps: AppDeps, payload: Record<string, any>): void {
  inBackground(String(payload.response_url), click(deps, payload));
}

async function command(deps: AppDeps, form: URLSearchParams): Promise<void> {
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

async function click(deps: AppDeps, payload: Record<string, any>): Promise<void> {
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
  const key = `click:${workspace.teamId}:${channel}:${ts}:${id}:${userId}`;
  const taken = await claim(deps, workspace.orgId, key, FOR_A_WHILE);
  if (!taken) return;
  // Only this click's own claim: another press may hold it by now.
  // Failing to release must not also cost the person the apology; the claim lapses anyway.
  const release = async () => {
    await deps.db
      .asOrg(workspace.orgId, (tx) => tx.query('DELETE FROM slack_events WHERE event_id = $1 AND received_at = $2::timestamptz', [key, taken]))
      .catch((error) => log.error('slack release failed', safe(error)));
  };

  // A click never replaces the message: others may be looking at it.
  const thread: string | undefined = payload.container?.thread_ts ?? payload.message?.thread_ts;
  const privately: Where = { url: String(payload.response_url), command: false, thread };
  const inDm = !follow && !ephemeral && channel.startsWith('D');
  const where: Where = inDm ? { dm: channel, thread } : privately;
  work(deps, workspace, userId, where, async (personId, out) => {
    const metricId = String(action.value);
    const visible = pathId.safeParse(metricId).success && (await sees(deps, personId, [metricId]));
    if (!visible) {
      await release();
      // One note for a double click, though a press after access is granted still works.
      if (await claim(deps, workspace.orgId, `note:${key}`, FOR_A_WHILE))
        await outlet(workspace, userId, privately).say({ text: UNAVAILABLE });
      return;
    }
    if (follow) {
      await deps.db.asOrg(workspace.orgId, (tx) =>
        tx.query(
          'INSERT INTO subscriptions (org_id, person_id, metric_id) VALUES ($1, $2, $3) ON CONFLICT (person_id, metric_id) DO NOTHING',
          [workspace.orgId, personId, metricId],
        ),
      );
      return void (await out.say({ text: FOLLOWING }));
    }
    const blockId = String(action.block_id ?? '');
    const [, slash, length, kept] = /^(\/?)(\d+):([\s\S]*)$/.exec(blockId) ?? [];
    let question = kept ?? blockId;
    if (Number(length) > [...question].length) {
      const [asked] = await deps.db.asPerson(personId, (tx) =>
        tx.query<{ question: string }>(
          'SELECT question FROM ask_log WHERE starts_with(question, $1) AND char_length(question) = $2 ORDER BY at DESC LIMIT 1',
          [question, Number(length)],
        ),
      );
      question = asked?.question ?? question;
    }
    const surface = slash ? 'slash' : inDm ? 'slack_dm' : 'slack_channel';
    await answer(deps, userId, where, out, { personId, metricId, question, surface }, release);
  }, release);
}
