// A scripted model and a freshly seeded organization for the Task 13 tests.
import { createAsk } from '../../src/ask/answer.ts';
import type { Llm } from '../../src/ask/llm.ts';
import type { Ask, AskReply } from '../../src/contracts/ask.ts';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { resolvePeriod } from '../../src/metrics/periods.ts';
import { testApp } from '../helpers/app.ts';
import type { TestDb } from '../helpers/db.ts';
import { insert, type Personas, seedPersonas } from '../helpers/seed.ts';

// 500 USD per million output tokens: the 2000 a call may produce cost at most 1 USD, plus a little input.
export const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unused',
  PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
  PULSE_AI_PROVIDER: 'azure',
  PULSE_AI_ENDPOINT: 'https://ai.invalid',
  PULSE_AI_KEY: 'test-key-not-real',
  PULSE_AI_MODEL: 'test-deployment',
  PULSE_AI_INPUT_USD_PER_MTOK: '2',
  PULSE_AI_OUTPUT_USD_PER_MTOK: '500',
});

export type Call = Parameters<Llm['call']>[0];
type Out = Awaited<ReturnType<Llm['call']>>;
export type Step = string | { name: string; input: unknown }[];
export type Script = {
  /** The arguments of the forced interpretation call. */
  interpret?: unknown;
  /** What the model says at step n (from 0) of the answer loop: text, or tool calls. */
  answer?: (call: Call, n: number) => Step | Promise<Step>;
  cost?: number;
  /** Runs before every call; may throw or never resolve. */
  before?: (call: Call) => unknown;
};

/** The last tool result the model was given. */
export function result(call: Call): any {
  const last = call.messages.findLast((m) => m.role === 'tool');
  return last && JSON.parse(last.content);
}

export function fakeLlm({ interpret = { kind: 'unrelated' }, answer = () => 'Done.', cost = 0.001, before }: Script = {}) {
  const calls: Call[] = [];
  let ids = 0;
  const llm: Llm = {
    async call(i) {
      calls.push(structuredClone(i));
      await before?.(i);
      const out = (text: string, toolCalls: Out['toolCalls']): Out => ({ text, toolCalls, costUsd: cost });
      const call = (name: string, input: unknown) => ({ id: `c${ids++}`, name, input });
      if (i.forceTool) return out('', [call(i.forceTool, interpret)]);
      // Counted from the conversation, so questions asked at once do not share a counter.
      const n = i.messages.filter((m) => m.role === 'assistant').length;
      const step = await answer(i, n);
      return typeof step === 'string' ? out(step, []) : out('', step.map((s) => call(s.name, s.input)));
    },
  };
  return {
    llm,
    calls,
    forced: () => calls.filter((c) => c.forceTool),
    loop: () => calls.filter((c) => !c.forceTool),
    /** Everything that left for the provider. */
    sent: () => JSON.stringify(calls),
  };
}

/** The ordinary model: compares one metric over last week, then writes name, period and value by reference. */
export const compares =
  (metricId: string, text = '{{name}} in the {{period}} was {{ref}}.') =>
  (call: Call, n: number): Step =>
    n === 0
      ? [{ name: 'compare', input: { metricId, period: 'last-week', comparison: 'previous' } }]
      : text
          .replaceAll('{{name}}', `{{${result(call)?.metric?.nameRef}}}`)
          .replaceAll('{{period}}', `{{${result(call)?.period?.ref}}}`)
          .replaceAll('{{ref}}', `{{${result(call)?.value?.ref}}}`);

export const query = (...metricIds: string[]) => ({ kind: 'query', metricIds, period: 'last-week' });

export type Row = {
  id: string; person_id: string; surface: string; question: string; interpretation: unknown; tool_calls: unknown;
  metric_ids: string[] | null; reply: string | null; fallback_used: boolean; cost_usd: number;
};

export async function world(t: TestDb) {
  const p: Personas = await seedPersonas(t.db);
  const week = resolvePeriod('last-week', 'UTC', new Date());
  const day = (offset: number) => new Date(week.from.getTime() + offset * 86_400_000);
  await t.db.asOrg(p.org, async (tx) => {
    for (const table of ['ask_log', 'datapoints', 'rollups_daily']) await tx.query(`DELETE FROM ${table}`);
    for (const [metric, ts, value] of [
      [p.signups, day(1), 40],
      [p.signups, day(-6), 20],
      [p.latency, day(1), 7],
      [p.mrr, day(1), 987654],
    ] as const) {
      await insert(tx, 'datapoints', { org_id: p.org, metric_id: metric, ts, value });
    }
  });

  const deps: AppDeps = testApp({ db: t.db, env }).deps;
  const ask = (script: Script = {}) => {
    const fake = fakeLlm(script);
    const run: Ask = createAsk(deps, fake.llm);
    const say = (personId: string, question: string, extra: { metricId?: string } = {}): Promise<AskReply> =>
      run({ personId, question, surface: 'web', ...extra });
    return { ...fake, run, say };
  };

  const rows = () =>
    t.db.asOrg(p.org, (tx) => tx.query<Row>('SELECT * FROM ask_log ORDER BY at, id'));
  const row = async () => {
    const all = await rows();
    if (all.length !== 1) throw new Error(`expected one log row, got ${all.length}`);
    return all[0]!;
  };
  /** Earlier questions, as the limits see them. */
  const past = (count: number, personId: string, ago = '1 minute', cost = 0) =>
    t.db.asOrg(p.org, (tx) =>
      tx.query(
        `INSERT INTO ask_log (org_id, person_id, surface, question, metric_ids, reply, cost_usd, at)
         SELECT app.current_org(), $1, 'web', 'earlier', '{}', 'ok', $2, now() - $3::interval FROM generate_series(1, $4)`,
        [personId, cost, ago, count],
      ),
    );
  const settings = (values: { ai_enabled?: boolean; ai_monthly_cap_usd?: number }) =>
    t.db.asOrg(p.org, async (tx) => {
      for (const [key, value] of Object.entries(values)) await tx.query(`UPDATE app_settings SET ${key} = $1`, [value]);
    });
  const revoke = () => t.db.asOrg(p.org, (tx) => tx.query('DELETE FROM grants WHERE id = $1', [p.revGrant]));
  const rename = (metricId: string, name: string, description = 'x') =>
    t.db.asOrg(p.org, (tx) =>
      tx.query('UPDATE metrics SET name = $2, description = $3 WHERE id = $1', [metricId, name, description]),
    );

  return { p, deps, ask, rows, row, past, settings, revoke, rename, name: (slug: string) => `${slug} name ${p.tag}` };
}
