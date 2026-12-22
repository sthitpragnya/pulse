import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePerson } from '../../src/slack/identity.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { createAccount } from '../helpers/seed.ts';
import * as f from './helpers.ts';

vi.mock('@slack/web-api', async (original) => (await import('./fake.ts')).mockWebApi(await original()));

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(() => f.resetSlack());

async function setup() {
  const o = await f.newOrg(t);
  const person = await f.addPerson(t, o);
  const team = await f.installed(t, o);
  const deps = f.appFor(t).deps;
  f.slack.calls.length = 0;
  return { o, person, team, deps };
}
const people = (o: f.Org) => t.db.asOrg(o.org, (tx) => tx.query('SELECT id, email, status FROM persons ORDER BY id'));
const age = (o: f.Org) =>
  t.db.asOrg(o.org, (tx) => tx.query("UPDATE slack_identities SET checked_at = now() - interval '61 minutes'"));

describe('resolvePerson', () => {
  it('matches the Slack profile email to an active person, whatever its case', async () => {
    const { o, person, team, deps } = await setup();
    const user = f.addUser(team, person.email.toUpperCase());
    expect(await resolvePerson(deps, team, user)).toEqual({ orgId: o.org, personId: person.id });
    expect(f.slack.of('users.info').map((c) => c.token)).toEqual([f.tokenOf(team)]);
    expect(f.slack.sent()).toEqual([]);
  });

  it.each([
    ['a guest', { is_restricted: true }],
    ['a single-channel guest', { is_ultra_restricted: true }],
    ['an outside member of a shared channel', { is_stranger: true }],
    ['a bot', { is_bot: true }],
    ['a deleted user', { deleted: true }],
    ['a user of another team', { team_id: 'TELSEWHERE' }],
    ['an unconfirmed email', { is_email_confirmed: false }],
  ] as const)('refuses %s even with a matching email', async (_name, over) => {
    const { o, person, team, deps } = await setup();
    const user = f.addUser(team, person.email, over);
    expect(await resolvePerson(deps, team, user)).toHaveProperty('refused');
    expect((await f.identities(t, o)).filter((i) => i.person_id !== null)).toEqual([]);
  });

  it('refuses no email, an unknown one, an invited person and another organization’s person', async () => {
    const { o, team, deps } = await setup();
    const elsewhere = await f.newOrg(t);
    const foreign = await f.addPerson(t, elsewhere);
    const invited = await f.addPerson(t, o, { status: 'invited' });
    const before = await people(o);
    for (const email of [undefined, 'nobody@a.test', invited.email, foreign.email]) {
      const result = await resolvePerson(deps, team, f.addUser(team, email));
      expect(result).toHaveProperty('refused');
      expect(result).not.toHaveProperty('personId');
    }
    expect(await people(o)).toEqual(before); // nobody is created or activated from Slack
    expect((await f.identities(t, o)).filter((i) => i.person_id !== null)).toEqual([]);
  });

  it('matches the person of the organization that owns the workspace', async () => {
    const { o, team, deps } = await setup();
    const elsewhere = await f.newOrg(t);
    const email = 'both@a.test';
    await f.addPerson(t, elsewhere, { email });
    const mine = await f.addPerson(t, o, { email });
    expect(await resolvePerson(deps, team, f.addUser(team, email))).toEqual({ orgId: o.org, personId: mine.id });
  });

  it('refuses a workspace that has no install, without calling Slack', async () => {
    const { person, deps } = await setup();
    const unknown = f.addTeam();
    const user = f.addUser(unknown, person.email);
    expect(await resolvePerson(deps, unknown, user)).toHaveProperty('refused');
    expect(f.slack.calls).toEqual([]);
  });

  it('tells a refused user once to ask for an invitation, naming no metric', async () => {
    const { o, team, deps } = await setup();
    await t.db.asOrg(o.org, (tx) =>
      tx.query(
        `INSERT INTO metrics (org_id, slug, name, description, unit, grain, rollup, time_zone)
         VALUES ($1, 'mrr', 'Zebra revenue', 'x', 'count', 'day', 'sum', 'UTC')`,
        [o.org],
      ),
    );
    const user = f.addUser(team, 'stranger@a.test');
    const first = await resolvePerson(deps, team, user);
    await Promise.all([resolvePerson(deps, team, user), resolvePerson(deps, team, user)]);
    await age(o);
    await resolvePerson(deps, team, user);
    const notes = f.slack.of('chat.postMessage');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.args.channel).toContain(user);
    expect(notes[0]!.args.text).toMatch(/invit/i);
    expect(notes[0]!.args.text).toMatch(/admin/i);
    expect(JSON.stringify([first, notes[0]!.args])).not.toMatch(/zebra|mrr/i);
  });

  it('does not message bots', async () => {
    const { team, deps } = await setup();
    await resolvePerson(deps, team, f.addUser(team, undefined, { is_bot: true }));
    expect(f.slack.sent()).toEqual([]);
  });

  it('refuses a removed person at once, without waiting for the cache', async () => {
    const { o, person, team, deps } = await setup();
    const user = f.addUser(team, person.email);
    expect(await resolvePerson(deps, team, user)).toHaveProperty('personId', person.id);
    await f.setStatus(t, o, person.id, 'removed');
    expect(await resolvePerson(deps, team, user)).toHaveProperty('refused');
  });

  it('re-reads Slack only when what it knows is an hour old', async () => {
    const { o, person, team, deps } = await setup();
    const user = f.addUser(team, person.email);
    await resolvePerson(deps, team, user);
    await resolvePerson(deps, team, user);
    expect(f.slack.of('users.info')).toHaveLength(1);

    f.slack.teams.get(team)!.users.get(user)!.is_restricted = true;
    await age(o);
    expect(await resolvePerson(deps, team, user)).toHaveProperty('refused');
    expect(f.slack.of('users.info')).toHaveLength(2);
    // and the fresh refusal is not forgotten in favour of the old match
    expect(await resolvePerson(deps, team, user)).toHaveProperty('refused');
  });

  it('follows a changed email after an hour', async () => {
    const { o, person, team, deps } = await setup();
    const next = await f.addPerson(t, o);
    const user = f.addUser(team, person.email);
    await resolvePerson(deps, team, user);
    f.slack.teams.get(team)!.users.get(user)!.profile.email = next.email;
    await age(o);
    expect(await resolvePerson(deps, team, user)).toEqual({ orgId: o.org, personId: next.id });
  });

  it('lets a refused user in within minutes of accepting an invitation, without a second note', async () => {
    const { o, team, deps } = await setup();
    const invited = await f.addPerson(t, o, { status: 'invited' });
    const user = f.addUser(team, invited.email);
    const wait = (minutes: number) =>
      t.db.asOrg(o.org, (tx) =>
        tx.query('UPDATE slack_identities SET checked_at = checked_at - make_interval(mins => $1)', [minutes]),
      );
    await resolvePerson(deps, team, user);
    await wait(6);
    expect(await resolvePerson(deps, team, user)).toHaveProperty('refused');
    expect(f.slack.of('users.info')).toHaveLength(2);
    const account = await createAccount(t.db, invited.email);
    await t.db.asOrg(o.org, (tx) =>
      tx.query("UPDATE persons SET status = 'active', account_id = $2 WHERE id = $1", [invited.id, account]),
    );
    expect(await resolvePerson(deps, team, user)).toHaveProperty('refused'); // still within the 5 minutes
    await wait(6);
    expect(await resolvePerson(deps, team, user)).toEqual({ orgId: o.org, personId: invited.id });
    expect(f.slack.of('chat.postMessage')).toHaveLength(1);
  });

  it('keeps one Slack user id in two workspaces separate', async () => {
    const a = await setup();
    const b = await setup();
    const sameOrg = await f.installed(t, a.o);
    const second = await f.addPerson(t, a.o);
    const user = f.addUser(a.team, a.person.email, { id: 'USAME' });
    f.addUser(b.team, b.person.email, { id: 'USAME' });
    f.addUser(sameOrg, second.email, { id: 'USAME' });
    for (let round = 0; round < 2; round++) {
      expect(await resolvePerson(a.deps, a.team, user)).toEqual({ orgId: a.o.org, personId: a.person.id });
      expect(await resolvePerson(a.deps, b.team, user)).toEqual({ orgId: b.o.org, personId: b.person.id });
      expect(await resolvePerson(a.deps, sameOrg, user)).toEqual({ orgId: a.o.org, personId: second.id });
    }
  });
});
