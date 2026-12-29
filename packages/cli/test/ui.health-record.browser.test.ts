/**
 * Settings → Health & build in the record mode on a store cluster (DOP_STORE=kurwa): the store block shows the cluster
 * (replicas, leader, voters, lag, on how many nodes, TLS), the newest backup and turns red when it is too old; the drift
 * drawer says the resources are saved in the store (no config.db in the record mode). The health and drift answers are
 * sample data (the test core runs on SQLite). Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir>
 * writes health-record-dark.png, health-record-stale.png.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-health-record-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

/** /api/health of a core in the record mode on three replicas; `backupMin`: minutes since the last good backup. */
function health(backupMin: number) {
  const now = Date.now();
  // the daily backup's gate (backupGate): fresh up to 26 h, late up to 50 h, then bad
  const ok = backupMin <= 50 * 60, stale = ok && backupMin > 26 * 60, H = 3_600_000;
  const why = `the last successful backup of the store cluster is ${Math.round(backupMin / 60)} h old (a daily backup is expected; ${stale ? 'a warning after 26 h' : 'bad after 50 h'})`;
  const rep = (id: number) => ({ addr: `kurwa-${id}.kurwa-peers:7700`, id, ok: true, lag: id === 2 ? 3 : 0 });
  return {
    build: { version: '1.5.0', commit: 'abcdef0', date: '2026-12-27' },
    store: {
      mode: 'record', backend: 'kurwa', open: true, lease: { held: true, owner: 'core-1', fence: 12 },
      backup: { ok, at: now - backupMin * 60_000, lastOkAt: now - backupMin * 60_000, nextAt: now - backupMin * 60_000 + 24 * H, target: 'kurwa-cluster/20261227T120701Z', by: 1, periodMs: 24 * H, warnMs: 26 * H, badMs: 50 * H, ...(stale ? { stale } : {}), ...(ok && !stale ? {} : { why }) },
      opened: { at: now - 30 * 60_000, ms: 2741, rows: 10629, fresh: false },
      txns: { count: 1303, ops: 2493, avgMs: 7.95, conflicts: 0, readBacks: 0, failures: 0 },
      tables: [{ name: 'audit', part: 'rows', rows: null, mode: 'index' }, { name: 'findings', part: 'rows', rows: 53, mode: 'cache' }, { name: 'versions', part: 'config', rows: 118, mode: 'cache' }],
      roundTrips: 9081, auditChain: true,
      cluster: { addrs: 3, reachable: 3, leader: 1, voters: [0, 1, 2], at: now - 2000, replicas: [rep(0), rep(1), rep(2)], placement: { pods: 3, ready: 3, nodes: 1 }, client: { tls: true, token: true } },
    },
  };
}

describe.runIf(!!PW)('Settings → Health & build: the record mode on a store cluster', () => {
  it('cluster row, the newest backup, red when the backup is too old; the drift drawer names the store, not config.db', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    let backupMin = 12;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', colorScheme: 'dark' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/health', (r) => r.fulfill({ json: health(backupMin) }));
      await page.route('**/api/config/drift', (r) => r.fulfill({ json: { storeMode: true, differs: ['Policy/default'], newInFolder: [] } }));
      await page.addInitScript(() => localStorage.setItem('dop-theme', 'dark'));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#settings/infrastructure/health`);
      await page.waitForSelector('[data-health-store=record]');
      expect(await page.getAttribute('[data-store-cluster]', 'data-store-cluster')).toBe('ok');
      const cl = await page.textContent('[data-store-cluster]');
      expect(cl).toContain('3 of 3 replicas');
      expect(cl).toContain('leader 1');
      expect(cl).toContain('voters 0, 1, 2');
      expect(cl).toContain('lag 0: 0, 1: 0, 2: 3');
      expect(cl).toContain('on 1 node (one node: no protection from losing it)');
      expect(cl).toContain('mutual TLS + token');
      expect(await page.getAttribute('[data-store-backup]', 'data-store-backup')).toBe('ok');
      expect(await page.textContent('[data-store-backup]')).toContain('daily backup · last good 12m ago · kurwa-cluster/20261227T120701Z · next expected in 24h');
      expect(await page.getAttribute('[data-store-record]', 'data-store-record')).toBe('ok');
      expect(await page.textContent('[data-health-store=record]')).not.toMatch(/SQLite still|beside SQLite|state\.db/);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'health-record-dark.png'), fullPage: true });

      // two hours is fresh for a daily backup
      backupMin = 120;
      await page.reload();
      await page.waitForSelector('[data-store-backup=ok]');
      expect(await page.textContent('[data-store-backup]')).toContain('next expected in 22h');

      // one daily backup missed (30 h): late, the block amber, still writing; it says why and when the next was due
      backupMin = 30 * 60;
      await page.reload();
      await page.waitForSelector('[data-store-backup=late]');
      const late = (await page.textContent('[data-store-backup]'))!;
      expect(late).toContain('late daily backup · last good 1d ago');
      expect(late).toContain('next was due 6h ago');
      expect(late).toContain('30 h old (a daily backup is expected; a warning after 26 h)');
      expect(await page.getAttribute('[data-blk=store]', 'data-tone')).toBe('amber');
      expect(await page.getAttribute('[data-store-record]', 'data-store-record')).toBe('ok');

      // two missed (52 h): the block turns red and says why
      backupMin = 52 * 60;
      await page.reload();
      await page.waitForSelector('[data-store-backup=bad]');
      expect(await page.textContent('[data-store-backup]')).toContain('52 h old (a daily backup is expected; bad after 50 h)');
      expect(await page.getAttribute('[data-store-record]', 'data-store-record')).toBe('bad');
      expect(await page.getAttribute('[data-blk=store]', 'data-tone')).toBe('rose');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'health-record-stale.png'), fullPage: true });

      // the drift drawer: the record keeps the resources in the store
      await page.goto(`${w.url}/#settings/infrastructure/health/drift`);
      await page.waitForSelector('[data-drift-drawer] [data-drift-item="Policy/default"]');
      const dd = await page.textContent('[data-drift-drawer]');
      expect(dd).toContain('saved in the store');
      expect(dd).toContain('the record mode: no config.db');
      expect(dd).not.toContain('saved here (config.db)');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
