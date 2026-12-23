import { defineConfig } from '@playwright/test';

// The server picks a free port and makes its own database, so runs in several worktrees do not meet.
export default defineConfig({
  testDir: 'tests/web',
  testMatch: '*.spec.ts', // *.test.ts is Vitest's
  fullyParallel: true,
  workers: '25%',
  timeout: 20_000,
  expect: { timeout: 5_000 },
  reporter: 'list',
  use: { trace: 'retain-on-failure', actionTimeout: 5_000, timezoneId: 'America/New_York', locale: 'en-US' },
  webServer: {
    command: 'node tests/web/server.ts',
    // The names become the variables PULSE_E2E_URL and PULSE_E2E_DB.
    wait: { stdout: /ready pulse_e2e_url=(?<pulse_e2e_url>\S+) pulse_e2e_db=(?<pulse_e2e_db>\S+) / },
    env: { NODE_ENV: 'test', PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64') }, // test-only key
    stderr: 'pipe',
    timeout: 60_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 }, // it drops its database
  },
});
