import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'server/**/*.test.ts'],
    // Many tests run the real contract, which is slow on a busy machine.
    testTimeout: 60_000,
    // Node 26 brings a localStorage of its own, which hides the one of the tests.
    execArgv: ['--no-experimental-webstorage'],
  },
});
