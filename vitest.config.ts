import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    env: { PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64') }, // test-only key
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
