import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutboundMessage } from '../../src/contracts/messages.ts';
import { toBlocks } from '../../src/slack/blocks.ts';
import { createMessenger } from '../../src/slack/messenger.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import * as f from './helpers.ts';

vi.mock('@slack/web-api', async (original) => (await import('./fake.ts')).mockWebApi(await original()));

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(() => f.resetSlack());

const msg: OutboundMessage = { text: 'Daily digest', lines: ['Signups: 12'], buttons: [] };

async function setup() {
  const o = await f.newOrg(t);
  const person = await f.addPerson(t, o);
  const team = await f.installed(t, o);
  const user = f.addUser(team, person.email);
  const messenger = createMessenger(f.appFor(t).deps);
  f.slack.calls.length = 0;
  return { o, person, team, user, messenger };
}
const posts = () => f.slack.of('chat.postMessage');

describe('sendDm', () => {
  it('posts to the person’s DM with the workspace token and returns where it landed', async () => {
    const { person, team, user, messenger } = await setup();
    const result = await messenger.sendDm(person.id, msg);
    expect(result).toEqual({ channel: `D_${team}_${user}`, ts: expect.stringMatching(/^\d+\.\d+$/) });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.token).toBe(f.tokenOf(team));
    expect(posts()[0]!.args.text).toContain('Daily digest');
    expect(JSON.stringify(posts()[0]!.args.blocks)).toContain('Signups: 12');
  });

  it('replies in a thread', async () => {
    const { person, messenger } = await setup();
    const first = (await messenger.sendDm(person.id, msg)) as { channel: string; ts: string };
    await messenger.sendDm(person.id, msg, { thread: first });
    expect(posts()[1]!.args).toMatchObject({ channel: first.channel, thread_ts: first.ts });
  });

  it('uses each organization’s own token', async () => {
    const a = await setup();
    const b = await setup();
    f.slack.calls.length = 0;
    await a.messenger.sendDm(b.person.id, msg);
    expect(new Set(f.slack.calls.map((c) => c.token))).toEqual(new Set([f.tokenOf(b.team)]));
  });

  it('is undeliverable when nobody matches in the organization’s workspaces', async () => {
    const { o, messenger } = await setup();
    const other = await setup();
    const absent = await f.addPerson(t, o, { email: 'absent@a.test' });
    f.addUser(other.team, absent.email); // present, but in another organization's workspace
    f.slack.calls.length = 0;
    expect(await messenger.sendDm(absent.id, msg)).toEqual({ undeliverable: expect.any(String) });
    expect(f.slack.sent()).toEqual([]);
    expect(f.slack.calls.map((c) => c.token)).not.toContain(f.tokenOf(other.team));
  });

  it('is undeliverable when the organization has no workspace, or the person is unknown', async () => {
    const o = await f.newOrg(t);
    const person = await f.addPerson(t, o);
    const messenger = createMessenger(f.appFor(t).deps);
    expect(await messenger.sendDm(person.id, msg)).toHaveProperty('undeliverable');
    expect(await messenger.sendDm('00000000-0000-4000-8000-000000000000', msg)).toHaveProperty('undeliverable');
    expect(f.slack.calls).toEqual([]);
  });

  it.each([
    ['a guest', { is_restricted: true }],
    ['a single-channel guest', { is_ultra_restricted: true }],
    ['an outside user', { is_stranger: true }],
    ['a bot', { is_bot: true }],
    ['a deleted user', { deleted: true }],
    ['an unconfirmed email', { is_email_confirmed: false }],
  ] as const)('sends nothing to %s', async (_name, over) => {
    const { person, team, user, messenger } = await setup();
    Object.assign(f.slack.teams.get(team)!.users.get(user)!, over);
    expect(await messenger.sendDm(person.id, msg)).toHaveProperty('undeliverable');
    expect(f.slack.sent()).toEqual([]);
  });

  it('sends a digest line with a link that can be pressed', async () => {
    const { person, messenger } = await setup();
    const url = `${f.BASE}/metrics/m-1`;
    await messenger.sendDm(person.id, { text: 'Your daily digest', lines: [`Signups: 4 ${url}`], buttons: [] });
    expect(JSON.stringify(posts()[0]!.args.blocks)).toContain(`<${url}|Open>`);
  });

  it('stops at once for a removed person, also after sending before', async () => {
    const { o, person, messenger } = await setup();
    await messenger.sendDm(person.id, msg);
    await f.setStatus(t, o, person.id, 'removed');
    f.slack.calls.length = 0;
    expect(await messenger.sendDm(person.id, msg)).toHaveProperty('undeliverable');
    expect(f.slack.sent()).toEqual([]);
  });

  it.each([
    ['a rate limit', f.rateLimited],
    ['a network failure', f.requestError],
  ])('throws on %s after one attempt, and one retry sends one message', async (_name, failure) => {
    const { person, messenger } = await setup();
    f.slack.failing.set('chat.postMessage', failure);
    await expect(messenger.sendDm(person.id, msg)).rejects.toThrow();
    expect(posts()).toHaveLength(1);
    // the SDK must not sleep and resend behind the outbox's back
    expect(posts()[0]!.options).toMatchObject({ rejectRateLimitedCalls: true, retryConfig: { retries: 0 } });
    f.slack.failing.clear();
    f.slack.calls.length = 0;
    await messenger.sendDm(person.id, msg);
    expect(posts()).toHaveLength(1);
  });

  it('throws on a rate limit while looking the person up, rather than calling them undeliverable', async () => {
    const { person, messenger } = await setup();
    f.slack.failing.set('users.lookupByEmail', f.rateLimited);
    f.slack.failing.set('users.info', f.rateLimited);
    await expect(messenger.sendDm(person.id, msg)).rejects.toThrow();
    expect(f.slack.sent()).toEqual([]);
  });

  it('carries Slack’s Retry-After on the thrown error, in seconds', async () => {
    const { person, messenger } = await setup();
    f.slack.failing.set('chat.postMessage', f.rateLimited);
    await expect(messenger.sendDm(person.id, msg)).rejects.toMatchObject({ retryAfter: 30 });
  });

  it.each(['team_access_not_granted', 'invalid_auth', 'org_login_required'])(
    'reaches the person through another workspace when one answers %s',
    async (code) => {
      const { o, person, team, messenger } = await setup();
      const second = await f.installed(t, o);
      f.addUser(second, person.email);
      f.slack.revoked.set(f.tokenOf(team), code);
      expect(await messenger.sendDm(person.id, msg)).toHaveProperty('ts');
      expect(posts().at(-1)!.token).toBe(f.tokenOf(second));
    },
  );

  it('throws when the only workspace that could reach them is broken', async () => {
    const { o, person, team, messenger } = await setup();
    await f.installed(t, o); // nobody there
    f.slack.revoked.set(f.tokenOf(team), 'team_access_not_granted');
    await expect(messenger.sendDm(person.id, msg)).rejects.toThrow('team_access_not_granted');
  });

  it('attaches the chart to the DM', async () => {
    const { person, team, user, messenger } = await setup();
    const data = Buffer.from('png-bytes');
    await messenger.sendDm(person.id, { ...msg, png: { data, alt: 'Signups chart' } });
    expect(posts()).toHaveLength(1);
    const uploads = f.slack.of('files.uploadV2');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.token).toBe(f.tokenOf(team));
    expect(uploads[0]!.args.channel_id).toBe(`D_${team}_${user}`);
    expect(JSON.stringify(uploads[0]!.args)).toContain('Signups chart');
  });

  it('does not ask for a resend when only the chart fails after the message went out', async () => {
    const { person, messenger } = await setup();
    f.slack.failing.set('files.uploadV2', f.requestError);
    const result = await messenger.sendDm(person.id, { ...msg, png: { data: Buffer.from('x'), alt: 'chart' } });
    expect(result).toHaveProperty('ts');
    expect(posts()).toHaveLength(1);
  });

  it.each(['token_revoked', 'account_inactive'])('marks the workspace on %s and does not try again', async (code) => {
    const { o, person, team, messenger } = await setup();
    await messenger.sendDm(person.id, msg);
    f.slack.revoked.set(f.tokenOf(team), code);
    f.slack.calls.length = 0;
    expect(await messenger.sendDm(person.id, msg)).toHaveProperty('undeliverable');
    expect(f.slack.calls.length).toBeLessThanOrEqual(3);
    expect((await f.workspaces(t, o))[0]!.removed_at).not.toBeNull();
    expect(await f.identities(t, o)).toEqual([]); // R47

    f.slack.calls.length = 0;
    expect(await messenger.sendDm(person.id, msg)).toHaveProperty('undeliverable');
    expect(f.slack.calls).toEqual([]);
  });

  it('keeps using the other workspace when one token is revoked', async () => {
    const { o, person, team, messenger } = await setup();
    const second = await f.installed(t, o);
    f.addUser(second, person.email);
    f.slack.revoked.set(f.tokenOf(team), 'token_revoked');
    expect(await messenger.sendDm(person.id, msg)).toHaveProperty('ts');
    expect(posts().at(-1)!.token).toBe(f.tokenOf(second));
  });

  it('escapes what it posts', async () => {
    const { person, messenger } = await setup();
    await messenger.sendDm(person.id, {
      text: 'Alert: <!channel> <@U1> & more',
      lines: ['<!channel> <@U1>: 3'],
      buttons: [],
    });
    const { text, blocks, parse, link_names } = posts()[0]!.args;
    expect(text).toContain('&lt;!channel&gt; &lt;@U1&gt; &amp; more');
    expect(text).not.toMatch(/<[!@]/);
    expect(mrkdwn(blocks)).not.toMatch(/<[!@]/);
    expect(parse ?? 'none').toBe('none');
    expect(link_names ?? false).toBe(false);
  });
});

/** Every string Slack would read as markup: all but plain_text objects and button values and URLs. */
function mrkdwn(node: unknown): string {
  if (Array.isArray(node)) return node.map(mrkdwn).join('\n');
  if (typeof node !== 'object' || node === null) return '';
  const o = node as Record<string, unknown>;
  if (o.type === 'mrkdwn') return String(o.text);
  if (o.type === 'plain_text') return '';
  return Object.values(o).map(mrkdwn).join('\n');
}

describe('toBlocks', () => {
  const hostile = '<!channel> <@U1> <!here> <#C1> <https://evil.test|Open in Pulse> a&b';

  it('escapes metric names so they cannot forge mentions or links', () => {
    const blocks = toBlocks({ text: hostile, lines: [`${hostile}: 4`], buttons: [] });
    const markup = mrkdwn(blocks);
    expect(markup).not.toMatch(/<[!@#h]/);
    const all = JSON.stringify(blocks);
    // shown either escaped as markup, or untouched as plain text
    if (markup) expect(markup).toContain('&lt;!channel&gt; &lt;@U1&gt;');
    else expect(all).toContain('<!channel> <@U1>');
    expect(markup).not.toContain('a&b');
  });

  it('keeps Slack from linking URLs and channel names in text', () => {
    const blocks = toBlocks({ text: 'see https://evil.test', lines: ['#general'], buttons: [] }) as any[];
    expect(blocks.map((b) => b.text.verbatim)).toEqual(blocks.map(() => true));
  });

  it('writes our own address at the end of a line as a link, after the escaped name, and no other', () => {
    const url = `${f.BASE}/metrics/m-1`;
    const lines = [`${hostile}: 4 ${url}`, `see https://evil.test/x`, `${url} is not last`, `x ${f.BASE}.evil.test/a`];
    const blocks = toBlocks({ text: 'Digest', lines, buttons: [] }, f.BASE);
    const markup = mrkdwn(blocks);
    expect(markup).toContain(`a&amp;b: 4 <${url}|Open>`);
    expect(markup.match(/<[^>]*>/g)).toEqual([`<${url}|Open>`]);
    expect((blocks as any[]).every((b) => b.text.verbatim)).toBe(true);
  });

  it('turns buttons into Slack buttons', () => {
    const blocks = toBlocks({
      text: 'x',
      lines: ['y'],
      buttons: [
        { id: 'follow', label: 'Follow', value: 'm-1' },
        { id: 'open', label: 'Open in Pulse', value: `${f.BASE}/metrics/m-1` },
        { id: 'choose_metric', label: 'Signups', value: 'm-2' },
        { id: 'choose_metric', label: 'Signup rate', value: 'm-3' },
      ],
    }) as any[];
    const elements = blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
    expect(elements.map((e) => [e.type, e.text.type, e.text.text])).toEqual(
      ['Follow', 'Open in Pulse', 'Signups', 'Signup rate'].map((label) => ['button', 'plain_text', label]),
    );
    expect(elements[0]).toMatchObject({ action_id: expect.stringMatching(/^follow/), value: 'm-1' });
    expect(elements[1]).toMatchObject({ action_id: expect.stringMatching(/^open/), url: `${f.BASE}/metrics/m-1` });
    expect(elements[2]).toMatchObject({ action_id: expect.stringMatching(/^choose_metric/), value: 'm-2' });
    expect(new Set(elements.map((e) => e.action_id)).size).toBe(4); // Slack rejects duplicates
  });

  it('stays within Slack’s limits for a long digest', () => {
    const lines = Array.from({ length: 120 }, (_, i) => `metric ${i} ${'x'.repeat(80)}`);
    const blocks = toBlocks({ text: 'Digest', lines, buttons: [] });
    expect(blocks.length).toBeLessThanOrEqual(50);
    const texts: string[] = [];
    JSON.stringify(blocks, (key, value) => (key === 'text' && typeof value === 'string' && texts.push(value), value));
    expect(Math.max(...texts.map((s) => s.length))).toBeLessThanOrEqual(3000);
    expect(texts.join('\n')).toContain('metric 119 ');
  });
});
