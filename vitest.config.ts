import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    // the store module the tests run on
    globalSetup: ['hack/vitest-store.mjs'],
    // no test server asks the real release server whether a new dop is out (the update tests give their own feed)
    // a core or command a test starts keeps its state in the embedded store, as a new install does
    env: { DOP_UPDATE_CHECK: 'off', DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept' },
  },
});
