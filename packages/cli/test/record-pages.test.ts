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

// Inbox → Findings with 2,000 open findings (owner 2026-12-30: its sub-tabs were slow): every endpoint it reads is a
// read of what the writer keeps, and the counts of the sub-tabs stay small (not every list to count it).
const FSCRIPT = join(import.meta.dirname, '..', 'scripts', 'findings-bench.mjs');
describe.skipIf(!BIN || !ADDON)('Inbox → Findings on the store cluster', () => {
  it('2,000 findings: at most 2 round trips per endpoint once loaded; the counts and the Inbox\'s top problems under 4 KB', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const r = spawnSync(process.execPath, [FSCRIPT, '--findings', '2000', '--budget', '2', '--kb', '4'], {
        encoding: 'utf8', timeout: 240_000,
        env: { ...process.env, DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_STORE_RECORD_NO_BACKUP: 'accept', NODE_NO_WARNINGS: '1' },
      });
      const pages = r.stdout.split('\n').filter((l) => l.startsWith('{"mode"')).map((l) => JSON.parse(l) as { page: string; status: number; roundTrips: number; p50: number; kb: number });
      process.stderr.write(`${pages.map((p) => `${p.page} ${p.status} ${p.roundTrips} calls p50 ${p.p50} ms ${p.kb} KB`).join('\n')}\n`);
      expect(pages.length, r.stderr).toBe(9);
      for (const p of pages) {
        expect(p.status, p.page).toBe(200);
        expect(p.roundTrips, p.page).toBeLessThanOrEqual(2);
      }
      expect(r.status, r.stderr).toBe(0);
    } finally { await cl.stop(); }
  }, 300_000);
});

// The Inbox's first open on a profile sized like a live one (owner 2026-12-30: /api/tasks was 490 KB and both it and
// /api/inbox took 0.6-1.9 s, the small reads waiting behind them): once loaded each read costs at most a few round
// trips, the Inbox and the task list answer fast and small, and the event loop is never held long.
const ISCRIPT = join(import.meta.dirname, '..', 'scripts', 'inbox-bench.mjs');
describe.skipIf(!BIN || !ADDON)('Inbox first open on the store cluster', () => {
  it('77 tasks: the Inbox and the task list need at most 4 round trips once loaded, answer under 150 ms and 100 KB; the loop is never held 100 ms', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const r = spawnSync(process.execPath, [ISCRIPT, '--tasks', '77', '--budget', '4', '--ms', '150', '--kb', '100', '--block', '100'], {
        encoding: 'utf8', timeout: 240_000,
        env: { ...process.env, DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_STORE_RECORD_NO_BACKUP: 'accept', NODE_NO_WARNINGS: '1' },
      });
      const lines = r.stdout.split('\n').filter((l) => l.startsWith('{"mode"')).map((l) => JSON.parse(l) as { page: string; status: number; roundTrips: number; p50: number; kb: number; maxBlockMs?: number; firstOpenMs?: number });
      process.stderr.write(process.env.DOP_BENCH_TRACE ? r.stdout : `${lines.map((p) => JSON.stringify(p)).join('\n')}\n`);
      const pages = lines.filter((p) => p.page !== 'loop');
      expect(pages.length, r.stderr).toBe(6);
      for (const p of pages) expect(p.status, p.page).toBe(200);
      expect(r.status, r.stdout + r.stderr).toBe(0);
    } finally { await cl.stop(); }
  }, 300_000);
});

// Every page's reads on a profile sized like a live one (owner 2026-12-30): the pollers'
// rings (34 round trips per /api/pollers, /api/services, /api/repositories), a task's page (20), on call and the
// production bell (9 each), the chat and the knowledge pages read the audit one kind at a time. Once loaded, each
// endpoint the dashboard reads costs at most 3 round trips.
const USCRIPT = join(import.meta.dirname, '..', 'scripts', 'ui-bench.mjs');
describe.skipIf(!BIN || !ADDON)('every dashboard endpoint on the store cluster', () => {
  it('a live-sized profile: at most 3 round trips per endpoint once loaded', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const r = spawnSync(process.execPath, [USCRIPT, '--api', '--budget', '3'], {
        encoding: 'utf8', timeout: 240_000,
        env: { ...process.env, DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_STORE_RECORD_NO_BACKUP: 'accept', NODE_NO_WARNINGS: '1' },
      });
      const lines = r.stdout.split('\n').filter((l) => l.startsWith('{"mode"')).map((l) => JSON.parse(l) as { page: string; status: number; roundTrips: number; p50: number; kb: number });
      process.stderr.write(`${lines.filter((p) => p.roundTrips).map((p) => `${p.page} ${p.status} ${p.roundTrips} calls p50 ${p.p50} ms ${p.kb} KB`).join('\n')}\n`);
      expect(lines.length, r.stderr).toBeGreaterThan(60);
      for (const p of lines) {
        expect(p.status, p.page).toBe(200);
        expect(p.roundTrips, p.page).toBeLessThanOrEqual(3);
      }
      expect(r.status, r.stdout + r.stderr).toBe(0);
    } finally { await cl.stop(); }
  }, 300_000);
});
