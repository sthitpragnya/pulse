import { randomUUID } from 'node:crypto';
import { WebAPIRateLimitedError } from '@slack/web-api';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ask, AskReply, ChartSpec } from '../../src/contracts/ask.ts';
import { createMessenger } from '../../src/slack/messenger.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';
import { testApp } from '../helpers/app.ts';
import * as f from './helpers.ts';

vi.mock('@slack/web-api', async (original) => (await import('./fake.ts')).mockWebApi(await original()));

const LOOKING = 'Looking that up…';
const SORRY = 'Something went wrong. Please try again.';
const UNAVAILABLE = "That metric isn't available.";
const CHART_SENT = 'Chart sent to your DM.';
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0/invented';
const PNG = Buffer.from('png-bytes');
const chart: ChartSpec = { kind: 'line', title: 'Signups', unit: 'count', series: [{ label: 'now', points: [{ x: 'a', y: 1 }] }] };

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

/** What was posted to a response_url. */
let hooks: { url: string; body: any }[] = [];
let hookFails = false;
beforeEach(() => {
  f.resetSlack();
  hooks = [];
  hookFails = false;
  vi.stubGlobal('fetch', async (input: any, init?: any) => {
    const url = String(input.url ?? input);
    if (!url.startsWith('https://hooks.slack.com/')) throw new Error('a real network call');
    hooks.push({ url, body: JSON.parse(String(init?.body ?? (await input.text()))) });
    if (hookFails) throw new Error('socket hang up');
    return new Response('ok');
  });
});
// Work runs after the response: let it end before the next test resets the fake.
afterEach(async () => {
  await sleep(100);
  vi.restoreAllMocks();
});

const rand = () => randomUUID().slice(0, 8);
/** Long enough for work started by an answered request to show itself. */
const settle = () => sleep(500);
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 3000, interval: 20 });

async function world(reply: AskReply | ((i: Parameters<Ask>[0]) => Promise<AskReply>) = answer()) {
  const o = await f.newOrg(t);
  const person = await f.addPerson(t, o);
  const team = await f.installed(t, o);
  const user = f.addUser(team, person.email);
  const ask = vi.fn<Ask>(async (i) => (typeof reply === 'function' ? reply(i) : reply));
  const renderPng = vi.fn((_spec: ChartSpec) => PNG);
  const build = () => {
    const base = testApp({ db: t.db, env: f.env }).deps;
    return testApp({ db: t.db, env: f.env, ask, renderPng, messenger: createMessenger(base) }).app;
  };
  const app = build();
  const dm = `D_${team}_${user}`;

  const send = (path: string, body: string, contentType: string, to = app) => {
    const timestamp = f.now();
    return to.request(path, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': f.sign(body, timestamp),
      },
      body,
    });
  };
  const form = (path: string, fields: Record<string, string>, to = app) =>
    send(path, String(new URLSearchParams(fields)), 'application/x-www-form-urlencoded', to);

  const envelope = (event: object, eventId = `Ev${rand()}`) =>
    JSON.stringify({ type: 'event_callback', team_id: team, event_id: eventId, authorizations: [{ user_id: 'UBOT' }], event });
  const deliver = (body: string, to = app) => send('/slack/events', body, 'application/json', to);
  const dmEvent = (text = 'signups last week', over: object = {}) => ({
    type: 'message', channel_type: 'im', channel: dm, user, text, ts: '1700000001.000100', ...over,
  });
  const mention = (text = 'signups last week', over: object = {}) => ({
    type: 'app_mention', channel: 'CPUBLIC', user, text: `<@UBOT> ${text}`, ts: '1700000001.000200', ...over,
  });
  const slash = (text = 'signups last week', trigger = `tr-${rand()}`) =>
    form('/slack/commands', {
      command: '/metrics', team_id: team, user_id: user, channel_id: 'CPUBLIC', text,
      response_url: RESPONSE_URL, trigger_id: trigger,
    });

  type Button = { action_id: string; value?: string; block_id?: string };
  const click = (
    button: Button,
    {
      by = user, channel = dm, ts = '1700000002.000300', ephemeral = false, trigger = `tr-${rand()}`,
      thread = undefined as string | undefined, to = app,
    } = {},
  ) =>
    form('/slack/interactions', {
      payload: JSON.stringify({
        type: 'block_actions',
        team: { id: team },
        user: { id: by, team_id: team },
        channel: { id: channel },
        container: { type: 'message', message_ts: ts, channel_id: channel, is_ephemeral: ephemeral, thread_ts: thread },
        actions: [{ type: 'button', block_id: 'b1', action_ts: trigger, ...button }],
        response_url: RESPONSE_URL,
        trigger_id: trigger,
      }),
    }, to);

  return { o, person, team, user, dm, ask, renderPng, app, build, envelope, deliver, dmEvent, mention, slash, click };
}
type World = Awaited<ReturnType<typeof world>>;

function answer(over: Partial<Extract<AskReply, { kind: 'answer' }>> = {}): AskReply {
  return { kind: 'answer', text: 'Zebra signups were 4321 last week.', metricIds: [], ...over };
}

async function metric(w: { o: f.Org }, personId?: string, name = `Zebra ${rand()}`) {
  const id = randomUUID();
  await t.db.asOrg(w.o.org, async (tx) => {
    await insert(tx, 'metrics', {
      id, org_id: w.o.org, slug: `m-${rand()}`, name, description: 'x', unit: 'count', grain: 'day', rollup: 'sum', time_zone: 'UTC',
    });
    if (personId) {
      await insert(tx, 'grants', { org_id: w.o.org, who_kind: 'person', person_id: personId, metric_id: id, level: 1, granted_by: w.o.admin });
    }
  });
  return { id, name };
}
const followers = (w: { o: f.Org }) =>
  t.db.asOrg(w.o.org, (tx) => tx.query<{ person_id: string; metric_id: string }>('SELECT person_id, metric_id FROM subscriptions'));
const ungrant = (w: { o: f.Org }, metricId: string) =>
  t.db.asOrg(w.o.org, (tx) => tx.query('DELETE FROM grants WHERE metric_id = $1', [metricId]));

/** Everything put in front of someone, and whether others could see it. */
function shown() {
  const calls = f.slack.sent().map(({ method, args }) => {
    const channel: string = args.channel ?? args.channel_id ?? '';
    const isPrivate = method === 'chat.postEphemeral' || /^[DU]/.test(channel);
    return { via: method, private: isPrivate, to: method === 'chat.postEphemeral' ? args.user : channel, args };
  });
  const posted = hooks.map(({ body }) => ({
    via: 'response_url', private: body.response_type !== 'in_channel', to: '', args: body,
  }));
  return [...calls, ...posted];
}
const said = () => JSON.stringify(shown().map((s) => s.args));
/** How many messages hold it: one message may repeat it in `text` and in `blocks`. */
const times = (text: string) => shown().filter((s) => JSON.stringify(s.args).includes(text)).length;
const publicly = () => shown().filter((s) => !s.private);

function buttons(node: unknown): any[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (typeof node !== 'object' || node === null) return [];
  const o = node as Record<string, unknown>;
  const own = o.type === 'button' ? [o] : [];
  if (o.type === 'actions') return (o.elements as any[]).map((e) => ({ block_id: o.block_id, ...e }));
  return own.concat(Object.values(o).flatMap(buttons));
}
/** Strings Slack reads as markup: mrkdwn objects and the top-level `text`. */
function markup(args: any): string {
  const walk = (node: unknown): string => {
    if (Array.isArray(node)) return node.map(walk).join('\n');
    if (typeof node !== 'object' || node === null) return '';
    const o = node as Record<string, unknown>;
    if (o.type === 'mrkdwn') return String(o.text);
    if (o.type === 'plain_text') return '';
    return Object.values(o).map(walk).join('\n');
  };
  return `${typeof args.text === 'string' ? args.text : ''}\n${walk(args.blocks ?? [])}`;
}

/** Holds Ask until released. */
function gate(reply: AskReply = answer()) {
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  return { release, reply: async () => (await open, reply) };
}
async function promptly(response: Response | Promise<Response>) {
  const res = await Promise.race([response, sleep(3000, null)]);
  expect(res, 'no answer within 3 seconds').not.toBeNull();
  expect(res!.status).toBe(200);
  return res!;
}

describe('answering Slack at once', () => {
  it.each([
    ['a DM', (w: World) => w.deliver(w.envelope(w.dmEvent()))],
    ['a mention', (w: World) => w.deliver(w.envelope(w.mention()))],
    ['/metrics', (w: World) => w.slash()],
  ])('answers %s before Ask finishes', async (_name, request) => {
    const g = gate();
    const w = await world(g.reply);
    await promptly(request(w));
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(1));
    expect(said()).not.toContain('4321');
    g.release();
    await eventually(() => expect(said()).toContain('4321'));
  });

  it('answers a metric choice before Ask finishes', async () => {
    const g = gate();
    const w = await world(g.reply);
    const m = await metric(w, w.person.id);
    await promptly(w.click({ action_id: 'choose_metric_0', value: m.id }));
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(1));
    g.release();
    await eventually(() => expect(said()).toContain('4321'));
  });
});

describe('a DM', () => {
  it('posts a placeholder, updates it with the answer and uploads the chart', async () => {
    const g = gate(answer({ chart }));
    const w = await world(g.reply);
    await w.deliver(w.envelope(w.dmEvent()));
    await eventually(() => expect(f.slack.of('chat.postMessage')).toHaveLength(1));
    expect(f.slack.of('chat.postMessage')[0]!.args).toMatchObject({ channel: w.dm, text: LOOKING });
    g.release();
    await eventually(() => expect(f.slack.of('files.uploadV2')).toHaveLength(1));
    expect(w.ask).toHaveBeenCalledWith({ personId: w.person.id, question: 'signups last week', surface: 'slack_dm' });
    expect(f.slack.of('chat.postMessage')).toHaveLength(1);
    const [update] = f.slack.of('chat.update');
    expect(update!.args.channel).toBe(w.dm);
    expect(update!.args.ts).toMatch(/^1700000000\./);
    expect(JSON.stringify(update!.args)).toContain('4321');
    expect(w.renderPng).toHaveBeenCalledWith(chart);
    expect(f.slack.of('files.uploadV2')[0]!.args).toMatchObject({ channel_id: w.dm, file: PNG });
    expect(update!.token).toBe(f.tokenOf(w.team));
  });

  it('offers a choice when Ask is unsure, and answers the same question for the metric chosen', async () => {
    const w = await world(async (i) =>
      i.metricId
        ? answer()
        : { kind: 'clarify', text: 'Which one?', options: [{ metricId: first, label: 'Signups' }, { metricId: second, label: 'Signup rate' }] },
    );
    const first = (await metric(w, w.person.id)).id;
    const second = (await metric(w, w.person.id)).id;
    await w.deliver(w.envelope(w.dmEvent()));
    await eventually(() => expect(f.slack.of('chat.update')).toHaveLength(1));
    const offered = buttons(f.slack.of('chat.update')[0]!.args.blocks);
    expect(offered.map((b) => [b.text.text, b.value])).toEqual([['Signups', first], ['Signup rate', second]]);
    expect(offered.every((b) => b.action_id.startsWith('choose_metric'))).toBe(true);
    expect(new Set(offered.map((b) => b.action_id)).size).toBe(2);

    await w.click(offered[1]);
    await eventually(() => expect(said()).toContain('4321'));
    expect(w.ask).toHaveBeenLastCalledWith({
      personId: w.person.id, metricId: second, question: 'signups last week', surface: 'slack_dm',
    });
    expect(publicly()).toEqual([]);
  });

  it('shows a refusal from Ask', async () => {
    const w = await world({ kind: 'refused', text: 'You have asked a lot this hour.' });
    await w.deliver(w.envelope(w.dmEvent()));
    await eventually(() => expect(said()).toContain('You have asked a lot this hour.'));
    expect(times(SORRY)).toBe(0);
  });
});

describe('a channel', () => {
  it('replies to a mention only to the asker, and sends the chart to their DM', async () => {
    const w = await world(answer({ chart }));
    await w.deliver(w.envelope(w.mention()));
    await eventually(() => expect(said()).toContain(CHART_SENT));
    expect(w.ask).toHaveBeenCalledWith({ personId: w.person.id, question: 'signups last week', surface: 'slack_channel' });
    const inChannel = f.slack.calls.filter((c) => c.args?.channel === 'CPUBLIC' || c.args?.channel_id === 'CPUBLIC');
    expect([...new Set(inChannel.map((c) => c.method))]).toEqual(['chat.postEphemeral']);
    expect(inChannel.every((c) => c.args.user === w.user)).toBe(true);
    expect(JSON.stringify(inChannel.map((c) => c.args))).toContain('4321');
    expect(f.slack.of('files.uploadV2').map((c) => c.args.channel_id)).toEqual([w.dm]);
    expect(publicly()).toEqual([]);
  });

  it.each([
    ['upload', () => f.slack.failing.set('files.uploadV2', f.requestError)],
    ['drawing', (w: World) => void w.renderPng.mockImplementation(() => { throw new Error('cannot draw'); })],
  ])('still answers, without claiming a chart was sent, when its %s fails', async (_name, breaks) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world(answer({ chart }));
    breaks(w);
    await w.deliver(w.envelope(w.mention()));
    await eventually(() => expect(said()).toContain('4321'));
    await settle();
    expect(times(CHART_SENT)).toBe(0);
    expect(times('4321')).toBe(1);
    expect(publicly()).toEqual([]);
  });

  it('replies to /metrics through response_url, ephemeral, replacing the placeholder', async () => {
    const w = await world(answer({ chart }));
    const res = await w.slash();
    const ack = await res.text();
    await eventually(() => expect(said()).toContain('4321'));
    expect(w.ask).toHaveBeenCalledWith({ personId: w.person.id, question: 'signups last week', surface: 'slash' });
    expect(ack + JSON.stringify(hooks.map((h) => h.body))).toContain(LOOKING);
    if (ack.includes(LOOKING)) expect(JSON.parse(ack).response_type).toBe('ephemeral');
    expect(hooks.every((h) => h.url === RESPONSE_URL && h.body.response_type === 'ephemeral')).toBe(true);
    expect(hooks.at(-1)!.body).toMatchObject({ replace_original: true });
    expect(JSON.stringify(hooks.at(-1)!.body)).toContain(CHART_SENT);
    expect(f.slack.of('files.uploadV2').map((c) => c.args.channel_id)).toEqual([w.dm]);
    expect(f.slack.calls.filter((c) => c.args?.channel === 'CPUBLIC')).toEqual([]);
  });

  it('keeps a metric choice and its answer private', async () => {
    let id = '';
    const w = await world(async (i) =>
      i.metricId ? answer() : { kind: 'clarify', text: 'Which one?', options: [{ metricId: id, label: 'Signups' }] },
    );
    id = (await metric(w, w.person.id)).id;
    await w.deliver(w.envelope(w.mention()));
    await eventually(() => expect(said()).toContain('Which one?'));
    const [button] = buttons(shown().map((s) => s.args));
    await w.click(button, { channel: 'CPUBLIC', ephemeral: true });
    await eventually(() => expect(said()).toContain('4321'));
    expect(w.ask).toHaveBeenLastCalledWith(
      expect.objectContaining({ personId: w.person.id, metricId: id, question: 'signups last week' }),
    );
    expect(publicly()).toEqual([]);
    for (const { body } of hooks) expect(body.response_type).toBe('ephemeral');
  });

  it('says nothing in the channel to someone it cannot match, and does not ask', async () => {
    const w = await world();
    f.slack.teams.get(w.team)!.users.get(w.user)!.is_restricted = true;
    await w.deliver(w.envelope(w.mention()));
    await w.slash();
    await eventually(() => expect(f.slack.of('chat.postMessage').length).toBeGreaterThan(0));
    await settle();
    expect(w.ask).not.toHaveBeenCalled();
    expect(publicly()).toEqual([]);
    expect(f.slack.of('chat.postMessage')).toHaveLength(1); // the one note, from resolvePerson
    expect(said()).not.toContain('4321');
  });
});

describe('acting once', () => {
  it('calls Ask once for an event delivered three times, also to another process', async () => {
    const w = await world();
    const body = w.envelope(w.dmEvent());
    for (const app of [w.app, w.app, w.build()]) expect((await w.deliver(body, app)).status).toBe(200);
    await eventually(() => expect(said()).toContain('4321'));
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(1);
    expect(times('4321')).toBe(1);
  });

  it('calls Ask once when copies of an event arrive together', async () => {
    const w = await world();
    const body = w.envelope(w.mention());
    await Promise.all([w.deliver(body), w.deliver(body), w.deliver(body, w.build())]);
    await eventually(() => expect(said()).toContain('4321'));
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(1);
  });

  it('calls Ask once for a repeated /metrics request', async () => {
    const w = await world();
    await Promise.all([w.slash('signups', 'same-trigger'), w.slash('signups', 'same-trigger')]);
    await eventually(() => expect(w.ask).toHaveBeenCalled());
    await w.slash('signups', 'same-trigger');
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(1);
  });

  it.each(['together', 'one after the other'])('asks once for a metric button double-clicked, copies %s', async (how) => {
    const w = await world();
    const m = await metric(w, w.person.id);
    const press = (trigger: string) => w.click({ action_id: 'choose_metric_0', value: m.id }, { trigger });
    // Two clicks: same message, same button, their own trigger ids.
    if (how === 'together') await Promise.all([press('one'), press('two')]);
    else {
      await press('one');
      await press('two');
    }
    await eventually(() => expect(said()).toContain('4321'));
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(1);
    expect(times('4321')).toBe(1);
  });

  it('follows once and confirms once for a double-clicked Follow', async () => {
    const w = await world();
    const m = await metric(w, w.person.id);
    const press = (trigger: string) => w.click({ action_id: 'follow_0', value: m.id }, { trigger });
    await Promise.all([press('one'), press('two')]);
    await eventually(async () => expect(await followers(w)).toEqual([{ person_id: w.person.id, metric_id: m.id }]));
    await eventually(() => expect(shown()).toHaveLength(1));
    await settle();
    expect(shown()).toHaveLength(1);
    expect(times(UNAVAILABLE) + times(SORRY)).toBe(0);
  });
});

describe('every button checks access now', () => {
  const unavailable = async (w: World, value: string, action = 'follow') => {
    const before = times(UNAVAILABLE);
    await w.click({ action_id: `${action}_0`, value }, { ts: `17${Math.random()}` });
    await eventually(() => expect(times(UNAVAILABLE)).toBe(before + 1));
  };

  it.each(['follow', 'choose_metric'])('%s: refused once access is gone, naming nothing', async (action) => {
    const w = await world();
    const m = await metric(w, w.person.id);
    await ungrant(w, m.id);
    await unavailable(w, m.id, action);
    expect(await followers(w)).toEqual([]);
    expect(w.ask).not.toHaveBeenCalled();
    expect(said()).not.toContain(m.name);
    expect(publicly()).toEqual([]);
  });

  it.each(['follow', 'choose_metric'])('%s: a forged, foreign, hidden or archived id looks like no metric', async (action) => {
    const w = await world();
    const other = await world();
    const foreign = await metric(other, other.person.id);
    const hidden = await metric(w);
    const archived = await metric(w, w.person.id);
    await t.db.asOrg(w.o.org, (tx) => tx.query('UPDATE metrics SET archived_at = now() WHERE id = $1', [archived.id]));
    const replies: string[] = [];
    for (const id of [randomUUID(), 'not-an-id', foreign.id, hidden.id, archived.id]) {
      hooks = [];
      f.slack.calls.length = 0;
      await unavailable(w, id, action);
      replies.push(JSON.stringify(shown().map((s) => [s.via, s.args.text, s.args.blocks])));
    }
    expect(new Set(replies).size).toBe(1);
    expect(await followers(w)).toEqual([]);
    expect(await followers(other)).toEqual([]);
    expect(w.ask).not.toHaveBeenCalled();
  });

  it('refuses a removed person’s old buttons', async () => {
    const w = await world();
    const m = await metric(w, w.person.id);
    await f.setStatus(t, w.o, w.person.id, 'removed');
    await w.click({ action_id: 'follow_0', value: m.id });
    await w.click({ action_id: 'choose_metric_0', value: m.id });
    // control: somebody who still has access is served, so the clicks above were handled and refused
    const second = await f.addPerson(t, w.o);
    const secondUser = f.addUser(w.team, second.email);
    await t.db.asOrg(w.o.org, (tx) =>
      insert(tx, 'grants', { org_id: w.o.org, who_kind: 'person', person_id: second.id, metric_id: m.id, level: 1, granted_by: w.o.admin }),
    );
    await w.click({ action_id: 'follow_0', value: m.id }, { by: secondUser, channel: 'CPUBLIC' });
    await eventually(async () => expect(await followers(w)).toEqual([{ person_id: second.id, metric_id: m.id }]));
    await settle();
    expect(await followers(w)).toHaveLength(1);
    expect(w.ask).not.toHaveBeenCalled();
    expect(said()).not.toContain(m.name);
    expect(publicly()).toEqual([]);
  });

  it('acts for whoever pressed the button in a shared channel, never for the one it was made for', async () => {
    const w = await world();
    const m = await metric(w, w.person.id);
    const colleague = await f.addPerson(t, w.o);
    const colleagueUser = f.addUser(w.team, colleague.email);
    const guest = f.addUser(w.team, w.person.email, { is_restricted: true });
    const shared = { channel: 'CPUBLIC' };

    await w.click({ action_id: 'follow_0', value: m.id }, { ...shared, by: colleagueUser });
    await eventually(() => expect(times(UNAVAILABLE)).toBe(1));
    await w.click({ action_id: 'choose_metric_0', value: m.id }, { ...shared, by: guest });
    await settle();
    expect(await followers(w)).toEqual([]);
    expect(w.ask).not.toHaveBeenCalled();
    expect(said()).not.toContain(m.name);

    // the owner of the message is not blocked by the others' clicks
    await w.click({ action_id: 'follow_0', value: m.id }, shared);
    await eventually(async () => expect(await followers(w)).toEqual([{ person_id: w.person.id, metric_id: m.id }]));
    await settle();
    expect(publicly()).toEqual([]);
    for (const { body } of hooks) {
      expect(body.response_type).toBe('ephemeral');
      expect(body.replace_original ?? false).toBe(false); // the shared message stays
    }
  });

  it('asks as the person who chose, when a colleague with access presses the button', async () => {
    const w = await world();
    const colleague = await f.addPerson(t, w.o);
    const colleagueUser = f.addUser(w.team, colleague.email);
    const m = await metric(w, colleague.id);
    await w.click({ action_id: 'choose_metric_0', value: m.id }, { by: colleagueUser, channel: 'CPUBLIC' });
    await eventually(() => expect(said()).toContain('4321'));
    expect(w.ask).toHaveBeenCalledWith(expect.objectContaining({ personId: colleague.id, metricId: m.id }));
    expect(publicly()).toEqual([]);
    expect(shown().filter((s) => s.to === w.user || s.to === w.dm)).toEqual([]);
  });

  it('shows nothing for an open button, whose page checks access itself', async () => {
    const w = await world();
    const m = await metric(w, w.person.id);
    await ungrant(w, m.id);
    expect((await w.click({ action_id: 'open_1' })).status).toBe(200);
    await settle();
    expect(said()).not.toContain(m.name);
    expect(w.ask).not.toHaveBeenCalled();
    expect(await followers(w)).toEqual([]);
    expect(publicly()).toEqual([]);
  });
});

describe('escaping and limits', () => {
  const hostile = '<!channel> <@U1> <https://evil.test|Open in Pulse> a&b';

  it.each([
    ['a DM', (w: World) => w.deliver(w.envelope(w.dmEvent()))],
    ['a mention', (w: World) => w.deliver(w.envelope(w.mention()))],
    ['/metrics', (w: World) => w.slash()],
  ])('escapes what Ask returns in %s', async (_name, request) => {
    const w = await world(answer({ text: `${hostile} 4321`, chart: { ...chart, title: hostile } }));
    await request(w);
    await eventually(() => expect(said()).toContain('4321'));
    for (const s of shown()) expect(markup(s.args)).not.toMatch(/<[!@#h]|a&b/);
    expect(said()).toContain('&lt;!channel&gt; &lt;@U1&gt;');
  });

  it('escapes a clarification', async () => {
    let metricId = '';
    const w = await world(async () => ({ kind: 'clarify', text: hostile, options: [{ metricId, label: `${'n'.repeat(200)} <!here>` }] }));
    metricId = (await metric(w, w.person.id)).id;
    await w.deliver(w.envelope(w.mention()));
    await eventually(() => expect(said()).toContain('&lt;!channel&gt;'));
    for (const s of shown()) expect(markup(s.args)).not.toMatch(/<[!@#h]/);
    for (const b of buttons(shown().map((s) => s.args))) {
      expect(b.text.type).toBe('plain_text');
      expect(b.text.text.length).toBeLessThanOrEqual(75);
    }
  });

  it.each([
    ['a DM', (w: World) => w.deliver(w.envelope(w.dmEvent()))],
    ['a mention', (w: World) => w.deliver(w.envelope(w.mention()))],
    ['/metrics', (w: World) => w.slash()],
  ])('keeps a very long reply and chart title within Slack’s limits in %s', async (_name, request) => {
    const long = `${'word & '.repeat(8000)}\nthe end`;
    const w = await world(answer({ text: long, chart: { ...chart, title: 'T'.repeat(5000) } }));
    await request(w);
    await eventually(() => expect(f.slack.of('files.uploadV2')).toHaveLength(1));
    await eventually(() => expect(said()).toContain('word'));
    await settle();
    for (const { args } of shown()) {
      expect((args.text ?? '').length).toBeLessThanOrEqual(40_000);
      expect((args.blocks ?? []).length).toBeLessThanOrEqual(50);
      for (const block of args.blocks ?? []) {
        if (block.type === 'section') expect(block.text.text.length).toBeLessThanOrEqual(3000);
      }
    }
    const [upload] = f.slack.of('files.uploadV2');
    for (const key of ['alt_text', 'title', 'filename']) expect((upload!.args[key] ?? '').length).toBeLessThanOrEqual(1000);
  });
});

describe('failure', () => {
  it.each([
    ['a DM', (w: World) => w.envelope(w.dmEvent())],
    ['a mention', (w: World) => w.envelope(w.mention())],
  ])('apologises once in %s, and a redelivery does not try again', async (_name, event) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world(async () => {
      throw new Error('model unavailable');
    });
    const body = event(w);
    await w.deliver(body);
    await eventually(() => expect(times(SORRY)).toBe(1));
    await w.deliver(body);
    await settle();
    expect(times(SORRY)).toBe(1);
    expect(w.ask).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalled();
    expect(said()).not.toContain('model unavailable');
    expect(publicly()).toEqual([]);
  });

  it('apologises for /metrics through response_url', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world(async () => {
      throw new Error('model unavailable');
    });
    await w.slash();
    await eventually(() => expect(times(SORRY)).toBe(1));
    expect(hooks.at(-1)!.body.response_type).toBe('ephemeral');
  });

  it('does not ask or answer again when posting the answer fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world();
    f.slack.failing.set('chat.update', f.requestError);
    const body = w.envelope(w.dmEvent());
    await w.deliver(body);
    await eventually(() => expect(f.slack.of('chat.update').length).toBeGreaterThan(0));
    await settle();
    f.slack.failing.clear();
    await w.deliver(body);
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(1);
    // the answer was attempted once; at most an apology follows
    expect(times('4321')).toBe(1);
    expect(times(SORRY)).toBeLessThanOrEqual(1);
  });
});

describe('the question', () => {
  const clarify = (id: () => string) => async (i: Parameters<Ask>[0]): Promise<AskReply> =>
    i.metricId ? answer() : { kind: 'clarify', text: 'Which one?', options: [{ metricId: id(), label: 'Signups' }] };
  const offered = (w: World) => eventually(() => {
    const [button] = buttons(shown().map((s) => s.args));
    expect(button).toBeDefined();
    return button;
  });

  it('comes back whole after a choice, though the button holds only its start', async () => {
    let id = '';
    const w = await world(clarify(() => id));
    id = (await metric(w, w.person.id)).id;
    const long = `signups ${'and more '.repeat(40)}`.trim();
    const logged = (question: string, personId: string) =>
      t.db.asOrg(w.o.org, (tx) =>
        insert(tx, 'ask_log', { org_id: w.o.org, person_id: personId, surface: 'slack_dm', question }),
      );
    await w.deliver(w.envelope(w.dmEvent(long)));
    const button = await offered(w);
    expect(button.block_id).toBe(`${long.length}:${long.slice(0, 245)}`);
    await logged(long, w.person.id);
    await logged(`${long} somebody else's`, (await f.addPerson(t, w.o)).id);
    await w.click(button);
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(2));
    expect(w.ask.mock.calls[1]![0].question).toBe(long);
  });

  it('comes back whole when it is made of characters of two units', async () => {
    let id = '';
    const w = await world(clarify(() => id));
    id = (await metric(w, w.person.id)).id;
    const long = '😀'.repeat(200);
    await w.deliver(w.envelope(w.dmEvent(long)));
    const button = await offered(w);
    await t.db.asOrg(w.o.org, (tx) =>
      insert(tx, 'ask_log', { org_id: w.o.org, person_id: w.person.id, surface: 'slack_dm', question: long }),
    );
    await w.click(button);
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(2));
    expect(w.ask.mock.calls[1]![0].question).toBe(long);
  });

  it('is the kept start when no log row has it', async () => {
    let id = '';
    const w = await world(clarify(() => id));
    id = (await metric(w, w.person.id)).id;
    await w.deliver(w.envelope(w.dmEvent('x'.repeat(400))));
    await w.click(await offered(w));
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(2));
    expect(w.ask.mock.calls[1]![0].question).toBe('x'.repeat(245));
  });

  it('is decoded from Slack’s escaping', async () => {
    const w = await world();
    await w.deliver(w.envelope(w.dmEvent('p95 &lt; 200 &amp;&amp; errors &gt; 1, not &amp;lt;')));
    await eventually(() => expect(w.ask).toHaveBeenCalled());
    expect(w.ask.mock.calls[0]![0].question).toBe('p95 < 200 && errors > 1, not &lt;');
  });

  it.each([
    ['a DM', (w: World) => w.deliver(w.envelope(w.dmEvent('  ')))],
    ['a mention', (w: World) => w.deliver(w.envelope(w.mention('')))],
    ['/metrics', (w: World) => w.slash('')],
  ])('when empty in %s, gets a hint and is not asked', async (_name, request) => {
    const w = await world();
    await request(w);
    await eventually(() => expect(times('Ask me about a metric')).toBe(1));
    await settle();
    expect(w.ask).not.toHaveBeenCalled();
    expect(shown()).toHaveLength(1);
    expect(publicly()).toEqual([]);
  });
});

const clarifyThen = (id: () => string, then: AskReply = answer()) => async (i: Parameters<Ask>[0]): Promise<AskReply> =>
  i.metricId ? then : { kind: 'clarify', text: 'Which one?', options: [{ metricId: id(), label: 'Signups' }] };
const offeredButtons = (count = 1) =>
  eventually(() => {
    const found = buttons(shown().map((s) => s.args));
    expect(found.length).toBeGreaterThanOrEqual(count);
    return found;
  });
const ageClaims = (w: World) =>
  t.db.asOrg(w.o.org, (tx) => tx.query("UPDATE slack_events SET received_at = now() - interval '3 minutes'"));
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

it('uploads the chart of a threaded mention to the DM without the channel’s thread', async () => {
  const w = await world(answer({ chart }));
  await w.deliver(w.envelope(w.mention('signups', { thread_ts: '1699999999.000001' })));
  await eventually(() => expect(said()).toContain(CHART_SENT));
  expect(f.slack.of('files.uploadV2')[0]!.args).not.toHaveProperty('thread_ts');
  expect(f.slack.of('chat.postEphemeral')[0]!.args.thread_ts).toBe('1699999999.000001');
});

describe('pressing a button again', () => {
  it('works after Ask failed', async () => {
    quiet();
    let fail = true;
    const w = await world(async () => {
      if (fail) throw new Error('model unavailable');
      return answer();
    });
    const m = await metric(w, w.person.id);
    const press = () => w.click({ action_id: 'choose_metric_0', value: m.id });
    await press();
    await eventually(() => expect(times(SORRY)).toBe(1));
    fail = false;
    await press();
    await eventually(() => expect(said()).toContain('4321'));
  });

  it('works after access is granted', async () => {
    const w = await world();
    const m = await metric(w);
    const press = () => w.click({ action_id: 'follow_0', value: m.id });
    await press();
    await eventually(() => expect(times(UNAVAILABLE)).toBe(1));
    await t.db.asOrg(w.o.org, (tx) =>
      insert(tx, 'grants', { org_id: w.o.org, who_kind: 'person', person_id: w.person.id, metric_id: m.id, level: 1, granted_by: w.o.admin }),
    );
    await press();
    await eventually(async () => expect(await followers(w)).toHaveLength(1));
  });

  it('works once a refused person is let in', async () => {
    const w = await world();
    const m = await metric(w, w.person.id);
    const slackUser = f.slack.teams.get(w.team)!.users.get(w.user)!;
    slackUser.is_restricted = true;
    const press = () => w.click({ action_id: 'follow_0', value: m.id });
    await press();
    await eventually(() => expect(f.slack.of('chat.postMessage')).toHaveLength(1));
    await settle();
    slackUser.is_restricted = false;
    await t.db.asOrg(w.o.org, (tx) => tx.query("UPDATE slack_identities SET checked_at = now() - interval '6 minutes'"));
    await press();
    await eventually(async () => expect(await followers(w)).toHaveLength(1));
  });

  it('follows again after an unfollow, but not within 2 minutes', async () => {
    const w = await world();
    const m = await metric(w, w.person.id);
    const press = () => w.click({ action_id: 'follow_0', value: m.id });
    await press();
    await eventually(() => expect(shown()).toHaveLength(1));
    await t.db.asOrg(w.o.org, (tx) => tx.query('DELETE FROM subscriptions'));
    await press();
    await settle();
    expect(await followers(w)).toEqual([]);
    await ageClaims(w);
    await press();
    await eventually(async () => expect(await followers(w)).toHaveLength(1));
  });

  it('acts once when two processes get the same click together', async () => {
    const w = await world();
    const m = await metric(w, w.person.id);
    await Promise.all([w.app, w.build()].map((to) => w.click({ action_id: 'choose_metric_0', value: m.id }, { to })));
    await eventually(() => expect(said()).toContain('4321'));
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(1);
  });

  it('leaves the claim of a later press alone when the first one fails late', async () => {
    quiet();
    const fail = Promise.withResolvers<AskReply>();
    const w = await world((i) => (w.ask.mock.calls.length === 1 ? fail.promise : new Promise(() => i)));
    const m = await metric(w, w.person.id);
    const press = () => w.click({ action_id: 'choose_metric_0', value: m.id });
    await press();
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(1));
    await ageClaims(w);
    await press();
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(2));
    fail.reject(new Error('too late'));
    await eventually(() => expect(times(SORRY)).toBe(1));
    await press();
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(2);
  });

  it('says once that a metric is unavailable, for two clicks shortly after each other', async () => {
    const w = await world();
    const m = await metric(w);
    const press = () => w.click({ action_id: 'follow_0', value: m.id });
    await press();
    await eventually(() => expect(times(UNAVAILABLE)).toBe(1));
    await press();
    await settle();
    expect(times(UNAVAILABLE)).toBe(1);
  });

  it('never runs an event again, however old', async () => {
    const w = await world();
    const body = w.envelope(w.dmEvent());
    await w.deliver(body);
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(1));
    await ageClaims(w);
    await w.deliver(body);
    await settle();
    expect(w.ask).toHaveBeenCalledTimes(1);
  });
});

describe('a rate limit', () => {
  const limitOnce = (method: string) => {
    let refused = 0;
    f.slack.failing.set(method, () => {
      refused++;
      return new WebAPIRateLimitedError(1);
    });
    setTimeout(() => f.slack.failing.delete(method), 500);
    return () => refused;
  };

  it.each([
    ['the answer', async () => answer(), '4321'],
    ['the apology', async (): Promise<AskReply> => { throw new Error('no'); }, SORRY],
  ])('delays %s by Retry-After and then delivers it', async (_name, reply, text) => {
    quiet();
    vi.spyOn(Math, 'random').mockReturnValue(0); // no more than the wait Slack asks for
    const w = await world(reply);
    const refused = limitOnce('chat.update');
    await w.deliver(w.envelope(w.dmEvent()));
    await eventually(() => expect(f.slack.of('chat.update')).toHaveLength(2));
    await settle();
    expect(refused()).toBe(1);
    expect(f.slack.of('chat.update').map((c) => c.args.text)).toEqual([text, text].map((s) => expect.stringContaining(s)));
    expect(w.ask).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the answer', (id: string): AskReply => answer({ metricIds: [id], chart })],
    ['a choice', (id: string): AskReply => ({ kind: 'clarify', text: 'Which 4321?', options: [{ metricId: id, label: 'Hidden' }] })],
  ])('does not post %s when access was taken away during the wait (R100)', async (_name, reply) => {
    quiet();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let id = '';
    const w = await world(async () => reply(id));
    id = (await metric(w, w.person.id)).id;
    limitOnce('chat.update');
    await w.deliver(w.envelope(w.dmEvent()));
    await eventually(() => expect(f.slack.of('chat.update')).toHaveLength(1));
    await ungrant(w, id);
    f.slack.calls.length = 0;
    await eventually(() => expect(times(UNAVAILABLE)).toBe(1));
    await settle();
    expect(said()).not.toMatch(/4321|Hidden/);
    expect(f.slack.of('files.uploadV2')).toEqual([]);
  });

  it('adds a random part to the wait, so that a burst does not come back at once', async () => {
    quiet();
    vi.spyOn(Math, 'random').mockReturnValue(0.2);
    const w = await world();
    limitOnce('chat.update');
    await w.deliver(w.envelope(w.dmEvent()));
    await eventually(() => expect(f.slack.of('chat.update')).toHaveLength(1));
    await sleep(1800);
    expect(f.slack.of('chat.update')).toHaveLength(1);
    await eventually(() => expect(f.slack.of('chat.update')).toHaveLength(2));
  });
});

describe('a slow or broken database', () => {
  it.each([
    ['/metrics', (w: World) => w.slash()],
    ['a click', (w: World, id: string) => w.click({ action_id: 'choose_metric_0', value: id })],
  ])('does not hold up the answer to %s', async (_name, request) => {
    const w = await world();
    const m = await metric(w, w.person.id);
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const taken = new Promise<void>((r) => (locked = r));
    const lock = t.db.asOrg(w.o.org, async (tx) => {
      await tx.query('LOCK TABLE slack_events IN EXCLUSIVE MODE');
      locked();
      await held;
    });
    await taken;
    try {
      await promptly(request(w, m.id));
    } finally {
      release();
      await lock;
    }
    await eventually(() => expect(said()).toContain('4321'));
  });

  it('apologises when /metrics cannot be recorded', async () => {
    quiet();
    const w = await world();
    expect((await w.slash('signups', 'bad\0trigger')).status).toBe(200);
    await eventually(() => expect(times(SORRY)).toBe(1));
    expect(w.ask).not.toHaveBeenCalled();
  });
});

describe('small print', () => {
  it('asks the question the button came from, not another with the same start', async () => {
    let id = '';
    const w = await world(clarifyThen(() => id));
    id = (await metric(w, w.person.id)).id;
    const first = `${'a'.repeat(300)} first`;
    await w.deliver(w.envelope(w.dmEvent(first)));
    const [button] = await offeredButtons();
    for (const question of [first, `${'a'.repeat(300)} and the second`]) {
      await t.db.asOrg(w.o.org, (tx) =>
        insert(tx, 'ask_log', { org_id: w.o.org, person_id: w.person.id, surface: 'slack_dm', question }),
      );
    }
    await w.click(button);
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(2));
    expect(w.ask.mock.calls[1]![0].question).toBe(first);
  });

  it('logs where an Ask error came from, with its code, never its message', async () => {
    const logged = quiet();
    const w = await world(async () => {
      throw Object.assign(new Error('walrus\n    at walrus'), { code: '57014' });
    });
    await w.deliver(w.envelope(w.dmEvent()));
    await eventually(() => expect(times(SORRY)).toBe(1));
    const out = logged.mock.calls.flat().join(' ');
    expect(out).toContain('57014');
    expect(out).toMatch(/ at .*events\.test/);
    expect(out).not.toContain('walrus');
  });

  it('does not follow a redirect from a response_url', async () => {
    const inits: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => (inits.push(init), new Response('ok')));
    const w = await world();
    await w.slash();
    await eventually(() => expect(inits.length).toBeGreaterThan(0));
    expect(inits.every((i) => i.redirect === 'error')).toBe(true);
  });

  it('cuts text without splitting a character', async () => {
    let id = '';
    const emoji = `x${'😀'.repeat(300)}`;
    const w = await world(async () => ({ kind: 'clarify', text: 'Which one?', options: [{ metricId: id, label: emoji }] }));
    id = (await metric(w, w.person.id)).id;
    await w.deliver(w.envelope(w.dmEvent(emoji)));
    const [button] = await offeredButtons();
    for (const text of [button.text.text, button.block_id]) expect(text.isWellFormed()).toBe(true);
    expect(button.text.text.length).toBeLessThanOrEqual(75);
    expect(button.block_id.length).toBeLessThanOrEqual(255);
  });

  it('answers a click in the thread of its message', async () => {
    const w = await world(answer({ chart }));
    const m = await metric(w, w.person.id);
    const thread = '1699999999.000001';
    await w.click({ action_id: 'choose_metric_0', value: m.id }, { thread });
    await eventually(() => expect(f.slack.of('files.uploadV2')).toHaveLength(1));
    expect(f.slack.of('chat.postMessage')[0]!.args.thread_ts).toBe(thread);
    expect(f.slack.of('files.uploadV2')[0]!.args.thread_ts).toBe(thread);
    await w.click({ action_id: 'choose_metric_0', value: m.id }, { thread, ephemeral: true, channel: 'CPUBLIC', ts: '1.2' });
    await eventually(() => expect(hooks).toHaveLength(1));
    expect(hooks[0]!.body.thread_ts).toBe(thread);
  });

  it('keeps the surface slash for a choice made under /metrics', async () => {
    let id = '';
    const w = await world(clarifyThen(() => id));
    id = (await metric(w, w.person.id)).id;
    await w.slash();
    const [button] = await offeredButtons();
    await w.click(button, { channel: 'CPUBLIC', ephemeral: true });
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(2));
    expect(w.ask.mock.calls[1]![0]).toMatchObject({ surface: 'slash', question: 'signups last week' });
  });

  it('answers a question sent along with a file', async () => {
    const w = await world();
    await w.deliver(w.envelope(w.dmEvent('signups', { subtype: 'file_share', files: [{ id: 'F1' }] })));
    await eventually(() => expect(said()).toContain('4321'));
  });
});

describe('what is ignored', () => {
  it('ignores bots, its own messages, edits, deletions and channel chatter', async () => {
    const w = await world();
    f.addUser(w.team, undefined, { id: 'UBOT', is_bot: true });
    const ignored = [
      w.dmEvent('own', { user: 'UBOT', bot_id: 'B1' }),
      w.dmEvent('other bot', { bot_id: 'B2' }),
      w.dmEvent('bot message', { subtype: 'bot_message', bot_id: 'B2', user: undefined }),
      w.dmEvent('edit', { subtype: 'message_changed', user: undefined, message: { user: w.user, text: 'signups' } }),
      w.dmEvent('deletion', { subtype: 'message_deleted', user: undefined, deleted_ts: '1700000001.000100' }),
      w.mention('bot mention', { bot_id: 'B2' }),
      w.mention('edited mention', { edited: { user: w.user, ts: '1700000009.000000' } }),
      { ...w.dmEvent('chatter'), channel_type: 'channel', channel: 'CPUBLIC' },
    ];
    for (const event of ignored) expect((await w.deliver(w.envelope(event))).status).toBe(200);
    await settle();
    expect(w.ask).not.toHaveBeenCalled();
    expect(f.slack.sent()).toEqual([]);

    await w.deliver(w.envelope(w.dmEvent('a real one'))); // control
    await eventually(() => expect(w.ask).toHaveBeenCalledTimes(1));
    expect(w.ask.mock.calls[0]![0].question).toBe('a real one');
  });
});

describe('logging', () => {
  it('logs neither questions, replies nor response URLs', async () => {
    let out = '';
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void (out += args.map(String).join(' ')));
    }
    let id = '';
    const w = await world(async (i) =>
      i.metricId ? answer({ chart }) : { kind: 'clarify', text: 'Which walrus?', options: [{ metricId: id, label: 'Walrus' }] },
    );
    id = (await metric(w, w.person.id)).id;
    await w.deliver(w.envelope(w.dmEvent('walrus count')));
    await eventually(() => expect(said()).toContain('Which walrus?'));
    await w.click({ action_id: 'choose_metric_0', value: id });
    await eventually(() => expect(said()).toContain('4321'));
    // and when Slack itself fails, whose errors can carry the request
    for (const method of ['chat.postMessage', 'chat.update', 'chat.postEphemeral', 'files.uploadV2']) {
      f.slack.failing.set(method, f.requestError);
    }
    hookFails = true;
    await w.deliver(w.envelope(w.dmEvent('walrus count')));
    await w.deliver(w.envelope(w.mention('walrus count')));
    await w.slash('walrus count');
    await eventually(() => expect(w.ask.mock.calls.length).toBeGreaterThanOrEqual(3));
    await settle();
    expect(out).not.toMatch(/walrus|4321|Zebra|hooks\.slack\.com|xoxb/i);
  });
});
