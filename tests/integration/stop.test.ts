// Stopping the web server while people in Slack wait for answers.
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Agent, request as send } from 'node:http';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { AskReply } from '../../src/contracts/ask.ts';
import type { Db } from '../../src/lib/db.ts';
import { createApp } from '../../src/server/app.ts';
import { serveApp } from '../../src/server/serve.ts';
import { answersDone } from '../../src/slack/events.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { type Personas, seedPersonas } from '../helpers/seed.ts';
import { slack } from '../slack/helpers.ts';
import { hooks } from './outside.ts';
import { connectSlack, signIn, slackUser, wire } from './world.ts';

vi.mock('@slack/web-api', async (original) => (await import('../slack/fake.ts')).mockWebApi(await original()));

const LOOKING = 'Looking that up…';
const AGAIN = 'Sorry, Pulse is restarting. Please ask again.';

let t: TestDb;
let p: Personas;
beforeAll(async () => {
  t = await createTestDb();
  p = await seedPersonas(t.db);
  await connectSlack(t.db, p.org, p.priya, p.team);
});
afterAll(() => t?.drop());
beforeEach(() => {
  slack.calls.length = 0;
  slack.before = async () => {};
  hooks.length = 0;
});

/** The server, a person in its Slack, and an Ask that answers when the test says so. */
async function world() {
  let closed = 0;
  // The test's database stays open for the next test.
  const refuse = <T>(fn: () => Promise<T>) => (closed ? Promise.reject(new Error('the database is closed')) : fn());
  const db: Db = {
    asOrg: (id, fn) => refuse(() => t.db.asOrg(id, fn)),
    asPerson: (id, fn) => refuse(() => t.db.asPerson(id, fn)),
    asPlatform: (fn) => refuse(() => t.db.asPlatform(fn)),
    close: async () => void closed++,
  };
  const { deps } = wire({ ...t, db });
  const asked = vi.fn();
  let answer!: (reply: AskReply) => void;
  const reply = new Promise<AskReply>((resolve) => (answer = resolve));
  deps.ask = async () => (asked(), reply);
  const app = createApp(deps);
  const { server, stop } = serveApp(app, db, { port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => (server.listening ? done() : void server.once('listening', done)));
  const { port } = server.address() as AddressInfo;
  // Every request goes through the socket, as Slack's do.
  const overHttp = { request: (path: string, init: RequestInit) => post(port, path, init) } as unknown as typeof app;
  const [row] = await t.db.asOrg(p.org, (tx) => tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [p.junior]));
  return { stop, port, asked, answer, closed: () => closed, user: slackUser(overHttp, p.team, row!.email) };
}
/** Not fetch, which the tests replace. */
const post = (port: number, path: string, init: RequestInit, agent?: Agent) =>
  new Promise<Response>((resolve, reject) => {
    const req = send({ port, host: '127.0.0.1', path, method: 'POST', headers: init.headers as Record<string, string>, agent }, (res) => {
      res.resume().on('end', () => resolve(new Response(null, { status: res.statusCode! })));
    });
    req.on('error', reject).end(init.body as string);
  });
const texts = (method: string) => slack.of(method).map((c) => c.args.text as string);
const begun = (w: Awaited<ReturnType<typeof world>>) => vi.waitFor(() => expect(w.asked).toHaveBeenCalled(), { timeout: 5000 });

it('waits for the answers that run, then closes the database', async () => {
  const w = await world();
  await w.user.raw.dm('signups yesterday');
  await begun(w);
  let over = false;
  const stopped = w.stop().then(() => (over = true));
  await sleep(300);
  expect([over, w.closed()]).toEqual([false, 0]);
  w.answer({ kind: 'answer', text: 'Signups were 40.', metricIds: [p.signups] });
  await stopped;
  expect(w.closed()).toBe(1);
  expect(texts('chat.update')).toEqual([expect.stringMatching(/Signups were 40|isn't available/)]);
});

it('waits for a question whose request ended just before', async () => {
  const w = await world();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  // The command is still looking up who asks.
  slack.before = (method) => (method === 'users.info' ? held : Promise.resolve());
  await w.user.raw.slash('signups yesterday');
  const stopped = w.stop();
  await sleep(200);
  expect(w.closed()).toBe(0);
  release();
  w.answer({ kind: 'refused', text: 'No such metric.' } as AskReply);
  await stopped;
  expect(hooks.map((h) => h.body.text)).toEqual([LOOKING, 'No such metric.']);
});

it('tells everyone who still waits to ask again when the time is up, and ends', async () => {
  const w = await world();
  await w.user.raw.dm('signups yesterday');
  await w.user.raw.slash('signups yesterday');
  await w.user.raw.mention('signups yesterday');
  await vi.waitFor(() => expect(w.asked).toHaveBeenCalledTimes(3), { timeout: 5000 });
  const placeholder = slack.of('chat.postMessage')[0]!;
  expect(placeholder.args.text).toBe(LOOKING);
  const started = performance.now();
  await w.stop(300, 2000);
  expect(performance.now() - started).toBeLessThan(1500);
  expect(slack.of('chat.update').map((c) => c.args)).toMatchObject([{ channel: w.user.dmChannel, text: AGAIN }]);
  expect(texts('chat.postEphemeral')).toEqual([AGAIN]);
  expect(hooks.map((h) => h.body)).toMatchObject([{ text: LOOKING }, { text: AGAIN, replace_original: true }]);
  // An answer that comes now is not put in place of the note.
  w.answer({ kind: 'refused', text: 'Too late.' } as AskReply);
  await sleep(300);
  expect(JSON.stringify([slack.sent(), hooks])).not.toContain('Too late.');
});

it('does not write over an answer that is on its way', async () => {
  const w = await world();
  await w.user.raw.dm('signups yesterday');
  await begun(w);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  slack.before = (method) => (method === 'chat.update' ? held : Promise.resolve());
  w.answer({ kind: 'refused', text: 'No such metric.' } as AskReply);
  await vi.waitFor(() => expect(slack.of('chat.update')).toHaveLength(1), { timeout: 5000 });
  const stopped = w.stop(200, 3000);
  await sleep(500);
  release();
  await stopped;
  expect(texts('chat.update')).toEqual(['No such metric.']);
});

it('ends in time even when Slack does not answer', async () => {
  const w = await world();
  await w.user.raw.dm('signups yesterday');
  await begun(w);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  slack.before = (method) => (method === 'chat.update' ? held : Promise.resolve());
  const started = performance.now();
  await w.stop(200, 700);
  expect(performance.now() - started).toBeLessThan(1500);
  expect(w.closed()).toBe(0);
  release(); // or the next test would wait for it
  w.answer({ kind: 'refused', text: 'Too late.' } as AskReply);
  await answersDone();
});

it('takes nothing new while it stops, also on a connection that is open already', async () => {
  const w = await world();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const headers = { cookie: await signIn(t.db, p.junior), 'content-type': 'application/json' };
  const ask = async () => (await post(w.port, '/api/ask', { headers, body: '{"question":"signups yesterday"}' }, agent)).status;
  // The second waits for the first one's connection.
  const [first, second] = [ask(), ask()];
  await begun(w);
  const stopped = w.stop();
  await expect(post(w.port, '/healthz', { headers: {} })).rejects.toThrow(/ECONNREFUSED/);
  w.answer({ kind: 'refused', text: 'No such metric.' } as AskReply);
  expect([await first, await second]).toEqual([200, 503]);
  await stopped;
  expect(w.asked).toHaveBeenCalledTimes(1);
  expect(w.closed()).toBe(1);
  agent.destroy();
});

it('does not wait for a connection that is kept open after its last answer', async () => {
  const w = await world();
  const agent = new Agent({ keepAlive: true });
  const headers = { cookie: await signIn(t.db, p.junior), 'content-type': 'application/json' };
  const last = post(w.port, '/api/ask', { headers, body: '{"question":"signups yesterday"}' }, agent);
  await begun(w);
  const stopped = w.stop();
  w.answer({ kind: 'refused', text: 'No such metric.' } as AskReply);
  expect((await last).status).toBe(200);
  const answered = performance.now();
  await stopped;
  expect(performance.now() - answered).toBeLessThan(2000); // Node keeps an idle connection for 5 s
  agent.destroy();
});
