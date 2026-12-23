import { randomBytes, randomUUID } from 'node:crypto';
import type { Db, Tx } from '../../src/lib/db.ts';

/** INSERT from an object; keys are column names. jsonb arrays must be passed as JSON strings. */
export async function insert(tx: Tx, table: string, row: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(row);
  await tx.query(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  );
}

export async function createAccount(db: Db, email: string, verified = true, name = email): Promise<string> {
  const id = randomUUID();
  await db.asPlatform((tx) =>
    insert(tx, 'accounts', { id, email, name, email_verified_at: verified ? new Date() : null }),
  );
  return id;
}

export async function createOrg(
  db: Db,
  name: string,
  email: string,
  founder = email,
): Promise<{ org: string; admin: string }> {
  const account = await createAccount(db, email, true, founder);
  const admin = (
    await db.asPlatform((tx) => tx.query<{ id: string }>('SELECT app.create_org($1, $2) AS id', [name, account]))
  )[0]!.id;
  const org = (await db.asPerson(admin, (tx) => tx.query<{ org: string }>('SELECT app.current_org() AS org')))[0]!.org;
  return { org, admin };
}

export type Personas = Awaited<ReturnType<typeof seedPersonas>>;

/**
 * Two organizations, built with app.create_org and the wrappers only. Safe to call again on the same
 * database: each call makes new organizations. The first one has rows in every org_id table.
 */
export async function seedPersonas(db: Db) {
  const tag = randomBytes(6).toString('hex');
  const { org, admin: priya } = await createOrg(db, `Acme ${tag}`, `priya-${tag}@a.test`);
  const { org: otherOrg, admin: outsider } = await createOrg(db, `Other ${tag}`, `outsider-${tag}@b.test`);

  const id = () => randomUUID();
  const ids = {
    org,
    otherOrg,
    priya,
    outsider,
    eng: id(),
    pm: id(),
    rev: id(),
    junior: id(),
    latency: id(),
    signups: id(),
    mrr: id(),
    engineering: id(),
    product: id(),
    teamLabel: id(),
    companyLabel: id(),
    financeLabel: id(),
    engineeringGrant: id(),
    everyoneGrant: id(),
    revGrant: id(),
    connection: id(),
    latencyRule: id(),
    signupsRule: id(),
    mrrRule: id(),
    otherMetric: id(),
    otherGroup: id(),
    otherLabel: id(),
    otherConnection: id(),
    otherRule: id(),
    team: `T${tag}`,
    otherTeam: `O${tag}`,
  };

  const accounts: Record<string, string> = {};
  for (const name of ['eng', 'pm', 'rev', 'junior']) accounts[name] = await createAccount(db, `${name}-${tag}@a.test`);

  const metric = (tx: Tx, orgId: string, metricId: string, slug: string) =>
    insert(tx, 'metrics', {
      id: metricId,
      org_id: orgId,
      slug,
      name: `${slug} name ${tag}`,
      description: `${slug} description ${tag}`,
      unit: 'count',
      grain: 'day',
      rollup: 'sum',
      time_zone: 'UTC',
    });

  await db.asOrg(org, async (tx) => {
    for (const name of ['eng', 'pm', 'rev', 'junior'] as const) {
      await insert(tx, 'persons', {
        id: ids[name],
        org_id: org,
        account_id: accounts[name],
        email: `${name}-${tag}@a.test`,
        status: 'active',
      });
    }
    await insert(tx, 'groups', { id: ids.engineering, org_id: org, name: 'Engineering' });
    await insert(tx, 'groups', { id: ids.product, org_id: org, name: 'Product' });
    for (const [person, group] of [
      [ids.eng, ids.engineering],
      [ids.junior, ids.engineering],
      [ids.pm, ids.product],
    ]) {
      await insert(tx, 'person_groups', { org_id: org, person_id: person, group_id: group });
    }

    for (const slug of ['latency', 'signups', 'mrr'] as const) await metric(tx, org, ids[slug], slug);
    await insert(tx, 'labels', { id: ids.teamLabel, org_id: org, name: 'team:engineering' });
    await insert(tx, 'labels', { id: ids.companyLabel, org_id: org, name: 'company-wide' });
    await insert(tx, 'labels', { id: ids.financeLabel, org_id: org, name: 'restricted:finance', restricted: true });
    for (const [metricId, label] of [
      [ids.latency, ids.teamLabel],
      [ids.signups, ids.companyLabel],
      [ids.mrr, ids.financeLabel],
    ]) {
      await insert(tx, 'metric_labels', { org_id: org, metric_id: metricId, label_id: label });
    }

    const grant = (row: Record<string, unknown>) => insert(tx, 'grants', { org_id: org, granted_by: priya, ...row });
    await grant({ id: ids.engineeringGrant, who_kind: 'group', group_id: ids.engineering, label_id: ids.teamLabel, level: 1 });
    await grant({ id: ids.everyoneGrant, who_kind: 'everyone', metric_id: ids.signups, level: 1 });
    await grant({ id: ids.revGrant, who_kind: 'person', person_id: ids.rev, metric_id: ids.mrr, level: 3 });

    await insert(tx, 'connections', {
      id: ids.connection,
      org_id: org,
      kind: 'stripe',
      name: 'Stripe live',
      credentials_encrypted: Buffer.from('not-a-real-secret'),
      status: 'connected',
    });
    for (const metricId of [ids.latency, ids.signups]) {
      await insert(tx, 'metric_sources', {
        org_id: org,
        metric_id: metricId,
        connection_id: ids.connection,
        config: { q: 'x' },
        cadence_seconds: 300,
        next_run_at: new Date(),
      });
    }

    for (const [metricId, base] of [
      [ids.latency, 111],
      [ids.signups, 222],
      [ids.mrr, 987654],
    ] as const) {
      for (const day of [1, 2, 3]) {
        await insert(tx, 'datapoints', { org_id: org, metric_id: metricId, ts: `2026-12-0${day}T00:00:00Z`, value: base + 0.25 });
      }
      await insert(tx, 'rollups_daily', {
        org_id: org,
        metric_id: metricId,
        day: '2026-12-01',
        avg: base,
        sum: base,
        last: base,
        min: base,
        max: base,
        count: 1,
      });
    }

    for (const [ruleId, metricId] of [
      [ids.latencyRule, ids.latency],
      [ids.signupsRule, ids.signups],
      [ids.mrrRule, ids.mrr],
    ]) {
      await insert(tx, 'rules', { id: ruleId, org_id: org, metric_id: metricId, kind: 'threshold', op: '>', threshold: 4321.5 });
    }
    await insert(tx, 'alerts', {
      org_id: org,
      rule_id: ids.latencyRule,
      state: 'resolved',
      fired_at: '2026-12-01T00:00:00Z',
      resolved_at: '2026-12-02T00:00:00Z',
      value: 5000,
    });
    await insert(tx, 'alerts', { org_id: org, rule_id: ids.mrrRule, state: 'firing', fired_at: new Date(), value: 987654 });

    for (const [person, metricId, name] of [
      [ids.junior, ids.signups, 'junior'],
      [ids.rev, ids.mrr, 'rev'],
    ] as const) {
      await insert(tx, 'subscriptions', { org_id: org, person_id: person, metric_id: metricId });
      await insert(tx, 'outbox', {
        org_id: org,
        kind: 'alert',
        person_id: person,
        payload: { metricId },
        dedupe_key: `${name}-${tag}`,
        not_before: new Date(),
        status: 'pending',
      });
      await insert(tx, 'ask_log', {
        org_id: org,
        person_id: person,
        surface: 'web',
        question: `${name} question ${tag}`,
        metric_ids: [metricId],
        tool_calls: JSON.stringify([{ name: 'getSeries', args: { metricId } }]),
        reply: `${name} reply ${tag}`,
      });
    }

    await insert(tx, 'slack_workspaces', {
      org_id: org,
      team_id: ids.team,
      bot_token_encrypted: Buffer.from('not-a-real-token'),
      installed_by: priya,
    });
    await insert(tx, 'slack_identities', { org_id: org, team_id: ids.team, slack_user_id: `U${tag}`, person_id: ids.junior });
    await insert(tx, 'slack_events', { org_id: org, event_id: `Ev${tag}` });
    await insert(tx, 'audit_log', { org_id: org, actor_person_id: priya, action: 'settings.update', target: 'org', detail: {} });
  });

  // The second organization reuses names and slugs: uniqueness is per organization.
  await db.asOrg(otherOrg, async (tx) => {
    await metric(tx, otherOrg, ids.otherMetric, 'latency');
    await insert(tx, 'groups', { id: ids.otherGroup, org_id: otherOrg, name: 'Engineering' });
    await insert(tx, 'labels', { id: ids.otherLabel, org_id: otherOrg, name: 'company-wide' });
    await insert(tx, 'grants', {
      org_id: otherOrg,
      who_kind: 'everyone',
      metric_id: ids.otherMetric,
      level: 1,
      granted_by: outsider,
    });
    await insert(tx, 'connections', {
      id: ids.otherConnection,
      org_id: otherOrg,
      kind: 'stripe',
      name: 'Stripe live',
      credentials_encrypted: Buffer.from('not-a-real-secret'),
      status: 'connected',
    });
    await insert(tx, 'rules', {
      id: ids.otherRule,
      org_id: otherOrg,
      metric_id: ids.otherMetric,
      kind: 'threshold',
      op: '>',
      threshold: 1,
    });
    await insert(tx, 'slack_workspaces', {
      org_id: otherOrg,
      team_id: ids.otherTeam,
      bot_token_encrypted: Buffer.from('not-a-real-token'),
      installed_by: outsider,
    });
  });

  return { ...ids, tag };
}
