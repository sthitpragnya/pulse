import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    env: { PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64') }, // test-only key
    // Dropping a test database waits for a disk checkpoint, and parallel suites queue for it (R38).
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
