// Fills an empty development database with an invented organization, to look at the screens with. People, access and
// metrics are made through the routes, as an admin makes them; only the values are written straight to the tables.
import { randomUUID } from 'node:crypto';
import { isDev, loadEnv } from '../src/lib/env.ts';
import { instant, wall } from '../src/metrics/periods.ts';
import { rollUp } from '../src/metrics/rollups.ts';
import { evaluateRules } from '../src/pipeline/rules.ts';
import { createApp } from '../src/server/app.ts';
import { buildDeps } from '../src/server/deps.ts';

if (!isDev(process.env.NODE_ENV)) throw new Error('The demo data is for development only: NODE_ENV must be development');
const env = loadEnv();
const mails: string[] = [];
const deps = buildDeps(
  { ...env, devLogin: true, proxyHops: 1 }, // for this script's own requests, which come from no socket
  { mailer: { send: async (_to, _subject, text) => void mails.push(text) } },
);
const { db } = deps;
const app = createApp(deps);

const ZONE = 'Europe/London';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAYS = 62; // so that a month can be compared with the one before
const now = new Date();

async function call(cookie: string, method: string, path: string, body?: object): Promise<any> {
  const res = await app.request(path, {
    method,
    headers: { cookie, 'x-forwarded-for': '127.0.0.1', 'content-type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  return res.json();
}
async function signIn(email: string): Promise<string> {
  const res = await app.request(`/auth/dev?email=${encodeURIComponent(email)}`);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

async function seed() {
  if ((await db.asPlatform((tx) => tx.query('SELECT id FROM orgs LIMIT 1'))).length) {
    throw new Error('This database already holds an organization. The demo data needs an empty one.');
  }
  const ADMIN = 'mara@fernhill.test';
  const org = await db.asPlatform(async (tx) => {
    const [account] = await tx.query<{ id: string }>(
      `INSERT INTO accounts (email, name, email_verified_at) VALUES ($1, 'Mara Lindqvist', now()) RETURNING id`,
      [ADMIN],
    );
    const [admin] = await tx.query<{ id: string }>('SELECT app.create_org($1, $2, $3) AS id', ['Fernhill Bikes', account!.id, ZONE]);
    return (await tx.query<{ org: string }>('SELECT org_id AS org FROM persons WHERE id = $1', [admin!.id]))[0]!.org;
  });
  const cookie = await signIn(ADMIN);
  const admin = (method: string, path: string, body: object) => call(cookie, method, `/api/admin/${path}`, body);

  const invite = async (email: string) => (await admin('POST', 'people', { email })).person.id as string;
  async function join(email: string, name: string) {
    const id = await invite(email);
    const token = decodeURIComponent(/#token=(\S+)/.exec(mails.at(-1)!)![1]!);
    await call('', 'POST', '/auth/accept-invite', { token, name, password: randomUUID() });
    return id;
  }
  const tomas = await join('tomas@fernhill.test', 'Tomas Okafor');
  const ines = await join('ines@fernhill.test', 'Ines Moreau');
  const viktor = await join('viktor@fernhill.test', 'Viktor Hale');
  await invite('oskar@fernhill.test');
  await invite('leila@fernhill.test');

  const group = async (name: string, memberIds: string[]) => {
    const { id } = (await admin('POST', 'groups', { name })).group;
    await admin('PATCH', `groups/${id}`, { memberIds });
    return id as string;
  };
  const engineering = await group('Engineering', [tomas]);
  const product = await group('Product', [tomas, ines]);

  const label = async (name: string, restricted = false) => (await admin('POST', 'labels', { name, restricted })).label.id as string;
  const [company, reliability, finance] = [await label('Company'), await label('Reliability'), await label('Finance', true)];
  // To groups, not to everyone, so that the admin sees no value.
  const grant = (groupId: string, labelId: string) => admin('POST', 'grants', { who: { kind: 'group', groupId }, what: { labelId }, level: 1 });
  await grant(product, company);
  await grant(engineering, reliability);

  const { connection } = await admin('POST', 'connections', { kind: 'generic', name: 'Shop reports', credentials: { token: 'invented' } });

  type Demo = { input: object; base: number; growth: number; decimals?: number; owner: string; labelId: string; wave: number };
  const demos: Demo[] = [
    { input: { name: 'Sign-ups', description: 'New accounts in the shop.', unit: 'count', grain: 'day', rollup: 'sum', synonyms: ['registrations'], rules: [{ kind: 'threshold', op: '<', threshold: 60, forMinutes: 0 }] }, base: 140, growth: 0.35, wave: 0.3, owner: tomas, labelId: company },
    { input: { name: 'Orders', description: 'Paid orders, without returns.', unit: 'count', grain: 'day', rollup: 'sum' }, base: 86, growth: 0.2, wave: 0.35, owner: tomas, labelId: company },
    { input: { name: 'Checkout conversion', description: 'Visits to the checkout that end in an order.', unit: 'percent', grain: 'day', rollup: 'avg' }, base: 0.41, growth: -0.08, decimals: 4, wave: 0.08, owner: tomas, labelId: company },
    { input: { name: 'API response time', description: 'Median time to answer, as the monitor sees it.', unit: 'ms', grain: 'instant', rollup: 'avg', synonyms: ['latency'], rules: [{ kind: 'threshold', op: '>', threshold: 400, forMinutes: 60 }] }, base: 180, growth: 0.05, wave: 0.25, owner: tomas, labelId: reliability },
    { input: { name: 'Monthly recurring revenue', description: 'Service plans, billed monthly.', unit: 'currency:GBP', grain: 'instant', rollup: 'last', synonyms: ['MRR'] }, base: 48_200, growth: 0.12, wave: 0.004, owner: viktor, labelId: finance },
  ];
  const ids: string[] = [];
  for (const [n, { input, base, growth, decimals = 0, wave, owner, labelId }] of demos.entries()) {
    const { grain } = input as { grain: string };
    const { id } = (
      await admin('POST', 'metrics', {
        ...input, connectionId: connection.id, cadenceSeconds: 3600, timeZone: ZONE, labelIds: [labelId], ownerIds: [owner],
        config: { method: 'GET', url: `https://reports.fernhill.test/${n}`, headers: [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }], valuePath: 'value', timestampPath: 'at', combine: 'last' },
      })
    ).metric;
    ids.push(id);

    const step = grain === 'instant' ? HOUR : DAY;
    // Whole hours, or midnights, of the metric's zone.
    const last = Math.floor(wall(now.getTime(), ZONE) / step) * step;
    const points = Array.from({ length: (DAYS * DAY) / step }, (_, back) => {
      const reading = last - back * step;
      const age = (back * step) / (DAYS * DAY);
      const rhythm = step === HOUR ? Math.sin(((reading % DAY) / DAY - 0.3) * 2 * Math.PI) : [0, 6].includes(new Date(reading).getUTCDay()) ? -1 : 0.3;
      const noise = Math.sin(back * 12.9898 + n * 78.233); // the same on every run
      let value = base * (1 + growth * (0.5 - age)) * (1 + wave * (0.7 * rhythm + 0.3 * noise));
      if (step === DAY && back === 0 && decimals === 0) value *= (wall(now.getTime(), ZONE) - reading) / DAY; // today so far
      if (n === 3 && back < 3) value = 610 + 25 * noise; // slow for the last hours, so that its alert fires
      return { ts: new Date(instant(reading, ZONE)), value: Number(value.toFixed(decimals)) };
    });
    await db.asOrg(org, async (tx) => {
      await tx.query(
        `INSERT INTO datapoints (org_id, metric_id, ts, value)
         SELECT app.current_org(), $1, p.ts, p.value FROM unnest($2::timestamptz[], $3::float8[]) p(ts, value)
         ON CONFLICT DO NOTHING`, // the hour a clock change repeats
        [id, points.map((p) => p.ts), points.map((p) => p.value)],
      );
      await rollUp(tx, id, points.map((p) => p.ts), now);
      // No next run: there is no such tool to read.
      await tx.query('UPDATE metric_sources SET next_run_at = NULL, last_success_at = $2 WHERE metric_id = $1', [id, now]);
      await evaluateRules(tx, id, now);
    });
  }
  // The first fails its test, as there is no such tool either.
  await db.asOrg(org, (tx) => tx.query(`UPDATE connections SET status = 'connected', status_reason = NULL`));

  const viewer = await signIn('ines@fernhill.test');
  for (const id of ids.slice(0, 3)) await call(viewer, 'PUT', `/api/metrics/${id}/follow`, {});

  const link = (email: string, what: string) => `  ${env.baseUrl}/auth/dev?email=${email}   ${what}`;
  console.log(
    [
      'Fernhill Bikes is ready. With PULSE_DEV_LOGIN=1 set and the app running, open one of these to sign in:',
      link(ADMIN, 'admin, sees no values'),
      link('tomas@fernhill.test', 'owner, with a firing alert'),
      link('ines@fernhill.test', 'viewer, follows three metrics'),
      link('viktor@fernhill.test', 'owner of the restricted metric'),
    ].join('\n'),
  );
}

try {
  await seed();
} finally {
  await db.close();
}
