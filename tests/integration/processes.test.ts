// The two programs themselves, started as they are in production.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sealCredentials } from '../../src/connectors/registry.ts';
import { serve } from '../connectors/harness.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { createOrg, insert } from '../helpers/seed.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
const running = new Set<ChildProcess>();
afterEach(async () => {
  // Awaited, so that the port is free again for the next test.
  await Promise.all([...running].map((child) => new Promise((resolve) => child.once('exit', resolve).kill('SIGKILL'))));
});
afterAll(() => t?.drop());

function start(file: string, env: Record<string, string>) {
  // Only these variables: nothing of the developer's own settings.
  const child = spawn(process.execPath, [new URL(`../../src/${file}`, import.meta.url).pathname], {
    env: { PATH: process.env.PATH!, DATABASE_URL: t.appUrl, PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY!, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
  const exited = new Promise<number | string | null>((resolve) =>
    child.on('exit', (code, signal) => {
      running.delete(child);
      resolve(code ?? signal);
    }),
  );
  /** How it ended, or 'still running'. */
  const exit = (ms: number) => Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still running'), ms))]);
  return { child, exit, output: () => output };
}

describe('the worker', () => {
  const env = { NODE_ENV: 'test', PULSE_ALLOW_PRIVATE_HOSTS: '127.0.0.1' };

  /** A metric whose source is due now, at a tool on this machine that answers after `delay`. */
  async function due(delay = 0) {
    const tool = await serve((_, res) => void setTimeout(() => res.end('{"value": 42}'), delay));
    const { org } = await createOrg(t.db, `Worker ${randomUUID()}`, `worker-${randomUUID()}@a.test`);
    const [metricId, connectionId] = [randomUUID(), randomUUID()];
    const run = <T>(sql: string, params: unknown[] = []) => t.db.asOrg(org, (tx) => tx.query<T>(sql, params));
    await t.db.asOrg(org, async (tx) => {
      await insert(tx, 'metrics', { id: metricId, org_id: org, slug: 'live', name: 'Live', unit: 'count', grain: 'instant', rollup: 'last', time_zone: 'UTC' });
      await insert(tx, 'connections', { id: connectionId, org_id: org, kind: 'generic', name: 'Tool', credentials_encrypted: sealCredentials(org, connectionId, {}) });
      const config = { method: 'GET', url: tool.url(), headers: [], valuePath: 'value', combine: 'last' };
      await insert(tx, 'metric_sources', { org_id: org, metric_id: metricId, connection_id: connectionId, config, cadence_seconds: 3600 });
    });
    return {
      tool,
      points: () => run<{ value: number }>('SELECT value FROM datapoints WHERE metric_id = $1', [metricId]),
      again: () => run('UPDATE metric_sources SET next_run_at = now() WHERE metric_id = $1', [metricId]),
    };
  }

  it('starts at once, looks again every 15 seconds, and ends on SIGTERM', async () => {
    const source = await due();
    const worker = start('worker/main.ts', env);
    try {
      await vi.waitFor(async () => expect(await source.points(), worker.output()).toMatchObject([{ value: 42 }]), { timeout: 12_000, interval: 100 });
      await source.again();
      await vi.waitFor(() => expect(source.tool.hits).toHaveLength(2), { timeout: 22_000, interval: 100 });
      worker.child.kill('SIGTERM');
      expect(await worker.exit(10_000)).toBe(0);
    } finally {
      await source.tool.close();
    }
  });

  it('keeps the result of a fetch that runs when SIGTERM comes', async () => {
    const source = await due(2000);
    const worker = start('worker/main.ts', env);
    try {
      await vi.waitFor(() => expect(source.tool.hits, worker.output()).toHaveLength(1), { timeout: 12_000, interval: 50 });
      worker.child.kill('SIGTERM');
      expect(await worker.exit(20_000)).toBe(0);
      expect(await source.points()).toMatchObject([{ value: 42 }]);
    } finally {
      await source.tool.close();
    }
  });
});

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.on('connect', () => (socket.destroy(), resolve(true)));
    socket.on('error', () => resolve(false));
  });

describe('the web server', () => {
  it('refuses to start in production without a mailer, and says so', async () => {
    const web = start('server/main.ts', { NODE_ENV: 'production', PULSE_BASE_URL: 'https://pulse.example.com' });
    const code = await web.exit(8000);
    expect(web.output()).toMatch(/mail/i);
    expect(web.output()).not.toContain('web listening');
    expect(code).toBeTypeOf('number');
    expect(code).not.toBe(0);
  });

  it('starts with the real parts, and ends on SIGTERM', async (ctx) => {
    if (await listening(3100)) ctx.skip('port 3100 is in use on this machine');
    const web = start('server/main.ts', { NODE_ENV: 'test' });
    await vi.waitFor(() => expect(web.output()).toContain('web listening'), { timeout: 10_000 });
    const res = await fetch('http://127.0.0.1:3100/api/home', { headers: { connection: 'close' } });
    expect(res.status).toBe(401); // 500 from a stub
    web.child.kill('SIGTERM');
    expect(await web.exit(10_000)).toBe(0);
  });
});
