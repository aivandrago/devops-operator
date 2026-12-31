/**
 * Settings → Infrastructure → Operators grouped by cluster (owner 2026-12-30): one Ward and one FinOps source each read two clusters, the one dop runs in (in-cluster) and
 * a second one through its DOP Cluster Agent, and both clusters run their own controller. Grouped by cluster the page
 * drew the same source-wide tile under each cluster, so it looked like a duplicate. Now there is exactly one tile per
 * operator kind per cluster, scoped to that cluster (its objects, its controller) and saying where it is read from;
 * two sources of one kind that read the same cluster merge into one tile there that names both. Ungrouped, a source
 * is one tile that names its clusters. With DOP_SHOTS=<dir> it writes operators-by-cluster-1440-haze.png. Runs only
 * with DOP_PLAYWRIGHT=<path to playwright-core>.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-opc-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
type Sum = Record<string, unknown>;
type Cl = { name: string; own: boolean; ok: boolean; at: number; crs: number; controller: string | null };
const cl = (name: string, own: boolean, crs: number, controller: string | null): Cl => ({ name, own, ok: true, at: now - 60_000, crs, controller });
const op = (source: string, type: string, title: string, clusters: Cl[], o: Sum = {}): Sum => ({
  source, type, title, enabled: true, health: 'ok', why: `read ${clusters.reduce((n, c) => n + c.crs, 0)} objects, 0 findings`, version: null, latest: null, update: false, clusters,
  crs: { total: clusters.reduce((n, c) => n + c.crs, 0), byKind: {}, list: [] }, controller: { seen: clusters.some((c) => c.controller), workloads: [], pods: [], restarts: 0 },
  resources: { cpu: null, memory: null, why: 'not collected' }, lastAt: now - 120_000, perHour: Array(24).fill(0), events24h: 0, warnings24h: 0, events: [], alerts: { firing: null, open: 0 },
  page: `#op/${type}/${source}`, docs: null, ...o });
// the shape the live profile sends: ward and finops read the cluster dop runs in and a second one through its agent
const LIVE = [
  op('alert-cluster', 'alert', 'Alert Operator', [cl('dop', true, 5, null)], { alerts: { firing: null, open: 2 } }),
  op('skt-cluster', 'skt', 'SKT Operator', [cl('dop', true, 2, null)]),
  op('servers', 'skt', 'SKT Operator', []),
  op('infra-alerts', 'alertmanager', 'Alertmanager', []),
  op('finops-cluster', 'finops', 'FinOps Operator', [cl('dop', true, 3, null), cl('dop-workers', false, 3, 'ready')], { alerts: { firing: null, open: 1 } }),
  op('ward-cluster', 'ward', 'Ward Operator', [cl('dop', true, 51, null), cl('dop-workers', false, 22, 'ready')], { alerts: { firing: null, open: 12 } }),
];
const src = (ops: Sum[]) => ops.map((o) => ({ kind: 'Source', name: String(o.source), type: String(o.type), enabled: true, shared: false, waiting: [] }));

/** Per group: the operator kinds of its tiles, and the cluster each tile says it is scoped to. */
const groups = `(() => Object.fromEntries([...document.querySelectorAll('[data-op-g]')].map((g) => [g.getAttribute('data-op-g'),
  [...g.querySelectorAll('[data-op-tile]')].map((t) => ({ key: t.getAttribute('data-op-tile'), type: t.getAttribute('data-op-type'), cluster: t.getAttribute('data-op-cluster'),
    via: t.querySelector('[data-op-via]')?.getAttribute('data-op-via') ?? null, crs: t.querySelector('[data-op-crs]')?.getAttribute('data-op-crs') ?? null,
    from: t.querySelector('[data-op-from]')?.getAttribute('data-op-from') ?? null }))])))()`;
type T = { key: string; type: string; cluster: string | null; via: string | null; crs: string | null; from: string | null };

describe.runIf(!!PW)('Settings → Infrastructure → Operators: one tile per operator per cluster', () => {
  it('grouped by cluster, a source read in two clusters is one scoped tile in each; one kind twice in a cluster merges', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      let ops = LIVE;
      await page.route('**/api/operators/summary', (r) => r.fulfill({ json: { at: now, own: 'dop', operators: ops } }));
      await page.route('**/api/fleet', async (r) => { const resp = await r.fetch(); const j = await resp.json(); j.operators = [...j.operators.filter((o: { kind: string }) => o.kind !== 'Source'), ...src(ops)]; await r.fulfill({ response: resp, json: j }); });
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); localStorage.setItem('dop-ops-group', 'cluster'); });
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.reload();
      await page.waitForSelector('[data-op-g="dop-workers"] [data-op-tile]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'operators-by-cluster-1440-haze.png'), fullPage: true });

      const g = await page.evaluate(groups) as Record<string, T[]>;
      // the pin: in every cluster group no operator kind twice
      for (const [name, tiles] of Object.entries(g)) expect(new Set(tiles.map((t) => t.type)).size, `${name}: ${tiles.map((t) => t.key).join(', ')}`).toBe(tiles.length);
      expect(g['dop-workers']!.map((t) => t.key).sort()).toEqual(['finops-cluster', 'ward-cluster']);
      // each tile is scoped to its cluster: its own objects and where dop reads it from
      const ward = (c: string) => g[c]!.find((t) => t.type === 'ward')!;
      expect(ward('dop')).toMatchObject({ cluster: 'dop', via: 'in-cluster', crs: '51' });
      expect(ward('dop-workers')).toMatchObject({ cluster: 'dop-workers', via: 'DOP Cluster Agent', crs: '22' });
      expect((await page.textContent('[data-op-g="dop-workers"] [data-op-tile="ward-cluster"] [data-op-via]'))!.trim()).toBe('on dop-workers · DOP Cluster Agent');
      expect((await page.textContent('[data-op-g="dop-workers"] [data-op-tile="ward-cluster"] .opt-why'))!.trim()).toBe('read 22 objects · controller ready');
      // its tile still opens the one source's details
      await page.click('[data-op-g="dop-workers"] [data-op-open="ward-cluster"]');
      await page.waitForSelector('[data-op-drawer].open');
      await page.keyboard.press('Escape');

      // a second Ward source that reads dop-workers too: still one Ward tile there, naming both sources
      ops = [...LIVE, op('ward-agent', 'ward', 'Ward Operator', [cl('dop-workers', false, 22, 'notready')], { health: 'warn', why: 'controller not ready' })];
      await page.reload();
      await page.waitForSelector('[data-op-g="dop-workers"] [data-op-from]');
      const g2 = await page.evaluate(groups) as Record<string, T[]>;
      for (const [name, tiles] of Object.entries(g2)) expect(new Set(tiles.map((t) => t.type)).size, `${name}: ${tiles.map((t) => t.key).join(', ')}`).toBe(tiles.length);
      expect(g2['dop-workers']!.filter((t) => t.type === 'ward')).toEqual([{ key: 'ward-cluster', type: 'ward', cluster: 'dop-workers', via: 'DOP Cluster Agent', crs: '22', from: 'ward-cluster,ward-agent' }]);
      expect(await page.getAttribute('[data-op-g="dop-workers"] [data-op-tile="ward-cluster"]', 'data-health')).toBe('warn');
      expect(g2.dop!.filter((t) => t.type === 'ward').map((t) => t.key)).toEqual(['ward-cluster']);

      // ungrouped: a source is one tile that names both clusters
      ops = LIVE;
      await page.click('[data-op-groupby=none]');
      await page.reload();
      await page.waitForSelector('[data-op-tile="ward-cluster"]');
      expect(await page.locator('[data-op-tile="ward-cluster"]').count()).toBe(1);
      expect(await page.locator('[data-op-tile="finops-cluster"]').count()).toBe(1);
      expect(await page.getAttribute('[data-op-tile="ward-cluster"] [data-op-clusters]', 'data-op-clusters')).toBe('dop,dop-workers');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
