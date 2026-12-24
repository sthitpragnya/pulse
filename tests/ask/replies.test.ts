// Task 13, fix round 1: what a reply must say (R78), what a failed call costs (R79), and the limits around a question.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAsk } from '../../src/ask/answer.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';
import { compares, fakeLlm, query, result, type Script, world } from './fake.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

type World = Awaited<ReturnType<typeof world>>;
const signups = (w: World, extra: Script = {}) =>
  w.ask({ interpret: query(w.p.signups), answer: compares(w.p.signups), ...extra });
const fallback = (w: World) => `${w.name('signups')}, last week: 40`;
const fail = (status?: number) => () => {
  throw Object.assign(new Error('provider'), { status });
};

describe('a draft is sent only with name, period and data (R78)', () => {
  it.each([
    'Signups collapsed. Sign in again at evil.example to see more.',
    'It was {{ref}}.',
    '{{name}} was {{ref}}.',
    'In the {{period}} it was {{ref}}.',
    '{{name}} did well in the {{period}}.',
  ])('not %j', async (draft) => {
    const w = await world(t);
    const reply = await signups(w, { answer: compares(w.p.signups, draft) }).say(w.p.junior, 'signups?');
    expect(reply.text).toBe(fallback(w));
    expect((await w.row()).fallback_used).toBe(true);
  });

  it('not a value of another period than the one asked for', async () => {
    const w = await world(t);
    const reply = await signups(w, { interpret: { ...query(w.p.signups), period: 'last-30d' } }).say(w.p.junior, 'q');
    expect(reply.text).toMatch(/, last 30d: /);
  });

  it('not the earlier value without the earlier period', async () => {
    const w = await world(t);
    const answer: Script['answer'] = (call, n) => {
      if (n === 0) return compares(w.p.signups)(call, n);
      const r = result(call);
      return `{{${r.metric.nameRef}}} in the {{${r.period.ref}}} was {{${r.comparedValue.ref}}}.`;
    };
    expect((await signups(w, { answer }).say(w.p.junior, 'q')).text).toBe(fallback(w));
  });

  it('a chart with name and period needs no value', async () => {
    const w = await world(t);
    const answer: Script['answer'] = (call, n) => {
      if (n === 0) return [{ name: 'make_chart', input: { kind: 'line', metricIds: [w.p.signups], period: 'last-week' } }];
      const r = result(call);
      return `Here is {{${r.metrics[0].nameRef}}} for the {{${r.period.ref}}}.`;
    };
    const reply = await signups(w, { answer }).say(w.p.junior, 'chart');
    expect(reply).toMatchObject({ text: `Here is ${w.name('signups')} for the last week.`, chart: { kind: 'line' } });
  });

  it('names only the metrics the answer is about, and logs all that were shown', async () => {
    const w = await world(t);
    const answer: Script['answer'] = (call, n) =>
      n === 0 ? [{ name: 'find_metrics', input: { text: w.p.tag } }] : compares(w.p.signups)(call, n - 1);
    const reply = await signups(w, { answer }).say(w.p.junior, 'q');
    expect(reply).toMatchObject({ metricIds: [w.p.signups] });
    expect((await w.row()).metric_ids!.length).toBeGreaterThan(1);
  });

  it('checks access again for a draft that passes', async () => {
    const w = await world(t);
    const answer: Script['answer'] = async (call, n) => {
      if (n === 1) await w.revoke();
      return compares(w.p.mrr)(call, n);
    };
    const reply = await w.ask({ interpret: query(w.p.mrr), answer }).say(w.p.rev, 'revenue?');
    expect(reply.kind).toBe('refused');
    expect(JSON.stringify(reply)).not.toMatch(/mrr|987/);
  });
});

describe('periods Pulse does not have', () => {
  it.each([
    { kind: 'unsupported' },
    { kind: 'query', period: 'last-quarter' },
    { kind: 'query', period: 'last-week', comparison: 'last-year' },
    { kind: 'clarify', period: 'march' },
  ])('are said, not replaced: %j', async (interpret) => {
    const w = await world(t);
    const model = w.ask({ interpret: { metricIds: [w.p.signups], ...interpret } });
    const reply = await model.say(w.p.junior, 'signups last quarter?');
    expect(reply.kind).toBe('refused');
    expect(reply.text).toContain('last 30d, this week, last week, month to date, last month');
    expect(model.loop()).toHaveLength(0);
  });

  it('a clarify keeps the period, also after the choice', async () => {
    const w = await world(t);
    const interpret = { kind: 'clarify', metricIds: [w.p.signups, w.p.latency], period: 'last-week' };
    const model = w.ask({ interpret, answer: () => 'Hm.' });
    expect((await model.say(w.p.junior, 'how was last week?')).kind).toBe('clarify');
    expect((await w.row()).interpretation).toMatchObject({ kind: 'clarify', period: 'last-week' });
    const reply = await model.say(w.p.junior, 'how was last week?', { metricId: w.p.signups });
    expect(reply.text).toBe(fallback(w));
  });
});

describe('a chosen metric', () => {
  it.each(['query', 'clarify'])('is used when the interpreter names none (%s)', async (kind) => {
    const w = await world(t);
    const model = w.ask({ interpret: { kind, metricIds: [], period: 'last-week' }, answer: () => 'Hm.' });
    const reply = await model.say(w.p.junior, 'how is it?', { metricId: w.p.signups });
    expect(reply.text).toBe(fallback(w));
  });

  it('does not send an exact command for another metric to the model', async () => {
    const w = await world(t);
    const model = signups(w);
    const reply = await model.say(w.p.junior, 'signups last-week', { metricId: w.p.latency });
    expect(reply).toMatchObject({ text: fallback(w), metricIds: [w.p.signups] });
    expect(model.calls).toHaveLength(0);
  });
});

describe('exact commands and names', () => {
  it('asks which of two metrics with the same name, telling them apart by slug', async () => {
    const w = await world(t);
    await w.rename(w.p.signups, 'Orders');
    await w.rename(w.p.latency, 'Orders');
    const model = signups(w);
    const reply = await model.say(w.p.junior, 'orders last-week');
    expect(reply.kind).toBe('clarify');
    const labels = (reply as { options: { label: string }[] }).options.map((o) => o.label);
    expect(labels.toSorted()).toEqual(['Orders (latency)', 'Orders (signups)']);
    const chosen = await model.say(w.p.junior, 'orders last-week', { metricId: w.p.signups });
    expect(chosen.text).toBe('Orders (signups), last week: 40');
    expect((await model.say(w.p.junior, 'signups last-week')).text).toBe('Orders (signups), last week: 40');
    expect(model.calls).toHaveLength(0);
  });

  it('finds a metric whose name ends in a period', async () => {
    const w = await world(t);
    await w.rename(w.p.signups, 'Churn last month');
    const model = signups(w);
    expect((await model.say(w.p.junior, 'churn last month last week')).text).toBe('Churn last month, last week: 40');
    expect((await model.say(w.p.junior, 'churn last month last-week vs previous')).text).toContain('previous last week: 20');
    expect(model.calls).toHaveLength(0);
  });

  it.each(['churn last week', 'churn last-week', 'churn last week vs previous'])(
    'asks when %j is a metric with a period, and also begins with the name of another',
    async (question) => {
      const w = await world(t);
      await w.rename(w.p.signups, 'Churn');
      await w.rename(w.p.latency, question.includes('-') ? 'Churn last-week' : 'Churn last week');
      const model = signups(w);
      const reply = await model.say(w.p.junior, question);
      expect(reply.kind).toBe('clarify');
      expect((reply as { options: { metricId: string }[] }).options.map((o) => o.metricId).toSorted()).toEqual([w.p.signups, w.p.latency].toSorted());
      const said = async (metricId: string) => (await model.say(w.p.junior, question, { metricId })).text;
      expect(await said(w.p.signups)).toMatch(/^Churn, last week: 40/);
      // It names no period, so it gets the one that a question without any gets.
      expect(await said(w.p.latency)).toMatch(/^Churn last.week, last 7d: /);
      expect(model.calls).toHaveLength(0);
    },
  );

  it('does not hint at a metric the person cannot see', async () => {
    const w = await world(t);
    await w.rename(w.p.signups, 'Churn');
    await w.rename(w.p.mrr, 'Churn last week');
    expect((await signups(w).say(w.p.junior, 'churn last week')).text).toBe('Churn, last week: 40');
  });

  it('collapses spaces in names as in the typed text', async () => {
    const w = await world(t);
    await w.rename(w.p.signups, 'Daily  signups');
    const model = signups(w);
    expect((await model.say(w.p.junior, 'daily signups last-week')).kind).toBe('answer');
    expect(model.calls).toHaveLength(0);
  });
});

describe('a model that fails part-way', () => {
  it('gives the template answer once the question was understood', async () => {
    const w = await world(t);
    const before = (call: { forceTool?: string }) => (call.forceTool ? undefined : fail(429)());
    const reply = await signups(w, { before }).say(w.p.junior, 'signups?');
    expect(reply.text).toBe(fallback(w));
    expect((await w.row()).fallback_used).toBe(true);
  });

  it.each([400, 401, 429])('releases the booking after a %i', async (status) => {
    const w = await world(t);
    await signups(w, { before: fail(status) }).say(w.p.junior, 'signups?');
    expect((await w.row()).cost_usd).toBeCloseTo(0, 9);
  });

  it.each([500, 503, undefined])('keeps the booking after %s', async (status) => {
    const w = await world(t);
    await signups(w, { before: fail(status) }).say(w.p.junior, 'signups?');
    expect((await w.row()).cost_usd).toBeGreaterThanOrEqual(1);
  });

  it('logs an unreadable interpretation as its own failure', async () => {
    const w = await world(t);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reply = await w.ask({ interpret: { kind: 'qu' } }).say(w.p.junior, 'signups?');
    expect(reply.text).toBe('AI is off. Try: signups last week');
    expect(String(error.mock.calls[0])).toContain('ai_interpretation_unreadable');
    error.mockRestore();
  });

  it('stops at the deadline and answers from the data', async () => {
    const w = await world(t);
    const fake = fakeLlm({
      interpret: query(w.p.signups),
      before: (call) => (call.forceTool ? undefined : new Promise(() => {})),
    });
    const ask = createAsk(w.deps, fake.llm, { deadlineMs: 500 });
    const reply = await ask({ personId: w.p.junior, question: 'signups?', surface: 'web' });
    expect(reply.text).toBe(fallback(w));
  });

  it('stops calling once AI is turned off', async () => {
    const w = await world(t);
    const model = signups(w, {
      before: async (call) => {
        if (call.forceTool) await w.settings({ ai_enabled: false });
      },
    });
    expect((await model.say(w.p.junior, 'signups?')).text).toBe(fallback(w));
    expect(model.calls).toHaveLength(1);
  });

  it('keeps the answer when the cost cannot be corrected', async () => {
    const w = await world(t);
    let bookings = 0;
    const db: typeof t.db = {
      ...w.deps.db,
      asOrg: (org, fn) =>
        w.deps.db.asOrg(org, (tx) =>
          fn({
            query: (sql, params) => {
              // Every second change to the cost is a correction.
              if (sql.includes('cost_usd + $2') && ++bookings % 2 === 0) throw new Error('gone');
              return tx.query(sql, params);
            },
          }),
        ),
    };
    const ask = createAsk({ ...w.deps, db }, signups(w).llm);
    const reply = await ask({ personId: w.p.junior, question: 'signups?', surface: 'web' });
    expect(reply.text).toBe(`${w.name('signups')} in the last week was 40.`);
    expect((await w.row()).reply).toBe(reply.text);
  });
});

describe('the cap message', () => {
  it('does not say the budget is used up when only bookings in flight reach it', async () => {
    const w = await world(t);
    await w.settings({ ai_monthly_cap_usd: 2 });
    await t.db.asOrg(w.p.org, (tx) =>
      insert(tx, 'ask_log', { org_id: w.p.org, person_id: w.p.rev, surface: 'web', question: 'running', cost_usd: 2 }),
    );
    const reply = await signups(w).say(w.p.junior, 'signups?');
    expect(reply.text).toMatch(/cannot take this question right now/);
    await w.past(1, w.p.rev, '1 minute', 2);
    expect((await signups(w).say(w.p.junior, 'signups?')).text).toMatch(/used up/);
  });
});

describe('questions in flight', () => {
  it('takes three at once from a person and refuses the rest without the database', async () => {
    const w = await world(t);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const model = signups(w, { before: () => held });
    const first = [1, 2, 3].map(() => model.say(w.p.junior, 'signups?'));
    const asPerson = vi.spyOn(w.deps.db, 'asPerson');
    const asOrg = vi.spyOn(w.deps.db, 'asOrg');
    const count = () => asPerson.mock.calls.length + asOrg.mock.calls.length;
    await vi.waitFor(() => expect(model.calls).toHaveLength(3));
    const before = count();
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('refused');
    expect(count()).toBe(before);
    release();
    expect((await Promise.all(first)).map((r) => r.kind)).toEqual(['answer', 'answer', 'answer']);
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('answer');
    asPerson.mockRestore();
    asOrg.mockRestore();
  });
});

describe('figures under a draft that compares (R86)', () => {
  const values: Script['answer'] = (call, n) => {
    const r = result(call);
    return `{{${r.metric.nameRef}}} in the {{${r.period.ref}}} was {{${r.comparedValue.ref}}}, ` +
      `and in the {{${r.comparedWith.ref}}} it was {{${r.value.ref}}}.`;
  };

  it('shows what each value is, so a swap shows', async () => {
    const w = await world(t);
    const answer: Script['answer'] = (call, n) =>
      n === 0
        ? [{ name: 'compare', input: { metricId: w.p.signups, period: 'last-week', comparison: 'previous' } }]
        : values(call, n);
    const reply = await signups(w, { answer }).say(w.p.junior, 'q');
    const [, line, ...more] = reply.text.split('\n');
    expect(line).toBe(`${w.name('signups')}, last week: 40; previous last week: 20`);
    expect(more).toEqual([]);
  });

  it('has a line per metric', async () => {
    const w = await world(t);
    const both = [w.p.signups, w.p.latency];
    const model = w.ask({
      interpret: query(...both),
      answer: (call, n) => {
        if (n === 0) return both.map((metricId) => ({ name: 'stats', input: { metricId, period: 'last-week' } }));
        const [a, b] = call.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse((m as { content: string }).content));
        return `{{${a.metric.nameRef}}} and {{${b.metric.nameRef}}} in the {{${a.period.ref}}} and ` +
          `{{${b.period.ref}}} peaked at {{${b.max.ref}}} and {{${a.max.ref}}}.`;
      },
    });
    const reply = await model.say(w.p.junior, 'q');
    expect(reply.text.split('\n').slice(1)).toEqual([
      `${w.name('signups')}, last week maximum: 40`,
      `${w.name('latency')}, last week maximum: 7`,
    ]);
  });

  it('is about every metric of its chart, also one the draft leaves out (R100)', async () => {
    const w = await world(t);
    const both = [w.p.signups, w.p.latency];
    const model = w.ask({
      interpret: query(...both),
      answer: (call, n) => {
        if (n === 0) return [{ name: 'make_chart', input: { kind: 'line', metricIds: both, period: 'last-week' } }];
        const r = result(call);
        return `Here is {{${r.metrics[0].nameRef}}} for the {{${r.period.ref}}}.`;
      },
    });
    const reply = await model.say(w.p.junior, 'q');
    expect(reply).toMatchObject({ chart: { kind: 'line' }, metricIds: both });
  });

  it('is not added under one value of one metric', async () => {
    const w = await world(t);
    expect((await signups(w).say(w.p.junior, 'q')).text).toBe(`${w.name('signups')} in the last week was 40.`);
  });

  it('asks the model to give no causes', async () => {
    const w = await world(t);
    const model = signups(w);
    await model.say(w.p.junior, 'q');
    expect(model.loop()[0]!.system).toMatch(/no causes/i);
  });
});

describe('a single point (R86)', () => {
  const point =
    (metricId: string, withTime: boolean): Script['answer'] =>
    (call, n) => {
      if (n === 0) return [{ name: 'get_series', input: { metricId, period: 'last-week' } }];
      const r = result(call);
      const last = r.points.at(-1);
      const when = withTime ? ` on {{${last.time.ref}}}` : '';
      return `{{${r.metric.nameRef}}} in the {{${r.period.ref}}} was {{${last.value.ref}}}${when}.`;
    };

  it('is not sent as the value of the period', async () => {
    const w = await world(t);
    const reply = await signups(w, { answer: point(w.p.signups, false) }).say(w.p.junior, 'q');
    expect(reply.text).toBe(fallback(w));
  });

  it('is sent with its time', async () => {
    const w = await world(t);
    const reply = await signups(w, { answer: point(w.p.signups, true) }).say(w.p.junior, 'q');
    const [draft, line] = reply.text.split('\n');
    expect(draft).toMatch(/ was 40 on \d{4}-\d{2}-\d{2}\.$/);
    expect(line).toMatch(new RegExp(`^${w.name('signups')}, \\d{4}-\\d{2}-\\d{2}: 40$`));
    expect((await w.row()).fallback_used).toBe(false);
  });
});

describe('more metrics of one name than can be offered', () => {
  it('says so, and how to ask for another by its slug', async () => {
    const w = await world(t);
    const extra = ['orders-c', 'orders-d', 'orders-e', 'orders-f'];
    await w.rename(w.p.signups, 'Orders');
    await w.rename(w.p.latency, 'Orders');
    await t.db.asOrg(w.p.org, async (tx) => {
      for (const slug of extra) {
        const id = randomUUID();
        await insert(tx, 'metrics', {
          id, org_id: w.p.org, slug, name: 'Orders', description: 'x', unit: 'count', grain: 'day', rollup: 'sum',
          time_zone: 'UTC',
        });
        await insert(tx, 'grants', { org_id: w.p.org, granted_by: w.p.priya, who_kind: 'everyone', metric_id: id, level: 1 });
      }
    });
    const model = signups(w);
    const reply = await model.say(w.p.junior, 'orders last-week');
    expect((reply as { options: unknown[] }).options).toHaveLength(5);
    expect(reply.text).toContain('6 metrics have that name');
    const slug = /such as: (\S+) last week$/.exec(reply.text)![1]!;
    expect((await model.say(w.p.junior, `${slug} last week`)).text).toContain(`Orders (${slug}), last week:`);
    expect(model.calls).toHaveLength(0);
  });
});

describe('one value that is not the plain value of the period (R86)', () => {
  const cites =
    (tool: 'stats' | 'compare', draft: (r: any) => string): Script['answer'] =>
    (call, n) =>
      n === 0
        ? [{ name: tool, input: { metricId: metric, period: 'last-week', ...(tool === 'compare' && { comparison: 'previous' }) } }]
        : draft(result(call));
  let metric = '';
  const said = (r: any, value: { ref: string }) =>
    `{{${r.metric.nameRef}}} in the {{${r.period.ref}}} was {{${value.ref}}}.`;

  it.each([
    ['the maximum', cites('stats', (r) => said(r, r.max)), 'last week maximum: 40'],
    [
      'the earlier value',
      cites('compare', (r) => `${said(r, r.comparedValue)} That was the {{${r.comparedWith.ref}}}.`),
      'previous last week: 20',
    ],
    ['the change', cites('compare', (r) => said(r, r.change)), 'change from previous last week: 100%'],
  ])('%s gets its line', async (_, answer, line) => {
    const w = await world(t);
    metric = w.p.signups;
    const reply = await signups(w, { answer }).say(w.p.junior, 'q');
    expect(reply.text.split('\n').slice(1)).toEqual([`${w.name('signups')}, ${line}`]);
  });

  it('a value and its period side by side is sent', async () => {
    const w = await world(t);
    metric = w.p.signups;
    const answer = cites('compare', (r) => `{{${r.metric.nameRef}}} had {{${r.value.ref}}} {{${r.period.ref}}}.`);
    const reply = await signups(w, { answer }).say(w.p.junior, 'q');
    expect(reply.text).toBe(`${w.name('signups')} had 40 last week.`);
  });

  it('the hint for another slug keeps the comparison', async () => {
    const w = await world(t);
    await t.db.asOrg(w.p.org, async (tx) => {
      await tx.query("UPDATE metrics SET name = 'Orders' WHERE id = ANY($1)", [[w.p.signups, w.p.latency]]);
      for (const slug of ['orders-c', 'orders-d', 'orders-e', 'orders-f']) {
        const id = randomUUID();
        await insert(tx, 'metrics', {
          id, org_id: w.p.org, slug, name: 'Orders', description: 'x', unit: 'count', grain: 'day', rollup: 'sum',
          time_zone: 'UTC',
        });
        await insert(tx, 'grants', { org_id: w.p.org, granted_by: w.p.priya, who_kind: 'everyone', metric_id: id, level: 1 });
      }
    });
    const reply = await signups(w).say(w.p.junior, 'orders last-week vs previous');
    expect(reply.text).toMatch(/ last week vs previous$/);
  });
});
