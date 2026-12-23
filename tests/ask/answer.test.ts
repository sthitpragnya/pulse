import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from '../helpers/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';
import { compares, query, world } from './fake.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

describe('an answer', () => {
  it('fills the references in and writes one log row', async () => {
    const w = await world(t);
    const model = w.ask({ interpret: query(w.p.signups), answer: compares(w.p.signups) });
    const reply = await model.say(w.p.junior, 'how did signups do?');
    const text = `${w.name('signups')} in the last week was 40.`;
    expect(reply).toEqual({ kind: 'answer', text, metricIds: [w.p.signups] });
    const row = await w.row();
    expect(row).toMatchObject({
      person_id: w.p.junior,
      surface: 'web',
      question: 'how did signups do?',
      reply: text,
      metric_ids: [w.p.signups],
      fallback_used: false,
    });
    expect(JSON.stringify(row.interpretation)).toContain(w.p.signups);
    expect(JSON.stringify(row.tool_calls)).toContain('compare');
    expect(row.cost_usd).toBeCloseTo(model.calls.length * 0.001, 9);
    expect(model.forced()).toHaveLength(1);
  });

  it('carries the chart the model drew', async () => {
    const w = await world(t);
    const model = w.ask({
      interpret: { ...query(w.p.signups), chart: 'line' },
      answer: (_, n) =>
        n === 0
          ? [{ name: 'make_chart', input: { kind: 'line', metricIds: [w.p.signups], period: 'last-week' } }]
          : 'Here is the chart.',
    });
    const reply = await model.say(w.p.junior, 'chart signups');
    expect(reply).toMatchObject({ kind: 'answer', chart: { kind: 'line' }, metricIds: [w.p.signups] });
  });

  it('is plain text, left for the caller to escape', async () => {
    const w = await world(t);
    await w.rename(w.p.signups, '<!channel> R&D *signups*');
    const model = w.ask({ interpret: query(w.p.signups), answer: () => 'There were 41.' });
    const reply = await model.say(w.p.junior, 'signups?');
    expect(reply.text).toContain('<!channel> R&D *signups*');
    expect(reply.text).not.toMatch(/&amp;|&lt;/);
  });

  it('asks back between two metrics', async () => {
    const w = await world(t);
    const model = w.ask({ interpret: { kind: 'clarify', metricIds: [w.p.signups, w.p.latency, w.p.mrr] } });
    const reply = await model.say(w.p.junior, 'how is it going?');
    expect(reply).toMatchObject({
      kind: 'clarify',
      options: [
        { metricId: w.p.signups, label: w.name('signups') },
        { metricId: w.p.latency, label: w.name('latency') },
      ],
    });
    expect((reply as { options: unknown[] }).options).toHaveLength(2);
    expect(model.loop()).toHaveLength(0);
    expect((await w.row()).metric_ids?.toSorted()).toEqual([w.p.signups, w.p.latency].toSorted());
  });

  it('politely refuses an unrelated question', async () => {
    const w = await world(t);
    const model = w.ask({ interpret: { kind: 'unrelated' } });
    const reply = await model.say(w.p.junior, 'write me a poem');
    expect(reply.kind).toBe('refused');
    expect(reply.text).toMatch(/metric/i);
    expect(model.loop()).toHaveLength(0);
    expect(await w.row()).toMatchObject({ metric_ids: [], reply: reply.text, fallback_used: false });
  });
});

describe('the template answer', () => {
  it.each([
    ['an invented number', 'Signups were 12,000.'],
    ['an unknown reference', 'Signups were {{v999}}.'],
  ])('replaces %s', async (_, draft) => {
    const w = await world(t);
    const model = w.ask({ interpret: query(w.p.signups), answer: compares(w.p.signups, draft) });
    const reply = await model.say(w.p.junior, 'signups?');
    expect(reply).toMatchObject({ kind: 'answer', metricIds: [w.p.signups] });
    expect(reply.text).toContain(w.name('signups'));
    expect(reply.text).toContain('40');
    expect(reply.text).not.toMatch(/12,000|\{\{/);
    expect(await w.row()).toMatchObject({ fallback_used: true, reply: reply.text, metric_ids: [w.p.signups] });
  });

  it('is used when the model is still calling tools after five steps', async () => {
    const w = await world(t);
    const model = w.ask({
      interpret: query(w.p.signups),
      answer: () => [{ name: 'stats', input: { metricId: w.p.signups, period: 'last-week' } }],
    });
    const reply = await model.say(w.p.junior, 'signups?');
    expect(reply.text).toContain('40');
    expect(model.loop().length).toBeLessThanOrEqual(6);
    expect((await w.row()).fallback_used).toBe(true);
  });

  it('comes from the data even when the model called no tool', async () => {
    const w = await world(t);
    const reply = await w.ask({ interpret: query(w.p.signups), answer: () => 'About 3 million.' }).say(w.p.junior, 'signups?');
    expect(reply.text).toContain('40');
    expect(reply.text).not.toContain('million');
  });

  it('says there is no data instead of zero', async () => {
    const w = await world(t);
    await t.db.asOrg(w.p.org, (tx) => tx.query('DELETE FROM datapoints WHERE metric_id = $1', [w.p.signups]));
    await w.rename(w.p.signups, 'Signups');
    const reply = await w.ask({ interpret: query(w.p.signups), answer: () => 'It was 9.' }).say(w.p.junior, 'signups?');
    expect(reply.text).toMatch(/no data/i);
    expect(reply.text).not.toMatch(/(?<![\d.])0(?![\d.])|null|NaN|undefined/);
  });

  it('gives no percentage for a change from zero', async () => {
    const w = await world(t);
    await t.db.asOrg(w.p.org, (tx) =>
      tx.query('UPDATE datapoints SET value = 0 WHERE metric_id = $1 AND value = 20', [w.p.signups]),
    );
    const reply = await w
      .ask({ interpret: { ...query(w.p.signups), comparison: 'previous' }, answer: () => 'Up 9.' })
      .say(w.p.junior, 'signups against the week before?');
    expect(reply.text).toContain('40');
    expect(reply.text).not.toMatch(/%|Infinity|NaN|null|undefined/);
  });

  it('writes a name that holds digits as it is', async () => {
    const w = await world(t);
    await w.rename(w.p.latency, 'p95 latency');
    const reply = await w.ask({ interpret: query(w.p.latency), answer: () => 'p95 latency was 7.' }).say(w.p.eng, 'p95?');
    expect(reply.text).toContain('p95 latency');
    expect(reply.text).toContain('7');
    expect((await w.row()).fallback_used).toBe(true);
  });
});

describe('the log', () => {
  it('has no metric ids or reply until the reply is complete (R9)', async () => {
    const w = await world(t);
    const during: unknown[] = [];
    const model = w.ask({
      interpret: query(w.p.signups),
      answer: compares(w.p.signups),
      before: async () => {
        const { metric_ids, reply } = await w.row();
        during.push({ metric_ids, reply });
      },
    });
    await model.say(w.p.junior, 'signups?');
    expect(during.length).toBeGreaterThanOrEqual(2);
    for (const seen of during) expect(seen).toEqual({ metric_ids: null, reply: null });
    expect((await w.row()).metric_ids).toEqual([w.p.signups]);
  });

  it.each([['{{ref}} and more.'], ['It was 12.']])('lists every metric used, also for the draft %j', async (draft) => {
    const w = await world(t);
    const model = w.ask({
      interpret: query(w.p.signups),
      answer: (call, n) => {
        if (n === 0) {
          return [w.p.latency, w.p.mrr, randomUUID()].map((metricId) => ({
            name: 'stats',
            input: { metricId, period: 'last-week' },
          }));
        }
        return compares(w.p.signups, draft)(call, n - 1);
      },
    });
    await model.say(w.p.junior, 'signups and latency?');
    const ids = (await w.row()).metric_ids!;
    expect(ids).toContain(w.p.latency);
    expect(ids).toContain(w.p.signups);
    expect(ids).not.toContain(w.p.mrr);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('POST /api/ask', () => {
  const post = (app: ReturnType<typeof testApp>['app'], body: unknown) =>
    app.request('/api/ask', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const signedIn = (w: Awaited<ReturnType<typeof world>>, personId: string) => ({
    accountId: randomUUID(),
    personId,
    orgId: w.p.org,
  });

  it('asks as the signed-in person, on the web, with the chosen metric', async () => {
    const w = await world(t);
    const seen: unknown[] = [];
    const { app } = testApp({
      as: signedIn(w, w.p.junior),
      ask: async (input) => (seen.push(input), { kind: 'refused', text: 'no' }),
    });
    const res = await post(app, { question: 'signups?', metricId: w.p.signups });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'refused', text: 'no' });
    expect(seen).toEqual([{ personId: w.p.junior, question: 'signups?', surface: 'web', metricId: w.p.signups }]);
  });

  it('answers about the chosen metric only', async () => {
    const w = await world(t);
    const model = w.ask({ interpret: query(w.p.latency, w.p.signups), answer: compares(w.p.signups) });
    const { app } = testApp({ as: signedIn(w, w.p.junior), ask: model.run });
    const res = await post(app, { question: 'how is it doing?', metricId: w.p.signups });
    const text = `${w.name('signups')} in the last week was 40.`;
    expect(await res.json()).toEqual({ kind: 'answer', text, metricIds: [w.p.signups] });
  });

  it('refuses a bad body and a caller who is not signed in', async () => {
    const w = await world(t);
    const { app } = testApp({ as: signedIn(w, w.p.junior) });
    for (const body of [
      {},
      { question: '   ' },
      { question: 'x'.repeat(501) },
      { question: 'a\u0000b' },
      { question: 'q', metricId: 'mrr' },
      { question: 'q', personId: w.p.rev },
      { question: 'q', surface: 'slash' },
    ]) {
      expect((await post(app, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect((await post(testApp().app, { question: 'q' })).status).toBe(401);
  });
});

describe('GET /api/admin/ask-log', () => {
  async function setup() {
    const w = await world(t);
    const add = (minutesAgo: number, question: string, metricIds: string[] | null, reply: string | null) =>
      t.db.asOrg(w.p.org, (tx) =>
        insert(tx, 'ask_log', {
          org_id: w.p.org,
          person_id: w.p.rev,
          surface: 'slack_dm',
          question,
          metric_ids: metricIds,
          reply,
          cost_usd: 0.5,
          at: new Date(Date.now() - minutesAgo * 60_000),
        }),
      );
    await add(1, 'unfinished', null, null);
    await add(2, 'both', [w.p.signups, w.p.mrr], 'secret 987,654');
    await add(3, 'open', [w.p.signups], 'Signups were 40.');
    await add(4, 'nothing', [], 'Ask me about a metric.');
    const get = async (personId: string, orgId: string, search = '') => {
      const { app } = testApp({ db: t.db, as: { accountId: randomUUID(), personId, orgId } });
      const res = await app.request(`/api/admin/ask-log${search}`);
      return { status: res.status, body: (await res.json()) as { entries: Record<string, any>[] } };
    };
    return { w, get };
  }

  it('hides a reply unless the admin sees every metric in it', async () => {
    const { w, get } = await setup();
    const { status, body } = await get(w.p.priya, w.p.org);
    expect(status).toBe(200);
    expect(body.entries.map((e) => [e.question, e.reply, e.replyHidden])).toEqual([
      ['unfinished', null, true],
      ['both', null, true],
      ['open', 'Signups were 40.', false],
      ['nothing', 'Ask me about a metric.', false],
    ]);
    expect(body.entries[1]).toMatchObject({ personId: w.p.rev, surface: 'slack_dm', costUsd: 0.5 });
    expect(JSON.stringify(body)).not.toContain('987,654');
  });

  it('pages back in time', async () => {
    const { w, get } = await setup();
    const first = (await get(w.p.priya, w.p.org, '?limit=2')).body.entries;
    expect(first.map((e) => e.question)).toEqual(['unfinished', 'both']);
    const next = (await get(w.p.priya, w.p.org, `?limit=2&before=${first[1]!.at}`)).body.entries;
    expect(next.map((e) => e.question)).toEqual(['open', 'nothing']);
    for (const search of ['?limit=0', '?limit=201', '?before=yesterday']) {
      expect((await get(w.p.priya, w.p.org, search)).status, search).toBe(400);
    }
  });

  it('is for admins of that organization only', async () => {
    const { w, get } = await setup();
    expect((await get(w.p.rev, w.p.org)).status).toBe(403);
    const other = await get(w.p.outsider, w.p.otherOrg);
    expect(other.body.entries).toEqual([]);
    await t.db.asOrg(w.p.otherOrg, (tx) =>
      insert(tx, 'ask_log', { org_id: w.p.otherOrg, person_id: w.p.outsider, surface: 'web', question: 'theirs' }),
    );
    expect((await get(w.p.priya, w.p.org)).body.entries.map((e) => e.question)).not.toContain('theirs');
    expect((await get(w.p.outsider, w.p.otherOrg)).body.entries.map((e) => e.question)).toEqual(['theirs']);
    expect((await testApp().app.request('/api/admin/ask-log')).status).toBe(401);
  });
});
