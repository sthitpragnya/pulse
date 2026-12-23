// Access taken away while an answer waits for a connection, a tool or Slack: whatever comes last must be the check.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Db, Tx } from '../../src/lib/db.ts';
import { deliverDue } from '../../src/pipeline/deliver.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { insert, type Personas, seedPersonas } from '../helpers/seed.ts';
import { slack } from '../slack/helpers.ts';
import { model, tool } from './outside.ts';
import { connection, connectSlack, genericConfig, request, signIn, slackUser, wire } from './world.ts';

vi.mock('@slack/web-api', async (original) => (await import('../slack/fake.ts')).mockWebApi(await original()));
vi.mock('../../src/connectors/safeFetch.ts', () => import('./outside.ts'));

const DAY = 86_400_000;
const VALUE = /918[,.]?27\d/;

let t: TestDb;
let p: Personas;
/** Runs once, just before the first statement that holds `at`. */
let trap: { at: string; act: () => Promise<unknown> } | undefined;
let sprung: number;
let app: ReturnType<typeof wire>['app'];
let deps: ReturnType<typeof wire>['deps'];

function trapped(db: Db): Db {
  const wrap = (tx: Tx): Tx => ({
    async query(sql, params) {
      if (trap && sql.includes(trap.at)) {
        const { act } = trap;
        trap = undefined;
        sprung++;
        await act();
      }
      return tx.query(sql, params);
    },
  });
  return {
    ...db,
    asOrg: (id, fn) => db.asOrg(id, (tx) => fn(wrap(tx))),
    asPerson: (id, fn) => db.asPerson(id, (tx) => fn(wrap(tx))),
  };
}
const revoke = () =>
  t.db.asOrg(p.org, (tx) => tx.query('DELETE FROM grants WHERE metric_id = $1 AND person_id = $2', [p.mrr, p.rev]));

beforeAll(async () => {
  t = await createTestDb();
  ({ app, deps } = wire({ ...t, db: trapped(t.db) }));
});
afterAll(() => t?.drop());
beforeEach(async () => {
  await ownerQuery(t.ownerUrl, `UPDATE outbox SET status = 'skipped' WHERE status IN ('pending', 'sending')`);
  p = await seedPersonas(t.db);
  await connection(t.db, p.org, p.connection);
  await connectSlack(t.db, p.org, p.priya, p.team);
  await t.db.asOrg(p.org, async (tx) => {
    await tx.query('DELETE FROM datapoints');
    await tx.query('DELETE FROM outbox');
    await tx.query(`UPDATE metrics SET name = 'Zebra Revenue', slug = 'zebra-revenue' WHERE id = $1`, [p.mrr]);
    const yesterday = Math.floor(Date.now() / DAY - 1) * DAY;
    for (const [i, value] of [918273, 459137].entries()) {
      await insert(tx, 'datapoints', { org_id: p.org, metric_id: p.mrr, ts: new Date(yesterday - i * DAY), value });
    }
  });
  trap = undefined;
  sprung = 0;
  model.interpret = () => ({ kind: 'query', metricIds: [p.mrr], period: 'yesterday', chart: 'line' });
  model.answer = (n, results) =>
    n === 0
      ? [
          { name: 'compare', input: { metricId: p.mrr, period: 'yesterday', comparison: 'previous' } },
          { name: 'make_chart', input: { kind: 'line', metricIds: [p.mrr], period: 'yesterday' } },
        ]
      : `{{${results[0].metric.nameRef}}} was {{${results[0].value.ref}}}.`;
});
afterEach(() => {
  slack.before = async () => {};
});

const person = async () => {
  const [row] = await t.db.asOrg(p.org, (tx) => tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [p.rev]));
  return slackUser(app, p.team, row!.email);
};
const logged = async () =>
  (await t.db.asOrg(p.org, (tx) => tx.query<{ reply: string; ids: string[] }>('SELECT reply, metric_ids AS ids FROM ask_log ORDER BY at DESC LIMIT 1')))[0]!;
/** What Slack was given since `from`. */
const given = (from: number) => JSON.stringify(slack.sent().filter((c) => slack.calls.indexOf(c) >= from).map((c) => [c.method, c.args]));

it.each(['web', 'dm'] as const)('while the log of an answer waits (%s)', async (surface) => {
  const user = await person();
  const cookie = await signIn(t.db, p.rev);
  const ask = async () => {
    const from = slack.calls.length;
    if (surface === 'web') return (await request(app, cookie, 'POST', '/api/ask', { question: 'zebra-revenue yesterday' })).text();
    await user.dm('zebra-revenue yesterday');
    return given(from);
  };
  expect(await ask()).toMatch(VALUE);
  trap = { at: 'UPDATE ask_log SET interpretation', act: revoke };
  const answer = await ask();
  expect(sprung).toBe(1);
  expect(answer).not.toMatch(VALUE);
  // The log says what was sent.
  const { reply, ids } = await logged();
  expect(reply).not.toMatch(VALUE);
  expect(ids).toEqual([]);
});

it('while the channel for a chart is opened', async () => {
  const user = await person();
  let from = slack.calls.length;
  await user.mention('how much money came in yesterday?');
  expect(given(from)).toContain('files.uploadV2');
  expect(given(from)).toMatch(VALUE);
  slack.before = async (method) => {
    if (method === 'conversations.open') await revoke();
  };
  from = slack.calls.length;
  await user.mention('how much money came in yesterday?');
  expect(slack.calls.slice(from).map((c) => c.method)).toContain('conversations.open');
  expect(given(from)).not.toMatch(/files\.|Zebra/);
  expect(given(from)).not.toMatch(VALUE);
  expect(given(from)).toContain("isn't available");
});

it('while a metric’s page is put together', async () => {
  const cookie = await signIn(t.db, p.rev);
  const page = () => request(app, cookie, 'GET', `/api/metrics/${p.mrr}`);
  expect(await (await page()).text()).toMatch(VALUE);
  trap = { at: 'app.metric_owners', act: revoke };
  const res = await page();
  expect(sprung).toBe(1);
  expect(res.status).toBe(404);
  expect(await res.text()).not.toMatch(VALUE);
});

it.each([['answers', 200], ['refuses', 403]] as const)('while the tool %s an admin’s preview', async (_, status) => {
  const cookie = await signIn(t.db, p.priya);
  const preview = () =>
    request(app, cookie, 'POST', '/api/admin/preview', { connectionId: p.connection, config: genericConfig(), grain: 'instant', rollup: 'last' });
  tool.answer = async () => ({ status, body: { value: 777001 } });
  expect((await preview()).status).toBe(200);
  tool.answer = async () => {
    await t.db.asOrg(p.org, async (tx) => {
      await tx.query('UPDATE persons SET is_admin = true WHERE id = $1', [p.rev]); // there must be one
      await tx.query('UPDATE persons SET is_admin = false WHERE id = $1', [p.priya]);
    });
    return { status, body: { value: 777001 } };
  };
  const res = await preview();
  expect(res.status).toBe(403);
  expect(await res.text()).not.toContain('777001');
});

it('while the reason of a failing source is read', async () => {
  const now = new Date();
  await t.db.asOrg(p.org, async (tx) => {
    await tx.query('DELETE FROM metric_sources WHERE metric_id = $1', [p.mrr]);
    await insert(tx, 'metric_sources', {
      org_id: p.org, metric_id: p.mrr, connection_id: p.connection, config: genericConfig(), cadence_seconds: 3600, last_success_at: now, last_error: 'permission denied',
    });
  });
  const send = async (key: string) => {
    await t.db.asOrg(p.org, (tx) =>
      insert(tx, 'outbox', { org_id: p.org, kind: 'source_failing', person_id: p.rev, payload: { metricId: p.mrr, at: now }, dedupe_key: key, not_before: now }),
    );
    const from = slack.calls.length;
    await deliverDue(deps, new Date(now.getTime() + 1000));
    return given(from);
  };
  await person();
  expect(await send(`a:${p.org}`)).toContain('permission denied');
  trap = { at: 'last_error AS reason', act: revoke };
  expect(await send(`b:${p.org}`)).toBe('[]');
  expect(sprung).toBe(1);
});
