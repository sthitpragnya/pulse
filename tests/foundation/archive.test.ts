import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NotFound, requireLevel } from '../../src/contracts/access.ts';
import type { Tx } from '../../src/lib/db.ts';
import { compare, findMetrics, getMetric, getSeries, stats, summarize } from '../../src/metrics/query.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert, seedPersonas, type Personas } from '../helpers/seed.ts';

let t: TestDb;
let p: Personas;
beforeAll(async () => {
  t = await createTestDb();
  p = await seedPersonas(t.db);
});
afterAll(() => t?.drop());

const range = { from: new Date('2026-12-01T00:00Z'), to: new Date('2026-12-04T00:00Z'), label: 'test' };
type Path = 'direct' | 'label' | 'group' | 'everyone';

/** A metric with data, reached through one kind of grant only. */
async function metric(path: Path) {
  const id = randomUUID();
  const slug = `arch-${path}-${id.slice(0, 8)}`;
  await t.db.asOrg(p.org, async (tx) => {
    await insert(tx, 'metrics', { id, org_id: p.org, slug, name: slug, unit: 'count', grain: 'instant', rollup: 'sum' });
    const grant = (row: object) => insert(tx, 'grants', { org_id: p.org, granted_by: p.priya, level: 3, ...row });
    if (path === 'direct') await grant({ who_kind: 'person', person_id: p.rev, metric_id: id });
    if (path === 'group') await grant({ who_kind: 'group', group_id: p.engineering, metric_id: id });
    if (path === 'everyone') await grant({ who_kind: 'everyone', metric_id: id, level: 1 });
    if (path === 'label') {
      const label = randomUUID();
      await insert(tx, 'labels', { id: label, org_id: p.org, name: slug });
      await insert(tx, 'metric_labels', { org_id: p.org, metric_id: id, label_id: label });
      await grant({ who_kind: 'person', person_id: p.pm, label_id: label });
    }
    await insert(tx, 'datapoints', { org_id: p.org, metric_id: id, ts: '2026-12-02T00:00:00Z', value: 5 });
  });
  return { id, slug };
}

const archive = (id: string, at: Date | null) =>
  t.db.asOrg(p.org, (tx) => tx.query('UPDATE metrics SET archived_at = $2 WHERE id = $1', [id, at]));

/** Everything that could show the metric to this person. */
async function seen(person: string, id: string, slug: string) {
  const asOrg = await t.db.asOrg(p.org, async (tx) => ({
    access: (await tx.query('SELECT level FROM app.access($1) WHERE metric_id = $2', [person, id])).length,
    level: (await tx.query<{ v: number }>('SELECT app.effective_level($1, $2) AS v', [person, id]))[0]!.v,
    owners: (await tx.query<{ id: string }>('SELECT app.metric_owners($1) AS id', [id])).map((r) => r.id).sort(),
    required: await requireLevel(tx, person, id, 1).then(
      () => 'passes',
      (e) => (e instanceof NotFound ? 'not found' : String(e)),
    ),
  }));
  const asPerson = await t.db.asPerson(person, async (tx: Tx) => ({
    summary: await getMetric(tx, id),
    raw: await getSeries(tx, id, range, 'raw'),
    hour: await getSeries(tx, id, range, 'hour'),
    day: await getSeries(tx, id, range, 'day'),
    total: await summarize(tx, id, range),
    stats: await stats(tx, id, range),
    compared: await compare(tx, id, range, range),
    found: (await findMetrics(tx, slug)).length,
    rows: (await tx.query('SELECT 1 FROM metrics WHERE id = $1', [id])).length,
    points: (await tx.query('SELECT 1 FROM datapoints WHERE metric_id = $1', [id])).length,
  }));
  return { ...asOrg, ...asPerson };
}

const gone = {
  access: 0,
  level: 0,
  owners: [],
  required: 'not found',
  summary: null,
  raw: null,
  hour: null,
  day: null,
  total: null,
  stats: null,
  compared: null,
  found: 0,
  rows: 0,
  points: 0,
};

describe('an archived metric (R39)', () => {
  it.each([
    ['direct', () => [p.rev]],
    ['label', () => [p.pm]],
    ['group', () => [p.eng, p.junior]],
    ['everyone', () => [p.junior, p.priya]],
  ] as [Path, () => string[]][])('reached by a %s grant is gone until it is restored', async (path, people) => {
    const { id, slug } = await metric(path);
    const before = [];
    for (const person of people()) before.push(await seen(person, id, slug));
    for (const view of before) {
      expect(view).toMatchObject({ access: 1, required: 'passes', total: { value: 5, count: 1 }, found: 1, points: 1 });
      expect(view.owners).toEqual(path === 'everyone' ? [] : [...people()].sort());
    }

    await archive(id, new Date());
    for (const person of people()) expect(await seen(person, id, slug)).toEqual(gone);

    await archive(id, null);
    for (const [i, person] of people().entries()) expect(await seen(person, id, slug)).toEqual(before[i]);
  });

  it('is still listed for admins and keeps its data', async () => {
    const { id } = await metric('direct');
    await archive(id, new Date());
    const listed = await t.db.asPerson(p.priya, (tx) =>
      tx.query<{ archived_at: Date }>('SELECT archived_at FROM app.admin_metrics() WHERE id = $1', [id]),
    );
    expect(listed).toEqual([{ archived_at: expect.any(Date) }]);
    const points = await t.db.asOrg(p.org, (tx) => tx.query('SELECT value FROM datapoints WHERE metric_id = $1', [id]));
    expect(points).toEqual([{ value: 5 }]);
  });
});
