import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAsk } from '../../src/ask/answer.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { compares, fakeLlm, query, world } from './fake.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

const ordinary = (w: Awaited<ReturnType<typeof world>>, cost?: number) =>
  w.ask({ interpret: query(w.p.signups), answer: compares(w.p.signups), cost });

describe('questions per hour', () => {
  it('refuses the 31st before any model call', async () => {
    const w = await world(t);
    await w.past(29, w.p.junior);
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('answer');
    const calls = model.calls.length;
    const reply = await model.say(w.p.junior, 'signups?');
    expect(reply.kind).toBe('refused');
    expect(model.calls).toHaveLength(calls);
    // Another person is not held back.
    expect((await model.say(w.p.rev, 'signups?')).kind).toBe('answer');
  });

  it('forgets questions older than an hour', async () => {
    const w = await world(t);
    await w.past(30, w.p.junior, '61 minutes');
    expect((await ordinary(w).say(w.p.junior, 'signups?')).kind).toBe('answer');
  });

  it('lets exactly 30 of 31 simultaneous questions through', async () => {
    const w = await world(t);
    // One instance each, as separate processes would be: an instance alone takes three at once.
    const models = Array.from({ length: 31 }, () => ordinary(w));
    const replies = await Promise.all(models.map((model) => model.say(w.p.junior, 'signups?')));
    expect(replies.filter((r) => r.kind === 'answer')).toHaveLength(30);
    expect(replies.filter((r) => r.kind === 'refused')).toHaveLength(1);
    expect(models.flatMap((model) => model.forced())).toHaveLength(30);
  });

  it('counts a question whose process died before it finished', async () => {
    const w = await world(t);
    await w.past(29, w.p.junior);
    let reached!: () => void;
    const called = new Promise<void>((resolve) => (reached = resolve));
    const dying = w.ask({ before: () => (reached(), new Promise(() => {})) });
    void dying.say(w.p.junior, 'never finishes');
    await called;
    const left = (await w.rows()).find((r) => r.question === 'never finishes');
    expect(left).toMatchObject({ metric_ids: null, reply: null });
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('refused');
    expect(model.calls).toHaveLength(0);
  });
});

describe('question length', () => {
  it('refuses 501 characters before any model call, and takes 500', async () => {
    const w = await world(t);
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'x'.repeat(501))).kind).toBe('refused');
    expect(model.calls).toHaveLength(0);
    expect((await model.say(w.p.junior, 'x'.repeat(500))).kind).toBe('answer');
  });
});

describe('the monthly cap', () => {
  it('refuses before any model call once reached, for that organization only', async () => {
    const w = await world(t);
    const other = await world(t);
    await w.past(1, w.p.rev, '1 minute', 20);
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('refused');
    expect(model.calls).toHaveLength(0);
    expect((await ordinary(other).say(other.p.junior, 'signups?')).kind).toBe('answer');
  });

  it('follows the organization’s setting', async () => {
    const w = await world(t);
    await w.settings({ ai_monthly_cap_usd: 0 });
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('refused');
    expect(model.calls).toHaveLength(0);
  });

  it('does not count earlier months', async () => {
    const w = await world(t);
    await w.past(1, w.p.rev, '40 days', 100);
    expect((await ordinary(w).say(w.p.junior, 'signups?')).kind).toBe('answer');
  });

  it('holds when many questions arrive at once', async () => {
    const w = await world(t);
    await w.settings({ ai_monthly_cap_usd: 10 });
    // One instance per question, or the three-at-once limit would turn most away before they book.
    const models = Array.from({ length: 40 }, () => ordinary(w, 1)); // 1 is the most a call can cost
    const people = [w.p.junior, w.p.rev, w.p.eng, w.p.pm];
    const replies = await Promise.all(models.map((model, i) => model.say(people[i % 4]!, 'signups?')));
    const calls = models.flatMap((model) => model.calls);
    expect(replies.some((r) => r.kind === 'answer')).toBe(true);
    // At most what one question can add on top of the cap; unchecked, forty would spend 80 or more.
    expect(calls.length).toBeLessThanOrEqual(17);
    const spent = (await w.rows()).reduce((sum, r) => sum + r.cost_usd, 0);
    expect(spent).toBeCloseTo(calls.length, 6); // no reservation is left behind
  });

  it('books one at a time, so two questions cannot both see room for one', async () => {
    const w = await world(t);
    await w.settings({ ai_monthly_cap_usd: 0.5 });
    // Hold each booking open after it has read the month's total: without the lock the others read the same one.
    const db: typeof t.db = {
      ...w.deps.db,
      asOrg: (org, fn) =>
        w.deps.db.asOrg(org, (tx) =>
          fn({
            query: async <T>(sql: string, params?: unknown[]) => {
              const rows = await tx.query<T>(sql, params);
              if (sql.includes('AS settled')) await new Promise((resolve) => setTimeout(resolve, 200));
              return rows;
            },
          }),
        ),
    };
    const fake = fakeLlm({ interpret: query(w.p.signups), answer: compares(w.p.signups), cost: 1 });
    const people = [w.p.junior, w.p.rev, w.p.eng, w.p.pm];
    await Promise.all(
      people.map((personId) =>
        createAsk({ ...w.deps, db }, fake.llm)({ personId, question: 'signups?', surface: 'web' }),
      ),
    );
    expect(fake.calls).toHaveLength(1);
  });
});

describe('a call that fails or times out (R65)', () => {
  it.each([
    ['interpreting', true],
    ['answering', false],
  ])('while %s is booked at its highest possible cost and not retried', async (_, forced) => {
    const w = await world(t);
    const model = w.ask({
      interpret: query(w.p.signups),
      before: (call) => {
        if (!!call.forceTool === forced) throw new Error('timed out');
      },
    });
    await model.say(w.p.junior, 'signups?');
    expect(model.calls).toHaveLength(forced ? 1 : 2);
    const { cost_usd } = await w.row();
    const known = forced ? 0 : 0.001;
    expect(cost_usd).toBeGreaterThanOrEqual(known + 1); // 2000 output tokens at 500 USD per million
    expect(cost_usd).toBeLessThan(known + 1.5); // the input of so small a request costs little
  });

  it('counts towards the cap', async () => {
    const w = await world(t);
    await w.settings({ ai_monthly_cap_usd: 1 });
    await w
      .ask({
        before: () => {
          throw new Error('timed out');
        },
      })
      .say(w.p.junior, 'signups?');
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('refused');
    expect(model.calls).toHaveLength(0);
  });
});

describe('an exact command (R71)', () => {
  it('never calls the model, and still answers at the monthly cap', async () => {
    const w = await world(t);
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups last-week')).kind).toBe('answer');
    await w.past(1, w.p.rev, '1 minute', 20);
    expect((await model.say(w.p.junior, 'signups last-week')).kind).toBe('answer');
    expect(model.calls).toHaveLength(0);
  });

  it('counts towards the hourly limit', async () => {
    const w = await world(t);
    await w.past(29, w.p.junior);
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups last-week')).kind).toBe('answer');
    expect((await model.say(w.p.junior, 'signups last-week')).kind).toBe('refused');
  });

  it('is not a sentence that merely ends in a period', async () => {
    const w = await world(t);
    const model = ordinary(w);
    await model.say(w.p.junior, 'how did signups do today');
    expect(model.forced()).toHaveLength(1);
  });
});

describe('a process that dies mid-call (R71)', () => {
  it('leaves the highest possible cost booked, and it counts towards the cap', async () => {
    const w = await world(t);
    await w.settings({ ai_monthly_cap_usd: 1 });
    let reached!: () => void;
    const called = new Promise<void>((resolve) => (reached = resolve));
    void w.ask({ before: () => (reached(), new Promise(() => {})) }).say(w.p.junior, 'never finishes');
    await called;
    const { cost_usd } = await w.row();
    expect(cost_usd).toBeGreaterThanOrEqual(1);
    expect(cost_usd).toBeLessThan(1.5);
    const model = ordinary(w);
    expect((await model.say(w.p.junior, 'signups?')).kind).toBe('refused');
    expect(model.calls).toHaveLength(0);
  });
});

const AI_OFF = 'AI is off. Try: signups last week';
const down = () => {
  throw new Error('the AI provider call failed with status 500');
};

describe.each([
  ['turned off', true],
  ['down', false],
])('with AI %s', (_, off) => {
  async function setup() {
    const w = await world(t);
    if (off) await w.settings({ ai_enabled: false });
    return { w, model: w.ask(off ? {} : { before: down }) };
  }

  it('still answers an exact command', async () => {
    const { w, model } = await setup();
    const reply = await model.say(w.p.junior, 'signups last-week');
    expect(reply).toMatchObject({ kind: 'answer', metricIds: [w.p.signups] });
    expect(reply.text).toContain(w.name('signups'));
    expect(reply.text).toContain('40');
    expect(await w.row()).toMatchObject({ reply: reply.text, metric_ids: [w.p.signups] });
    if (off) expect(model.calls).toHaveLength(0);
  });

  it('compares when the command asks for it', async () => {
    const { w, model } = await setup();
    const reply = await model.say(w.p.junior, 'signups last week vs previous');
    for (const shown of ['40', '20', '100%']) expect(reply.text).toContain(shown);
  });

  it('tells free text what to type', async () => {
    const { w, model } = await setup();
    const reply = await model.say(w.p.junior, 'how did signups do?');
    expect(reply.text).toBe(AI_OFF);
    if (off) expect(model.calls).toHaveLength(0);
  });

  it('does not let an exact command reach a hidden metric', async () => {
    const { w, model } = await setup();
    const hidden = await model.say(w.p.junior, 'mrr last-week');
    expect(hidden).toEqual(await model.say(w.p.junior, 'zorblax last-week'));
    expect(JSON.stringify(hidden)).not.toMatch(/987|mrr name/);
  });
});
