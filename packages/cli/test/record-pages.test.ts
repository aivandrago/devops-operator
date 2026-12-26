import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { threeReplicas } from '../../state/test/cluster-procs.js';

// The read budget of the dashboard's pages in the record mode on a store cluster (ADR 0001 §2.3): a page loaded again
// answers from what the one writer keeps in memory, so it costs (almost) no round trip to the cluster. The script
// seeds a profile, serves it and loads each page 30 times; --budget fails it when a page needs more calls than that.
const BIN = process.env.DOP_TEST_KURWA_SERVER;
const ADDON = process.env.DOP_KURWA_ADDON;
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'page-bench.mjs');

describe.skipIf(!BIN || !ADDON)('the pages on the store cluster', () => {
  it('inbox, tasks, fleet, knowledge, review, sources, work, health: at most 2 round trips each once loaded', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const r = spawnSync(process.execPath, [SCRIPT, '--budget', '2'], {
        encoding: 'utf8', timeout: 120_000,
        env: { ...process.env, DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_STORE_RECORD_NO_BACKUP: 'accept', NODE_NO_WARNINGS: '1' },
      });
      const pages = r.stdout.split('\n').filter((l) => l.startsWith('{"mode"')).map((l) => JSON.parse(l) as { page: string; status: number; roundTrips: number; p50: number });
      process.stderr.write(`${pages.map((p) => `${p.page} ${p.status} ${p.roundTrips} calls p50 ${p.p50} ms`).join('\n')}\n`);
      expect(pages.length, r.stderr).toBe(8);
      for (const p of pages) {
        expect(p.status, p.page).toBe(200);
        expect(p.roundTrips, p.page).toBeLessThanOrEqual(2);
      }
      expect(r.status, r.stderr).toBe(0);
    } finally { await cl.stop(); }
  }, 180_000);
});
