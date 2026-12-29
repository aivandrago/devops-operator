import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    // no test server asks the real release server whether a new dop is out (the update tests give their own feed)
    env: { DOP_UPDATE_CHECK: 'off' },
  },
});
