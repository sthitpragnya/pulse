// What the browser tests share: a seeded company per test, signing in, and a few checks every screen must pass.
// The people, metrics and grants are the approved mockup's; every address is invented.
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { type BrowserContext, expect, type Locator, type Page, test as base } from '@playwright/test';
import { sealCredentials } from '../../src/connectors/registry.ts';
import { apiError } from '../../src/contracts/api.ts';
import { createDb, type Db } from '../../src/lib/db.ts';
import { instant, wall } from '../../src/metrics/periods.ts';
import { rollUp } from '../../src/pipeline/retention.ts';
import { createAccount, createOrg, insert } from '../helpers/seed.ts';

export const PASSWORD = 'correct horse battery staple';
export const ZONE = 'Asia/Kolkata'; // the metrics' zone; the browser's is New York
const DAY = 86_400_000;
process.env.PULSE_MASTER_KEY = Buffer.alloc(32, 7).toString('base64'); // the server's, from playwright.config.ts
const HOUR = 3_600_000;

let keyFile: string | undefined; // one slow key per worker, made here so that the repository holds none
/** A service account's key file, as Google gives it out. */
export const serviceAccount = () =>
  (keyFile ??= JSON.stringify({
    type: 'service_account',
    client_email: 'reader@invented-project.iam.gserviceaccount.com',
    private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }));

/** 30 finished days, the last one yesterday. */
export const SIGNUPS = [
  1216, 1228, 1251, 1240, 1263, 1270, 1233, 1225, 1248, 1259, 1281, 1266, 1244, 1252, 1257, 1262, 1290, 1311, 1335, 1298,
  1275, 1334, 1310, 1342, 1365, 1388, 1322, 1284, 1401, 1184,
];
/** Midnight `n` days ago in the metrics' zone. */
export const daysAgo = (n: number) => new Date(instant(Math.floor(wall(Date.now(), ZONE) / DAY) * DAY - n * DAY, ZONE));
/** That day as the mockup writes it, such as "21 Dec". */
export const dayName = (n: number) => daysAgo(n).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: ZONE });

const GA = { measure: 'eventCount', eventName: 'sign_up' };
const API = { method: 'GET', url: 'https://status.test/v1', headers: [], valuePath: 'data[*].value', combine: 'last' };
type Spec = {
  name: string; description: string; synonyms?: string[]; unit?: string; grain?: string; rollup?: string; labels: string[];
  days?: number[]; settle?: number; ga?: boolean; source?: object;
};
const scaled = (last: number) => SIGNUPS.map((v, i) => (i === 29 ? last : Math.round((v / 1200) * last * 1e4) / 1e4));
const METRICS = {
  signups: { name: 'Signups', description: 'Accounts created in the product, counted once each.', synonyms: ['registrations'], labels: ['company'], days: SIGNUPS, ga: true },
  // Two days to settle, so its last value is an early figure.
  dau: { name: 'Daily active users', description: 'People who opened the product that day, counted once each.', synonyms: ['active users'], labels: ['company', 'product'], days: scaled(18920).map(Math.round), settle: 2880, ga: true },
  ctr: { name: 'Click-through', description: 'Clicks on the main button, divided by visits to the home page.', synonyms: ['ctr'], unit: 'percent', rollup: 'avg', labels: ['product'], days: scaled(0.0312), ga: true },
  response: { name: 'Site response time', description: 'How long the website takes to answer.', synonyms: ['latency'], unit: 'ms', grain: 'instant', rollup: 'avg', labels: ['company'] },
  tickets: { name: 'Support tickets opened', description: 'New tickets in the helpdesk each day.', synonyms: ['support volume'], labels: ['product'], days: scaled(131).map(Math.round), source: { last_success_at: new Date(Date.now() - 7 * HOUR), last_error: 'permission denied', consecutive_failures: 5 } },
  activation: { name: 'Activation rate', description: 'New accounts that finish setup within 7 days.', synonyms: ['activated'], unit: 'percent', rollup: 'avg', labels: ['product'] },
  checkout: { name: 'Checkout p95 latency', description: 'The slowest 5% of checkouts take longer than this.', unit: 'ms', grain: 'instant', rollup: 'avg', labels: ['engineering'] },
  mrr: { name: 'MRR', description: 'Monthly recurring revenue.', synonyms: ['revenue'], unit: 'currency:USD', grain: 'instant', rollup: 'last', labels: ['finance'] },
} satisfies Record<string, Spec>;
export type MetricKey = keyof typeof METRICS;

export type Company = Awaited<ReturnType<typeof seedCompany>>;

/**
 * Brindlemoor. Priya is the admin and has no grant of her own. Maya is in Product, owns Signups and Daily active users,
 * has Alert on Click-through, Support tickets opened and Activation rate (not followed), and See on Site response time.
 * Jun only has what everyone has, and follows nothing. Rosa owns MRR, which nobody else can see. Dev is in Engineering.
 */
export async function seedCompany(db: Db) {
  const tag = randomBytes(5).toString('hex');
  const email = (name: string) => `${name}-${tag}@a.test`;
  const { org, admin: priya } = await createOrg(db, 'Brindlemoor', email('priya'), 'Priya');
  const people = { priya } as Record<'priya' | 'maya' | 'jun' | 'rosa' | 'dev', string>;
  const accounts = {} as Record<string, string>;
  for (const name of ['maya', 'jun', 'rosa', 'dev'] as const) {
    people[name] = randomUUID();
    accounts[name] = await createAccount(db, email(name), true, name[0]!.toUpperCase() + name.slice(1));
  }
  const ids = <K extends string>(...keys: K[]) => Object.fromEntries(keys.map((k) => [k, randomUUID()])) as Record<K, string>;
  const metrics = ids(...(Object.keys(METRICS) as MetricKey[]));
  const labels = ids('company', 'product', 'engineering', 'finance');
  const groups = ids('Product', 'Engineering');
  const connections = ids('ga', 'api');
  const rules = ids('signups', 'signupsStale', 'tickets');
  const grants = ids('everyone', 'product', 'mayaSignups', 'mayaDau');

  await db.asOrg(org, async (tx) => {
    const add = (table: string, row: Record<string, unknown>) => insert(tx, table, { org_id: org, ...row });
    for (const name of ['maya', 'jun', 'rosa', 'dev'] as const) {
      const shown = name[0]!.toUpperCase() + name.slice(1);
      await add('persons', { id: people[name], account_id: accounts[name], email: email(name), name: shown, status: 'active', time_zone: ZONE });
    }
    for (const [name, id] of Object.entries(groups)) await add('groups', { id, name });
    await add('person_groups', { person_id: people.maya, group_id: groups.Product });
    await add('person_groups', { person_id: people.dev, group_id: groups.Engineering });
    for (const [key, name] of [['company', 'company-wide'], ['product', 'team:product'], ['engineering', 'team:engineering'], ['finance', 'restricted:finance']] as const) {
      await add('labels', { id: labels[key], name, restricted: key === 'finance' });
    }
    await add('connections', { id: connections.ga, kind: 'ga4', name: 'Google Analytics, main site', credentials_encrypted: sealCredentials(org, connections.ga, { serviceAccountJson: serviceAccount(), propertyId: '312345678' }), status: 'connected' });
    await add('connections', { id: connections.api, kind: 'generic', name: 'Status API', credentials_encrypted: sealCredentials(org, connections.api, { token: 'tool-key' }), status: 'connected' });

    for (const [key, spec] of Object.entries(METRICS) as [MetricKey, Spec][]) {
      const id = metrics[key];
      const { name, description, synonyms = [], unit = 'count', grain = 'day', rollup = 'sum', settle = 0, ga, source } = spec;
      await add('metrics', { id, slug: name.toLowerCase().replaceAll(' ', '-'), name, description, synonyms, unit, grain, rollup, time_zone: ZONE, settle_minutes: settle });
      for (const label of spec.labels) await add('metric_labels', { metric_id: id, label_id: labels[label as keyof typeof labels] });
      await add('metric_sources', { metric_id: id, connection_id: ga ? connections.ga : connections.api, config: ga ? GA : API, cadence_seconds: 3600, last_success_at: new Date(), ...source });
      // Instant metrics: a reading every hour for two days, 212 now. Activation rate has never had a value.
      const points: [Date, number][] = grain === 'instant'
        ? Array.from({ length: 48 }, (_, i) => [new Date(Date.now() - i * HOUR - 60_000), key === 'mrr' ? 48250 : 212])
        : (spec.days ?? []).map((v, i) => [daysAgo(30 - i), v]);
      if (!points.length) continue;
      await tx.query(
        'INSERT INTO datapoints (org_id, metric_id, ts, value) SELECT $1, $2, * FROM unnest($3::timestamptz[], $4::float8[])',
        [org, id, points.map((p) => p[0]), points.map((p) => p[1])],
      );
      await rollUp(tx, id, points.map((p) => p[0]), new Date());
    }

    const grant = (row: Record<string, unknown>) => add('grants', { granted_by: priya, ...row });
    await grant({ id: grants.everyone, who_kind: 'everyone', label_id: labels.company, level: 1 });
    await grant({ id: grants.product, who_kind: 'group', group_id: groups.Product, label_id: labels.product, level: 2 });
    await grant({ who_kind: 'group', group_id: groups.Engineering, label_id: labels.engineering, level: 2 });
    await grant({ id: grants.mayaSignups, who_kind: 'person', person_id: people.maya, metric_id: metrics.signups, level: 3 });
    await grant({ id: grants.mayaDau, who_kind: 'person', person_id: people.maya, metric_id: metrics.dau, level: 3 });
    await grant({ who_kind: 'person', person_id: people.rosa, label_id: labels.finance, level: 3 });
    for (const key of ['ctr', 'response', 'tickets'] as const) await add('subscriptions', { person_id: people.maya, metric_id: metrics[key] });
    await add('subscriptions', { person_id: people.dev, metric_id: metrics.signups });

    // The rule was changed after the alert fired, so the two differ (R90).
    await add('rules', { id: rules.signups, metric_id: metrics.signups, kind: 'threshold', op: '<', threshold: 1190 });
    await add('rules', { id: rules.signupsStale, metric_id: metrics.signups, kind: 'stale', stale_minutes: 360 });
    await add('rules', { id: rules.tickets, metric_id: metrics.tickets, kind: 'stale', stale_minutes: 360 });
    const fired = (row: Record<string, unknown>) => add('alerts', { state: 'firing', fired_at: new Date(Date.now() - HOUR), ...row });
    await fired({ rule_id: rules.signups, value: 1184, op: '<', threshold: 1200 });
    await fired({ rule_id: rules.signups, value: 1149, op: '<', threshold: 1150, state: 'resolved', fired_at: daysAgo(40), resolved_at: daysAgo(39) });
    await fired({ rule_id: rules.tickets, stale_minutes: 360 });

    await add('slack_workspaces', { team_id: `T${tag}`, name: 'Brindlemoor', bot_token_encrypted: Buffer.from('not-a-real-token'), installed_by: priya });
    await add('slack_identities', { team_id: `T${tag}`, slack_user_id: `U${tag}`, person_id: people.maya });
  });

  const sql = <T = Record<string, any>>(text: string, params: unknown[] = []) => db.asOrg(org, (tx) => tx.query<T>(text, params));
  return {
    tag, org, email, people, accounts, metrics, labels, groups, connections, rules, grants, sql,
    /** The metric's own page. */
    page: (key: MetricKey) => `/metrics/${metrics[key]}`,
    /** Everything this grant gave is gone at once, as when an admin removes it. */
    revoke: (key: keyof typeof grants) => sql('DELETE FROM grants WHERE id = $1', [grants[key]]),
    endSessions: () => db.asPlatform((tx) => tx.query('DELETE FROM sessions WHERE account_id = ANY($1::uuid[])', [Object.values(accounts)])),
  };
}

type Fixtures = {
  /** Its own organization for each test. */
  co: Company;
  /** Signs this page's browser in without the sign-in form. */
  signIn: (email: string) => Promise<void>;
  /** The newest link to a page that was mailed to an address. */
  mailed: (to: string, page: '/verify' | '/reset' | '/invite') => Promise<string>;
};
export const test = base.extend<Fixtures, { db: Db }>({
  db: [
    async ({}, use) => {
      const db = createDb(process.env.PULSE_E2E_DB!);
      await use(db);
      await db.close();
    },
    { scope: 'worker' },
  ],
  baseURL: async ({}, use) => use(process.env.PULSE_E2E_URL),
  // The caller's address, so that one test's tries never use up another's limit.
  extraHTTPHeaders: async ({}, use) => use({ 'x-forwarded-for': `10.${[...randomBytes(3)].join('.')}` }),
  co: async ({ db }, use) => use(await seedCompany(db)),
  signIn: async ({ page }, use) => use((email) => signInAs(page.context(), email)),
  mailed: async ({ request }, use) =>
    use(async (to, path) => {
      let link: string | undefined;
      // A mail goes out after the reply.
      await expect(async () => {
        const mails = (await (await request.get('/__test/mail', { params: { to } })).json()) as string[];
        link = mails.flatMap((m) => m.match(/https?:\/\/\S+/g) ?? []).filter((l) => new URL(l).pathname === path).at(-1);
        expect(link, `a mail to ${to} with a link to ${path}`).toBeTruthy();
      }).toPass({ timeout: 5_000 });
      return link!;
    }),
});
export { expect };

export async function signInAs(context: BrowserContext, email: string) {
  const res = await context.request.get('/auth/dev', { params: { email }, maxRedirects: 0 });
  expect(res.status(), `signing in as ${email}`).toBe(302);
}

/** Answers a route with an error body of the contract. */
export const refuse = (page: Page, url: string | RegExp, status: number, body: { error: string; message?: string }, method?: string) =>
  page.route(url, (route) =>
    method && route.request().method() !== method ? route.fallback() : route.fulfill({ status, json: apiError.parse(body) }),
  );

/** Holds a route's answers until the returned function is called. */
export async function hold(page: Page, url: string | RegExp) {
  let release = () => {};
  const released = new Promise<void>((done) => (release = done));
  await page.route(url, async (route) => {
    await released;
    await route.continue().catch(() => {}); // the page may have given up on it
  });
  return release;
}

/** A control that goes somewhere or does something: the mockup draws some links as buttons. */
export const act = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).or(page.getByRole('link', { name }));
export const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { level: 1, name });
export const main = (page: Page) => page.getByRole('main');

/** Presses Tab until the control has the focus, and checks that a person can see where they are. */
export async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  const focused = () => target.evaluate((el) => el === document.activeElement);
  for (let i = 0; i < 80 && !(await focused()); i++) await page.keyboard.press('Tab');
  await expect(target, 'reached with the Tab key').toBeFocused();
  const visible = await target.evaluate((el) => {
    const s = getComputedStyle(el);
    return (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || s.boxShadow !== 'none';
  });
  expect(visible, 'the focused control is marked').toBe(true);
}

/** What holds on every screen: one main heading, a name on every control, and nothing wider than the window. */
export async function checkScreen(page: Page) {
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(main(page)).toHaveCount(1);
  const problems = await page.evaluate(() => {
    const shown = (el: Element) => el.checkVisibility({ visibilityProperty: true });
    const text = (ids: string | null) => (ids ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join('');
    const nameless = [...document.querySelectorAll('input:not([type=hidden]), select, textarea, button, a[href], [role=img]')]
      .filter(shown)
      .filter((el) => {
        const labels = [...((el as HTMLInputElement).labels ?? [])].map((l) => l.textContent).join('');
        const own = el.matches('button, a') ? el.textContent : '';
        return !(el.getAttribute('aria-label') || text(el.getAttribute('aria-labelledby')) || labels || own)?.trim();
      })
      .map((el) => `no name: ${el.outerHTML.slice(0, 120)}`);
    const width = document.documentElement.clientWidth;
    const wide = [...document.querySelectorAll('body *')]
      .filter(shown)
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX))
      .map((el) => `scrolls sideways: ${el.outerHTML.slice(0, 120)}`);
    const page = document.documentElement.scrollWidth;
    return [...nameless, ...wide, ...(page > width ? [`the page is ${page} px wide in a window of ${width}`] : [])];
  });
  expect(problems).toEqual([]);
}
