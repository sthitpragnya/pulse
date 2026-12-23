// The same words give the same value on every path (R22), and an unfinished one is marked on every path (R88).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAsk } from '../../src/ask/answer.ts';
import { rollUp } from '../../src/pipeline/retention.ts';
import { render } from '../../src/pipeline/render.ts';
import { testApp } from '../helpers/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';
import { env, fakeLlm, result, type Script } from './fake.ts';
import { type MetricOpts, world } from '../pipeline/world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

const HOUR = 3_600_000;

/** Hourly points of 0, 1, 2… over the last days, owned by a person in Kolkata. */
async function setup(o: MetricOpts, name: string) {
  const w = await world(t);
  const m = await w.metric(o);
  await w.run('UPDATE metrics SET name = $2 WHERE id = $1', [m.id, name]);
  await w.run("UPDATE persons SET time_zone = 'Asia/Kolkata' WHERE id = $1", [w.owner]);
  const now = new Date();
  const times = Array.from({ length: 96 }, (_, i) => new Date(now.getTime() - i * HOUR));
  await t.db.asOrg(w.org, async (tx) => {
    for (const [i, ts] of times.entries()) await insert(tx, 'datapoints', { org_id: w.org, metric_id: m.id, ts, value: i });
    await rollUp(tx, m.id, times, now);
  });
  const deps = testApp({ db: t.db, env, as: { accountId: randomUUID(), personId: w.owner, orgId: w.org } });
  const ask = (question: string, script?: Script) =>
    createAsk(deps.deps, script ? fakeLlm(script).llm : null)({ personId: w.owner, question, surface: 'web' });
  const get = async (path: string) => (await deps.app.request(path)).json() as Promise<any>;
  const digest = async () => (await t.db.asPerson(w.owner, (tx) => render(tx, 'digest', { at: now })))!.lines.join('\n');
  return { m, ask, get, digest };
}

it('gives one "yesterday" on Home, in the digest, in Ask and on the page, to a person in another zone', async () => {
  const s = await setup({ zone: 'America/New_York' }, 'Live');
  const page = await s.get(`/api/metrics/${s.m.id}/series?period=yesterday`);
  const [{ value }] = page.points;
  expect(page.points).toHaveLength(1);
  // Home shows an instant metric's last 24 hours, and its yesterday as the last of the daily totals.
  expect((await s.get('/api/home')).metrics[0].spark.at(-1)).toBe(value);
  const text = value.toLocaleString('en-US');
  expect(await s.digest()).toMatch(new RegExp(`^Live: ${text} `));
  expect((await s.ask('Live yesterday')).text).toBe(`Live, yesterday (America/New_York): ${text}`);
  expect((await s.ask('Live last-7d')).text).not.toContain('America');
});

describe('an unfinished figure in Ask (R88)', () => {
  const EARLY = 'yesterday (UTC), early figure';
  const script = (id: string, tool: { name: string; input: object }, write: (r: any) => string): Script => ({
    interpret: { kind: 'query', metricIds: [id], period: 'yesterday' },
    answer: (call, n) =>
      n === 0
        ? [{ name: tool.name, input: { period: 'yesterday', ...tool.input } }]
        : write(result(call)).replace(/<(v\d+)>/g, '{{$1}}'),
  });
  const early = () => setup({ grain: 'day', settle: 48 * 60 }, 'Early');

  it('is marked by the template, and a settled one is not', async () => {
    const s = await early();
    expect((await s.digest())).toContain('early figure');
    expect((await s.ask('Early yesterday')).text).toContain(`Early, ${EARLY}: `);
    expect((await s.ask('Early yesterday vs previous')).text).toContain(`Early, ${EARLY}: `);
    const done = await setup({ grain: 'day' }, 'Done');
    expect((await done.ask('Done last-week')).text).not.toContain('early figure');
  });

  it('is marked in a draft by its period, and in the added line', async () => {
    const s = await early();
    const id = s.m.id;
    const plain = script(id, { name: 'compare', input: { metricId: id, comparison: 'previous' } }, (r) =>
      `<${r.metric.nameRef}> was <${r.value.ref}> for <${r.period.ref}>.`);
    expect((await s.ask('q', plain)).text).toMatch(/^Early was [\d,]+ for yesterday \(UTC\), early figure\.$/);
    const highest = script(id, { name: 'stats', input: { metricId: id } }, (r) =>
      `<${r.metric.nameRef}> peaked at <${r.max.ref}> for <${r.period.ref}>.`);
    expect((await s.ask('q', highest)).text).toMatch(/\nEarly, yesterday \(UTC\) maximum, early figure: \d+$/);
    const points = script(id, { name: 'get_series', input: { metricId: id } }, (r) =>
      `<${r.metric.nameRef}> had <${r.points[0].value.ref}> on <${r.points[0].time.ref}>, <${r.period.ref}>.`);
    expect((await s.ask('q', points)).text).toMatch(/\nEarly, \d{4}-\d\d-\d\d, early figure: [\d,]+$/);
  });

  it.each(['line', 'bar', 'histogram'])('is marked with a %s chart, in the text and in the title', async (kind) => {
    const s = await early();
    const reply = await s.ask('q', script(s.m.id, { name: 'make_chart', input: { kind, metricIds: [s.m.id] } }, (r) =>
      `Here is <${r.metrics[0].nameRef}> for <${r.period.ref}>.`));
    expect(reply).toMatchObject({ text: `Here is Early for ${EARLY}.`, chart: { title: 'Early, yesterday, early figure (UTC)' } });
  });
});
