/**
 * The store outside Health: its card on Settings → Operators and its page #op/kurwadb/<profile>, on a store cluster
 * (healthy, degraded when the backup is too old) and embedded, light, dark and on a phone; Health's pollers line counts
 * never-run and stale ones apart; Help → Where data lives. The answers are sample data. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the pictures.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-store-record-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

/** GET /api/store/metrics of a core in the record mode on three replicas; `backupMin`: minutes since the last good backup. */
function metrics(backupMin: number, range = '24h') {
  const now = Date.now();
  // the history: a day's rhythm, one gap (core off for two hours), one hour with a conflict
  const n = range === '7d' ? 168 : 24, last = now - (now % 3_600_000);
  const at = Array.from({ length: n }, (_, i) => last - (n - 1 - i) * 3_600_000);
  const col = (f: (i: number) => number) => at.map((_, i) => (i === n - 9 || i === n - 8 ? null : f(i)));
  const wave = (i: number) => 1 + Math.sin(((i % 24) / 24) * 2 * Math.PI - 1.5);
  const series = { range, step: 'hour', at, since: at[0], ops: col((i) => Math.round(40 + 160 * wave(i))), txns: col((i) => Math.round(20 + 80 * wave(i))), avgMs: col((i) => 6 + 3 * wave(i + 5)), maxMs: col((i) => 20 + (i % 7) * 9),
    problems: col((i) => (i === n - 4 ? 1 : 0)), searches: col((i) => Math.round(12 * wave(i))), searchMs: col(() => 1.8), records: col((i) => 10_000 + i * 26) };
  // the daily backup's gate (backupGate): fresh up to 26 h, late up to 50 h, then bad
  const ok = backupMin <= 50 * 60, stale = ok && backupMin > 26 * 60, fresh = ok && !stale, H = 3_600_000;
  const why = `the last successful backup of the store cluster is ${Math.round(backupMin / 60)} h old (a daily backup is expected; ${stale ? 'a warning after 26 h' : 'bad after 50 h'})`;
  // the cluster as a profile's answer has it: its health only (RecordCluster), never the whole view or the engine's totals
  const cluster = { addrs: 3, reachable: 3, leader: 1, voters: [0, 1, 2], at: now - 2000, replicas: [0, 1, 2].map((id) => ({ addr: `kurwa-${id}.kurwa-peers:7700`, id, ok: true, lag: id === 2 ? 3 : 0 })), placement: { pods: 3, ready: 3, nodes: 1 }, client: { tls: true, token: true } };
  return {
    build: { version: 'test' }, workspace: 'acme',
    store: {
      mode: 'record', backend: 'kurwa', open: true, now, lease: { held: true, owner: 'core-1', fence: 12 },
      backup: { ok, at: now - backupMin * 60_000, lastOkAt: now - backupMin * 60_000, nextAt: now - backupMin * 60_000 + 24 * H, target: 'kurwa-cluster/20261227T120701Z', by: 1, periodMs: 24 * H, warnMs: 26 * H, badMs: 50 * H, ...(stale ? { stale } : {}), ...(fresh ? {} : { why }) },
      opened: { at: now - 30 * 60_000, ms: 2741, rows: 10629, fresh: false },
      txns: { count: 1303, ops: 2493, avgMs: 7.95, conflicts: 0, readBacks: 0, failures: 0 },
      tables: [{ name: 'audit', part: 'rows', rows: null, mode: 'index' }, { name: 'findings', part: 'rows', rows: 53, mode: 'cache' }, { name: 'versions', part: 'config', rows: 118, mode: 'cache' }],
      roundTrips: 9081, cluster, series, records: { audit: 8200, findings: 53, versions: 118 },
      status: fresh ? 'healthy' : 'degraded', why: fresh ? 'every part of the state is kept in the store' : why,
    },
  };
}

/** GET /api/pollers: 3 read fine, 1 failed, 1 stale (a 60 s intake last read 2 h ago), 2 never ran (a watch with nothing waiting, comments with no open ticket). */
function pollers() {
  const now = Date.now();
  const row = (id: string, last: { at: number; ok: boolean } | null, o: { everyMs?: number | null; why?: string | null } = {}) => ({
    id, name: id, service: 'gitea', kind: id.split(':')[0], unit: 'ticket', on: true, why: o.why ?? null, warn: false, everyMs: o.everyMs === undefined ? 60_000 : o.everyMs, every: null, link: null,
    last: last ? { ...last, read: 1, error: last.ok ? null : 'HTTP 500' } : null,
    today: { runs: 1, errors: 0, read: 1, byCode: 1, byModel: 0, tokens: 0, saved: 0 }, estimate: { perRun: 0, perItem: 0 }, recent: { medianMs: 10, timed: 1, lastErrorAt: null }, where: { at: 'inline' } });
  return {
    day: '2026-12-27', total: { byCode: 0, byModel: 0, tokens: 0, saved: 0 }, estimates: {}, waits: [], placement: { mode: 'inline', pods: [], groups: [] },
    history: { range: '24h', step: 'hour', at: [], total: { runs: [], errors: [], read: [], byCode: [], byModel: [], saved: [] }, components: {} },
    components: [
      row('intake:gitea:a', { at: now - 20_000, ok: true }), row('intake:gitea:b', { at: now - 20_000, ok: true }), row('source:alerts', { at: now - 60_000, ok: true }, { everyMs: null }),
      row('intake:gitea:c', { at: now - 30_000, ok: false }),
      row('intake:gitea:d', { at: now - 2 * 3_600_000, ok: true }),
      row('watch:http', null, { everyMs: null, why: 'nothing waits' }), row('comments:gitea:a', null, { why: 'no ticket of it is open' }),
      { ...row('intake:gitea:off', null), on: false, why: 'off' }],
  };
}

describe.runIf(!!PW)('the store card and page, the pollers line, Help', () => {
  it('the card and the page say how the store is, degraded when the backup is too old; pollers counted apart; Help says where data lives', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    let backupMin = 12;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/store/metrics*', (r) => r.fulfill({ json: metrics(backupMin, new URL(r.request().url()).searchParams.get('range') ?? '24h') }));
      await page.route((u) => u.pathname === '/api/pollers', (r) => r.fulfill({ json: pollers() }));
      // the person is signed in to a second profile too: the switcher may list it, the store's page never does
      const other: string[] = [];
      await page.route((u) => u.pathname.startsWith('/w/lab/'), (r) => { other.push(new URL(r.request().url()).pathname); return r.fulfill({ status: 500, json: { error: 'not to be asked' } }); });
      await page.route((u) => u.pathname === '/api/profiles', async (r) => { const res = await r.fetch(); const own = await res.json() as { name: string }[]; return r.fulfill({ json: [...own, { ...own[0], name: 'lab', title: 'Lab' }] }); });
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // Settings → Operators: the card is there, healthy, with replicas, leader and the backup
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=kurwadb] [data-kw-fact=replicas]');
      expect(await page.getAttribute('[data-op-tile=kurwadb]', 'data-health')).toBe('ok');
      expect(await page.textContent('[data-op-tile=kurwadb] [data-kw-fact=replicas]')).toBe('3/3 replicas');
      expect(await page.textContent('[data-op-tile=kurwadb] [data-kw-fact=leader]')).toBe('leader 1');
      expect(await page.textContent('[data-op-tile=kurwadb] [data-kw-fact=backup]')).toBe('daily backup 12m ago');
      expect(await page.getAttribute('[data-op-tile=kurwadb] [data-kw-fact=backup]', 'title')).toBe('next expected in 24h');
      expect(await page.textContent('[data-op-tile=kurwadb]')).toContain('store cluster');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'store-record-card.png'), fullPage: true });

      // its page: the cluster whole, the lease, the backup, the tables
      await page.goto(`${w.url}/#op/kurwadb/acme`);
      await page.waitForSelector('[data-kw-card=record]');
      expect(await page.locator('[data-kw-off]').count()).toBe(0);
      expect(await page.getAttribute('[data-kw-backend]', 'data-kw-backend')).toBe('cluster');
      expect(await page.textContent('[data-kw-backend]')).toContain('store cluster of 3 replicas: the data of dop core');
      expect(await page.getAttribute('[data-kw-status]', 'data-status')).toBe('healthy');
      expect(await page.textContent('[data-kw-status]')).toBe('Healthy');
      expect(await page.textContent('[data-kw-card=cluster] .od-sub')).toContain('The data of this profile is in the store cluster, in a namespace of its own');
      expect(await page.textContent('[data-kw-leader]')).toBe('Leaderreplica 1');
      expect(await page.$$eval('[data-kw-replica]', (xs) => xs.map((x) => x.textContent))).toEqual(['kurwa-0.kurwa-peers:77000in step', 'kurwa-1.kurwa-peers:77001in step', 'kurwa-2.kurwa-peers:77002catching up']);
      // profiles are isolated: no picker of other profiles, no count of the whole cluster, nothing asked of another profile
      expect(await page.locator('[data-op-dash=kurwadb] [aria-label=Profile], [data-kw-profile]').count()).toBe(0);
      expect(await page.textContent('[data-op-dash=kurwadb]')).not.toMatch(/\bLab\b|every profile|term \d|log index|Applied|Snapshot/);
      expect(await page.locator('[data-kw-card=engine]').count()).toBe(0);
      expect(await page.textContent('[data-kw-placement]')).toContain('3 of 3 replicas ready, on 1 node');
      expect(await page.getAttribute('[data-kw-rec-lease]', 'data-kw-rec-lease')).toBe('held');
      expect(await page.getAttribute('[data-kw-rec-backup]', 'data-kw-rec-backup')).toBe('ok');
      expect(await page.textContent('[data-kw-rec-backup]')).toContain('fresh daily backup · last good 12m ago · kurwa-cluster/20261227T120701Z · next expected in 24h');
      expect(await page.textContent('[data-op-dash=kurwadb] [data-tile="Last backup"]')).toContain('daily backup · next expected in 24h');
      expect(await page.locator('[data-kw-table]').count()).toBe(3);
      const tiles = await page.$$eval('[data-op-dash=kurwadb] [data-tile]', (xs) => xs.map((x) => x.getAttribute('data-tile')));
      expect(tiles).toEqual(['Replicas', 'Last backup', 'Writes', 'Conflicts / failed', 'Tables']);
      expect(await page.textContent('[data-op-dash=kurwadb]')).not.toMatch(/SQLite/);
      // the charts: four measures, the gap is no bar, exact numbers under the arrow keys; the largest table first
      expect(await page.$$eval('[data-kw-chart]', (xs) => xs.map((x) => `${x.getAttribute('data-kw-chart')} ${x.getAttribute('data-points')}`))).toEqual(['writes 22', 'time 22', 'searches 22', 'records 22']);
      expect(await page.locator('[data-kw-chart=writes] rect.b').count()).toBe(22);
      expect(await page.locator('[data-kw-chart=time] path.ln').count()).toBe(2);
      expect(await page.textContent('[data-kw-chart=writes] .kw-big')).toContain('1 conflict or failure');
      await page.focus('[data-kw-chart=writes] svg');
      expect(await page.textContent('[data-kw-tip=writes]')).toMatch(/^\d\d:\d\d \d+ changes in \d+ transactions$/);
      for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowLeft');
      expect(await page.textContent('[data-kw-tip=writes]')).toContain('not counted');
      expect(await page.getAttribute('[data-kw-table]', 'data-kw-table')).toBe('audit');
      expect(await page.textContent('[data-kw-table=audit]')).toContain('8,200');
      await page.click('[data-kw-range="7d"]');
      await page.waitForSelector('[data-kw-card=activity][data-range="7d"]');
      expect(page.url()).toContain('#op/kurwadb/acme?range=7d');
      expect(await page.getAttribute('[data-kw-chart=writes]', 'data-points')).toBe('166');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'store-record-page-7d.png'), fullPage: true });
      // another profile's page typed in the address opens this profile's, and asks nothing of the other
      await page.goto(`${w.url}/#op/kurwadb/lab?range=7d`);
      await page.waitForFunction(() => location.hash === '#op/kurwadb/acme?range=7d');
      await page.waitForSelector('[data-op-dash=kurwadb][data-source=acme] [data-kw-card=activity][data-range="7d"]');
      expect(other).toEqual([]);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.click('[data-kw-range="24h"]');
      await page.reload();
      await page.waitForSelector('[data-kw-card=activity][data-range="24h"]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'store-record-page-dark.png'), fullPage: true });
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'store-record-page.png'), fullPage: true });

      // one daily backup missed (30 h): late, degraded, amber; the reason on the page and on the card
      backupMin = 30 * 60;
      await page.reload();
      await page.waitForSelector('[data-kw-record=degraded]');
      expect(await page.textContent('[data-kw-record]')).toContain('30 h old (a daily backup is expected; a warning after 26 h)');
      expect(await page.textContent('[data-kw-status]')).toBe('Degraded');
      expect(await page.getAttribute('[data-kw-rec-backup]', 'data-kw-rec-backup')).toBe('late');
      expect(await page.getAttribute('[data-op-dash=kurwadb] [data-tile="Last backup"]', 'class')).toContain('warn');
      expect(await page.textContent('[data-kw-rec-backup]')).toContain('next was due 6h ago');
      // two missed (52 h): bad
      backupMin = 52 * 60;
      await page.reload();
      await page.waitForSelector('[data-kw-rec-backup=bad]');
      expect(await page.textContent('[data-kw-record]')).toContain('52 h old (a daily backup is expected; bad after 50 h)');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'store-record-page-stale.png'), fullPage: true });
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=kurwadb][data-health=warn]');

      // Health: the pollers line counts never-run and stale ones apart
      await page.goto(`${w.url}/#settings/infrastructure/health`);
      await page.waitForSelector('[data-health-pollers-line]');
      expect(await page.getAttribute('[data-health-pollers-line]', 'data-health-pollers-count')).toBe('fine 3 failed 1 stale 1 never 2');
      const line = await page.textContent('[data-health-pollers-line]');
      expect(line).toContain('Pollers: 7 on, 3 read fine last time, 1 failed last time, 1 stale, 2 never ran (2 of them have nothing to read now)');
      expect(line).not.toContain('all read fine');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'store-record-health.png'), fullPage: true });

      // Help → Where data lives
      await page.goto(`${w.url}/#help/data`);
      await page.waitForSelector('[data-help-section=data]');
      const help = await page.textContent('[data-help-section=data]');
      expect(help).toContain('is in one store: an embedded store in that folder, or a cluster of replicas');
      expect(help).not.toMatch(/SQLite|state\.db/);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);

  it('embedded: the card beside dop core with its buttons; the page; its link on Health; light, dark, 390 px', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      // the test core's own store: embedded, no backup folder
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        await page.goto(`${w.url}/#settings/infrastructure/operators`);
        await page.reload();
        await page.waitForSelector('[data-op-tile=kurwadb] .ob svg');
        expect((await page.$$eval('[data-op-tile]', (xs) => xs.map((x) => x.getAttribute('data-op-tile')))).slice(0, 2), theme).toEqual(['devops', 'kurwadb']);
        expect(await page.textContent('[data-op-tile=kurwadb]')).toContain('embedded store');
        expect(await page.textContent('[data-op-tile=kurwadb] [data-kw-fact=backup]')).toBe('no backup');
        expect(await page.getAttribute('[data-op-tile=kurwadb] [data-op-setbtn]', 'href')).toBe('#settings/infrastructure/health/store');
        await page.click('[data-op-tile=kurwadb] [data-op-dashctl]');
        await page.waitForSelector('[data-kw-card=record]');
        expect(page.url()).toContain('#op/kurwadb/acme');
        expect(await page.getAttribute('[data-kw-backend]', 'data-kw-backend')).toBe('embedded');
        expect(await page.locator('[data-kw-table]').count()).toBeGreaterThan(20);
        expect(await page.locator('[data-kw-card=cluster]').count()).toBe(0);
        // the test core's own history: real numbers of its first minutes
        expect(await page.locator('[data-kw-chart]').count()).toBe(4);
        expect(Number(await page.getAttribute('[data-kw-chart=writes]', 'data-points'))).toBeGreaterThan(0);
        expect(await page.getAttribute('[data-kw-card=engine]', 'data-scope')).toBe('profile');
        await page.setViewportSize({ width: 390, height: 844 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth), `${theme} 390 px`).toBeLessThanOrEqual(390);
        expect(await page.$$eval('[data-op-dash=kurwadb] [data-kw-card]', (xs) => xs.every((x) => x.getBoundingClientRect().right <= 391))).toBe(true);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `store-embedded-390-${theme}.png`), fullPage: true });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${w.url}/#settings/infrastructure/health/store`);
      await page.waitForSelector('[data-health-store=record]');
      expect(await page.getAttribute('[data-health-store=record] [data-kw-page]', 'href')).toBe('#op/kurwadb/acme');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
