/**
 * The FinOps page grouped like Ward (owner 2026-12-22 "the same grouping: servers may be many, and so may the
 * infrastructure") in a real browser: one compact flip tile per cluster (the monthly cost with its trend scaled to its
 * readings, the idle share, the split compute · storage · network · idle, the top saving); the cost grouped cluster →
 * namespace → workload, or cluster → node → namespace → workload, each header with its cost a month, the requests used,
 * the idle or over-requested money and the recommendations as pills by the size of the saving, open when it holds a
 * large one; rows of workloads (cost, CPU and memory requested → used, the recommendation) that open to why, the
 * figures and Mute · Ticket · Fix; filters (cluster, namespace, kind, smallest saving, new since the last report, with a
 * recommendation, muted), the search, the grouping and the sort in the address; Expand all / Collapse all; bulk inside
 * one group; contrast in both themes (body 7:1); a 390 px phone. The answers of core are stubbed with page.route in the
 * shape core sends; the rest is a real serve. Sample data only. With DOP_SHOTS=<dir> it also writes the previews.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fg-'));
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
const SRC = 'finops-cluster';
// [namespace, kind, name, node, monthly, cpu request, cpu usage, mem request, mem usage]
type W = [string, string, string, string, number, number, number, number, number];
const WL: W[] = [
  ['shop', 'Deployment', 'api', 'node-a', 120, 4, 0.6, 8, 2],
  ['shop', 'Deployment', 'web', 'node-b', 50, 1, 0.8, 2, 1.6],
  ['shop', 'StatefulSet', 'db', 'node-a', 30, 1, 0.9, 2, 1.8],
  ['monitoring', 'StatefulSet', 'prometheus', 'node-b', 70, 2, 0.5, 8, 3],
  ['monitoring', 'DaemonSet', 'node-exporter', 'node-a', 20, 0.2, 0.1, 0.25, 0.1],
  ['hypersurgery', 'Deployment', 'dop-core', 'node-a', 60, 2, 0.4, 4, 1],
  ['hypersurgery', 'StatefulSet', 'db', 'node-b', 20, 0.5, 0.3, 1, 0.8],
  ['kube-system', 'Deployment', 'coredns', 'node-a', 10, 0.2, 0.02, 0.25, 0.05],
  ['kube-system', 'DaemonSet', 'kube-proxy', 'node-b', 40, 0.4, 0.1, 0.5, 0.2],
];
const workloads = WL.map(([namespace, kind, name, node, monthly, cr, cu, mr, mu]) => ({ namespace, kind, name, node, pods: kind === 'DaemonSet' ? 2 : 1, monthly, cpu: { request: cr, usage: cu }, memory: { request: mr, usage: mu } }));
// [cluster, kind, target, monthly, risk, reason, new?]
type V = [string, string, string, number, string, string, boolean?];
const SAVE: V[] = [
  ['dop', 'right-size', 'shop/Deployment/api', 150, 'medium', 'requests exceed current usage x 1.3 on 1 pod(s)', true],
  ['dop', 'right-size', 'shop/Deployment/web', 8, 'medium', 'requests exceed current usage x 1.3 on 1 pod(s)'],
  ['dop', 'right-size', 'hypersurgery/Deployment/dop-core', 60, 'medium', 'requests exceed current usage x 1.3 on 1 pod(s)'],
  ['dop', 'right-size', 'monitoring/StatefulSet/prometheus', 35, 'medium', 'requests exceed current usage x 1.3 on 1 pod(s)'],
  ['dop', 'right-size', 'kube-system/Deployment/coredns', 5, 'medium', 'requests exceed current usage x 1.3 on 2 pod(s)'],
  ['dop', 'consolidate', 'node-b', 120, 'medium', '40% CPU / 35% memory allocated; its 4 pod(s) fit on node-a'],
  ['pool', 'right-size', 'hypersurgery-workers/Deployment/runner', 25, 'medium', 'requests exceed current usage x 1.3 on 3 pod(s)'],
];
const MUTED_TARGET = 'kube-system/Deployment/coredns';
let id = 200;
const card = (v: V) => ({ workspace: 'acme', first: v[6] ? now - 30 * 60_000 : now - 5 * 86_400_000, last: now - 600_000, seen: 4, hours: null, id: ++id,
  key: `source:${SRC}:${v[0] === 'dop' ? '' : `${v[0]}/`}monthly:saving:${v[1]}:${v[2]}`, kind: 'source', status: 'open', severity: 'medium', figure: v[3], fixKind: 'pr',
  title: `${v[1] === 'right-size' ? 'Right-size' : 'Consolidate'} ${v[2]}${v[0] === 'dop' ? '' : ` in cluster ${v[0]}`}: ${v[3].toFixed(2)} EUR a month`, proposal: 'Lower its CPU and memory requests toward its usage, in the manifest where it is kept.',
  data: { source: SRC, severity: 'medium', by: 'finops', saving: v[1], target: v[2], monthly: v[3], risk: v[4], reason: v[5], report: 'monthly', currency: 'EUR', ...(v[0] === 'dop' ? {} : { cluster: v[0] }) } });
const all = SAVE.map((v) => ({ v, card: card(v) }));
const IDLE = { ...card(['dop', '', '', 0, '', '']), key: `source:${SRC}:monthly:idle`, figure: 30, title: '180.00 EUR of 600.00 EUR a month is idle capacity (30%)', proposal: 'Place new work here before adding nodes elsewhere.',
  data: { source: SRC, severity: 'medium', derived: 'dop', idle: 180, total: 600, share: 30, report: 'monthly', currency: 'EUR' } };
const CARDS = [...all.filter((x) => x.v[2] !== MUTED_TARGET).map((x) => x.card), IDLE];
const MUTED = all.filter((x) => x.v[2] === MUTED_TARGET).map((x) => ({ ...x.card, muted: { workspace: 'acme', key: x.card.key, reason: 'coredns stays at its default requests', by: 'anna', at: now - 7_200_000, until: null, mode: 'forever', forText: 'for good' } }));
const idOf = (target: string) => all.find((x) => x.v[2] === target)!.card.id;
const cost = (o: { total: number; compute: number; storage: number; lb: number; idle: number; nodes: [string, number, number][]; namespaces: [string, number][]; workloads: typeof workloads; cluster: string }) => ({
  report: 'monthly', currency: 'EUR', fxRate: '0.934230', fxSource: 'ecb/2026-12-18', usageSource: 'metrics.k8s.io', lastSample: now - 60_000, samples: 40,
  monthly: { total: o.total, compute: o.compute, storage: o.storage, loadBalancer: o.lb, idle: o.idle }, period: { total: o.total / 3, idle: o.idle / 3 },
  coverage: { nodes: o.nodes.length, priced: o.nodes.length, unpriced: 0 }, priced: true,
  namespaces: [...o.namespaces.map(([name, monthly]) => ({ name, monthly, period: monthly / 3 })), { name: '(idle)', monthly: o.idle, period: o.idle / 3 }],
  groups: [{ dimension: 'team', name: 'payments', monthly: 200, period: 66 }, { dimension: 'team', name: 'platform', monthly: 220, period: 70 }],
  nodes: o.nodes.map(([name, monthly, allocatedPercent]) => ({ name, provider: 'hetzner', instanceType: 'ccx33', source: 'pricebook/rent', monthly, allocatedPercent, bareMetal: false })),
  savings: SAVE.filter((v) => v[0] === o.cluster).map((v) => ({ kind: v[1], target: v[2], monthly: v[3], risk: v[4], reason: v[5] })), movers: [], ready: { ok: true, message: 'sampled' }, workloads: o.workloads });
const DASH = { source: SRC, type: 'finops', enabled: true, read: { ok: true, at: now, objects: 6, findings: CARDS.length }, listedAt: now, cards: CARDS, cardsMuted: MUTED,
  dashboard: { kind: 'finops', missing: [], clusters: [
    { cluster: 'dop', own: true, at: now, cost: cost({ cluster: 'dop', total: 600, compute: 540, storage: 40, lb: 20, idle: 180, nodes: [['node-a', 300, 70], ['node-b', 300, 40]], namespaces: [['shop', 200], ['monitoring', 90], ['hypersurgery', 80], ['kube-system', 50]], workloads }),
      trend: [{ at: now - 3 * 3_600_000, monthly: 560, idle: 170, currency: 'EUR' }, { at: now - 2 * 3_600_000, monthly: 575, idle: 172, currency: 'EUR' }, { at: now - 3_600_000, monthly: 590, idle: 178, currency: 'EUR' }, { at: now - 60_000, monthly: 600, idle: 180, currency: 'EUR' }] },
    { cluster: 'pool', own: false, at: now, cost: cost({ cluster: 'pool', total: 100, compute: 100, storage: 0, lb: 0, idle: 20, nodes: [['pool-1', 100, 80]], namespaces: [['hypersurgery-workers', 60], ['kube-system', 20]], workloads: [] }),
      trend: [{ at: now - 5 * 3_600_000, monthly: 104, idle: 22, currency: 'EUR' }, { at: now - 60_000, monthly: 100, idle: 20, currency: 'EUR' }] }] } };

/** Text colour against the first opaque background behind it: the WCAG ratio. */
const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim()).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return { r: Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100, t: e.className + ' ' + e.textContent.slice(0, 30) }; });
})()`;

describe.runIf(!!PW)('the FinOps page grouped by cluster, namespace or node, and workload', () => {
  it('tiles, groups with cost and pills, rows, by node, sort, filters in the address, bulk, muted, contrast, 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const posted: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route(`**/api/operators/${SRC}/dashboard`, (r) => r.fulfill({ json: DASH }));
      await page.route('**/api/prod?subjects=1', (r) => r.fulfill({ json: { problems: [], muted: [], subjects: [
        { key: 'cluster:own', kind: 'cluster', name: 'own', env: 'production', from: 'its labels env=prod' }, { key: 'cluster:pool', kind: 'cluster', name: 'pool', env: 'staging', from: 'its labels env=staging' },
        { key: 'server:node-b', kind: 'server', name: 'node-b', env: 'production', from: 'node of cluster own' }] } }));
      await page.route('**/api/findings/act', async (r) => { posted.push(r.request().postData() ?? ''); const ids = (JSON.parse(r.request().postData() ?? '{}') as { ids: number[] }).ids; await r.fulfill({ json: { results: ids.map((i) => ({ id: i, ok: true, dryRun: true, text: 'would file' })) } }); });

      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#op/finops/${SRC}`);
      await page.waitForSelector('[data-fo-groups] [data-finops-cluster=pool]');
      const hash = () => page.evaluate(() => decodeURIComponent(location.hash));
      const shownRows = () => page.$$eval('[data-fo-groups] [data-fo-row]', (xs) => xs.map((x) => x.getAttribute('data-fo-row')!));
      const d1 = (c: string) => page.$$eval(`[data-finops-cluster=${c}] .wg.d1`, (xs) => xs.map((x) => `${x.getAttribute('data-wg')}:${x.getAttribute('data-worst')}:${x.getAttribute('data-open')}`));

      // ---- the tiles: one a cluster, side by side, compact; the cost, its trend, the idle share, the split, the top saving
      const tiles = await page.$$eval('[data-fo-tile]', (xs) => xs.map((x) => ({ c: x.getAttribute('data-fo-tile'), y: Math.round(x.getBoundingClientRect().y) })));
      expect(tiles.map((t) => t.c)).toEqual(['dop', 'pool']);
      expect(tiles[0]!.y).toBe(tiles[1]!.y);
      const tb = await page.$eval('[data-fo-tile=dop]', (x) => ({ h: x.getBoundingClientRect().height, w: x.getBoundingClientRect().width, sw: x.querySelector('.wd-tsp svg')!.getBoundingClientRect().width }));
      expect(tb.h).toBeLessThanOrEqual(140);
      expect(tb.sw / tb.w).toBeGreaterThanOrEqual(0.35);
      expect(await page.textContent('[data-fo-tile=dop] [data-fo-total]')).toMatch(/600\.00\s*EUR\/mo/);
      expect(await page.textContent('[data-fo-tile=dop] [data-fo-idle]')).toBe('idle 30% · 180.00 EUR · up from 560.00 EUR');
      expect(await page.textContent('[data-fo-tile=pool] [data-fo-idle]')).toContain('down from 104.00 EUR');
      expect(await page.getAttribute('[data-fo-tile=dop] [data-cost-split]', 'data-cost-split')).toBe('360,40,20,180');
      expect(await page.$('[data-fo-tile=dop] svg[data-cost-trend="4"]')).not.toBeNull();
      expect(await page.textContent('[data-fo-tile=dop] [data-fo-top]')).toBe('top saving 150.00 EUR');
      expect(await page.textContent('[data-fo-tile=dop] [data-env-chip]')).toBe('prod');
      // the trend is scaled to its readings: 560 → 600 spans most of the box, not a flat line at the top
      const ys = await page.$eval('[data-fo-tile=dop] svg polyline', (x) => x.getAttribute('points')!.split(' ').map((p) => Number(p.split(',')[1])));
      expect(ys[0]! - ys[ys.length - 1]!).toBeGreaterThan(15);

      // ---- by namespace: the costliest first, the nodes last; open only with a large saving; the header's facts
      expect(await d1('dop')).toEqual(['dop/ns:shop:large:true', 'dop/ns:monitoring:medium:false', 'dop/ns:hypersurgery:medium:false', 'dop/ns:kube-system:none:false', 'dop/nodes:large:true']);
      const head = await page.$eval('[data-wg-toggle="dop/ns:shop"]', (x) => ({ h: x.getBoundingClientRect().height, pills: [...x.querySelectorAll('[data-save-count]')].map((p) => p.textContent), cost: x.querySelector('[data-group-cost]')!.textContent, use: x.querySelector('[data-group-use]')!.getAttribute('data-group-use'), idle: x.querySelector('[data-group-idle]')!.textContent }));
      expect(head.h).toBeLessThanOrEqual(40);
      expect(head.pills).toEqual(['1 large', '1 small']);
      expect(head.cost).toBe('200.00 EUR/mo');
      expect(head.use).toBe('38,45');
      expect(head.idle).toBe('over-requested 158.00 EUR');
      // rows by cost: one line each with cost, requested → used and the recommendation
      expect(await page.$$eval('[data-wg="dop/ns:shop"] [data-fo-row]', (xs) => xs.map((x) => x.getAttribute('data-fo-row')))).toEqual(['dop/w:shop/Deployment/api', 'dop/w:shop/Deployment/web', 'dop/w:shop/StatefulSet/db']);
      const api = '[data-fo-row="dop/w:shop/Deployment/api"]';
      expect(await page.textContent(`${api} .wr-l`)).toContain('120.00 EUR/mo');
      expect(await page.textContent(`${api} .fo-u`)).toBe('CPU 4→0.6 · 8→2 GiB');
      expect(await page.textContent(`${api} [data-rec]`)).toBe('Right-size −150.00 EUR');
      expect(await page.textContent(`${api} .wr-new`)).toBe('new');
      // a saving (150) above the workload's own cost (120): flagged, not counted on; one below its cost is not
      expect(await page.textContent(`${api} [data-saving-over]`)).toBe('check');
      expect(await page.$('[data-fo-row="dop/w:shop/Deployment/web"] [data-saving-over]')).toBeNull();
      expect(await page.$eval(`${api} .wr-l`, (x) => x.getBoundingClientRect().height)).toBeLessThanOrEqual(34);
      // the cluster's own row: its idle share (dop's reading)
      expect(await page.getAttribute('[data-fo-row="dop/c"]', 'data-fid')).toBe(String(IDLE.id));
      // a row opens to the figures, why, and Mute · Ticket · Fix
      await page.click(`${api} [data-wr-toggle]`);
      const det = await page.textContent(`${api} [data-wr-details]`);
      expect(det).toContain('CPU 4 → 0.6 cores (15%) · memory 8 → 2 GiB (25%)');
      expect(det).toContain('requests exceed current usage');
      expect(det).toContain('FinOps Operator');
      expect(await page.textContent(`${api} [data-saving-over-note]`)).toBe("This saving (150.00 EUR) exceeds the workload's cost (120.00 EUR a month): check the report before acting on it.");
      expect(await page.$$eval(`${api} [data-fact] .btn`, (xs) => xs.map((x) => x.textContent))).toEqual(['Mute', 'Ticket', 'Fix']);
      await page.click(`${api} [data-wr-toggle]`);
      // the muted one: in its row's details with Unmute; its group has no live recommendation
      await page.click('[data-wg-toggle="dop/ns:kube-system"]');
      await page.click('[data-fo-row="dop/w:kube-system/Deployment/coredns"] [data-wr-toggle]');
      expect(await page.textContent('[data-fo-row="dop/w:kube-system/Deployment/coredns"] [data-muted]')).toContain('coredns stays at its default requests');
      expect(await page.$(`[data-unmute="${idOf(MUTED_TARGET)}"]`)).not.toBeNull();
      expect(await hash()).toContain('t=dop/ns:kube-system');
      await page.reload();
      await page.waitForSelector('[data-wg="dop/ns:kube-system"][data-open=true]');
      await page.click('[data-wg-toggle="dop/ns:kube-system"]');
      expect(await hash()).not.toContain('t=');
      // the v0.1 cluster: no workloads in its report, said so; the right-size candidate is a row without a cost
      expect(await page.textContent('[data-finops-cluster=pool] [data-finops-gap]')).toContain('lists no workloads');
      await page.click('[data-wg-toggle="pool/ns:hypersurgery-workers"]');
      expect(await page.textContent('[data-fo-row="pool/w:hypersurgery-workers/Deployment/runner"] [data-cost]')).toBe('cost –');

      // ---- sort by saving; group by node (cluster → node → namespace → workload)
      await page.click('[data-wf-sort=saving]');
      expect(await hash()).toContain('sort=saving');
      expect((await d1('dop')).map((x) => x.split(':').slice(0, -2).join(':'))).toEqual(['dop/ns:shop', 'dop/ns:hypersurgery', 'dop/ns:monitoring', 'dop/ns:kube-system', 'dop/nodes']);
      await page.click('[data-wf-sort=cost]');
      await page.click('[data-wf-by=node]');
      expect(await hash()).toContain('by=node');
      expect(await d1('dop')).toEqual(['dop/node:node-a:large:true', 'dop/node:node-b:large:true']);
      expect(await page.textContent('[data-wg-toggle="dop/node:node-a"] [data-group-idle]')).toBe('idle 90.00 EUR');
      expect(await page.textContent('[data-wg-toggle="dop/node:node-b"] [data-env-chip]')).toBe('prod');
      expect(await page.$$eval('[data-wg="dop/node:node-a"] .wg.d2', (xs) => xs.map((x) => x.getAttribute('data-wg')))).toEqual(['dop/node:node-a/ns:shop', 'dop/node:node-a/ns:hypersurgery', 'dop/node:node-a/ns:monitoring', 'dop/node:node-a/ns:kube-system']);
      expect(await page.$('[data-wg="dop/node:node-b"] [data-fo-row="dop/node:node-b"] [data-rec=consolidate]')).not.toBeNull();
      await page.reload();
      await page.waitForSelector('[data-wf-by=node][aria-pressed=true]');
      await page.click('[data-wf-by=namespace]');
      expect(await hash()).not.toContain('by=');

      // ---- Expand all, Collapse all
      await page.click('[data-wg-expand]');
      expect(await page.$$eval('.wg', (xs) => xs.every((x) => x.getAttribute('data-open') === 'true'))).toBe(true);
      expect(await hash()).toContain('g=all');
      await page.click('[data-wg-collapse]');
      expect(await page.$$eval('.wg', (xs) => xs.map((x) => x.getAttribute('data-open')))).toEqual(['false', 'false']);
      await page.goto(`${w.url}/#op/finops/${SRC}`);
      await page.waitForSelector('[data-wg="dop/ns:shop"][data-open=true]');

      // ---- bulk inside one group: both ticked, Ticket each on those two only; select all; Mute…
      const shop = '[data-wg="dop/ns:shop"]';
      await page.check(`${shop} [data-wsel="${idOf('shop/Deployment/api')}"]`);
      expect(await page.textContent(`${shop} [data-wg-bulk]`)).toContain('1 of 2 selected');
      await page.check(`${shop} [data-wsel="${idOf('shop/Deployment/web')}"]`);
      await page.click(`${shop} [data-bulk-ticket]`);
      await expect.poll(() => posted.length).toBe(1);
      expect(JSON.parse(posted[0]!)).toEqual({ action: 'ticket', ids: [idOf('shop/Deployment/api'), idOf('shop/Deployment/web')] });
      await page.waitForSelector(`${shop} [data-wg-bulk]:has-text("Select all 2")`);
      await page.click(`${shop} [data-wg-all]`);
      await page.click(`${shop} [data-bulk-mute]`);
      expect(await page.textContent(`${shop} [data-mute-go]`)).toBe('Mute 2');
      await page.click(`${shop} [data-mute-form] .btn:has-text("Cancel")`);
      await page.click(`${shop} [data-bulk-clear]`);

      // ---- filters: kept in the address and after a reload
      await page.click('[data-wf-kind=consolidate]');
      expect(await hash()).toContain('kind=consolidate');
      expect(await shownRows()).toEqual(['dop/node:node-b']);
      await page.click('[data-wf-kind=consolidate]');
      await page.fill('[data-wf-min]', '100');
      await page.dispatchEvent('[data-wf-min]', 'change');
      await page.waitForFunction(() => location.hash.includes('min=100'));
      expect((await shownRows()).sort()).toEqual(['dop/c', 'dop/node:node-b', 'dop/w:shop/Deployment/api'].sort());
      await page.reload();
      await page.waitForSelector('[data-wf-min]');
      expect(await page.inputValue('[data-wf-min]')).toBe('100');
      await page.click('[data-wf-clear]');
      expect(await hash()).not.toMatch(/min=|kind=|ns=|new=|rec=|muted=|q=/);
      await page.click('[data-wf-new]');
      expect(await shownRows()).toEqual(['dop/w:shop/Deployment/api']);
      await page.click('[data-wf-new]');
      await page.click('[data-wf-ns=monitoring]');
      expect(await hash()).toContain('ns=monitoring');
      expect(await page.$$eval('[data-finops-cluster=dop] .wg.d1', (xs) => xs.map((x) => x.getAttribute('data-wg')))).toEqual(['dop/ns:monitoring']);
      await page.click('[data-wf-ns=monitoring]');
      await page.click('[data-wf-cluster=pool]');
      expect(await page.$$eval('[data-fo-groups] [data-finops-cluster]', (xs) => xs.map((x) => x.getAttribute('data-finops-cluster')))).toEqual(['pool']);
      await page.click('[data-wf-cluster=pool]');
      await page.click('[data-wf-rec]');
      await page.click('[data-wf-muted]');
      expect(await hash()).toContain('rec=1');
      expect(await hash()).toContain('muted=hidden');
      await page.click('[data-wg-expand]');
      expect(await page.$('[data-fo-row="dop/w:kube-system/Deployment/coredns"]')).toBeNull();
      expect(await page.$('[data-fo-row="dop/w:shop/StatefulSet/db"]')).toBeNull();
      await page.click('[data-wf-clear]');
      await page.fill('[data-fo-q]', 'prometheus');
      await page.waitForFunction(() => decodeURIComponent(location.hash).includes('q=prometheus'));
      expect(await shownRows()).toEqual(['dop/w:monitoring/StatefulSet/prometheus']);
      // an address with filters opens the page filtered (a shared link)
      await page.goto(`${w.url}/#op/finops/${SRC}?cluster=pool&kind=right-size`);
      await page.waitForSelector('[data-wf-kind=right-size][aria-pressed=true]');
      expect(await page.$$eval('[data-fo-groups] [data-finops-cluster]', (xs) => xs.map((x) => x.getAttribute('data-finops-cluster')))).toEqual(['pool']);

      // ---- contrast, both themes: body text 7:1, the small labels AA
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.goto(`${w.url}/#op/finops/${SRC}?g=all`);
        await page.reload();
        await page.waitForSelector('[data-fo-groups] [data-fo-row]');
        await page.click(`${api} [data-wr-toggle]`);
        const body = await page.evaluate(contrastOf('.wr-t, .wg-n, .wr-kv dd, .wr-kv dt, .wd-ts, .wd-tn, .fo-c, .fo-gc')) as { r: number; t: string }[];
        expect(body.length).toBeGreaterThan(20);
        expect(body.filter((x) => x.r < 7), `${theme} body`).toEqual([]);
        const small = await page.evaluate(contrastOf('.wd-pill, .wr-id, .wr-o, .wg-k, .wg-sub, .fo-gf span, .wf .chip, .wf-l, .wd-shown, .wr-new, .wg-bulk, .wr-note, .wd-tt span, .wd-none')) as { r: number; t: string }[];
        expect(small.length).toBeGreaterThan(20);
        expect(small.filter((x) => x.r < 4.5), `${theme} small`).toEqual([]);
      }
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));

      // ---- a phone: tiles stack, nothing wider than the screen, a row wraps
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#op/finops/${SRC}`);
      await page.reload();
      await page.waitForSelector(`${api} .wr-l`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const t2 = await page.$$eval('[data-fo-tile]', (xs) => xs.map((x) => x.getBoundingClientRect().y));
      expect(t2[1]).toBeGreaterThan(t2[0]!);
      expect(await page.$eval('[data-fo-tile=dop]', (x) => x.getBoundingClientRect().height)).toBeLessThanOrEqual(170);
      const row = await page.$eval(`${api} .wr-l`, (x) => ({ h: x.getBoundingClientRect().height, r: x.getBoundingClientRect().right }));
      expect(row.h).toBeLessThanOrEqual(80);
      expect(row.r).toBeLessThanOrEqual(390);
      expect(errors).toEqual([]);

      if (SHOTS) {
        for (const theme of ['dark', 'light']) {
          await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
          for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
            await page.goto(`${w.url}/#op/finops/${SRC}`);
            await page.reload();
            await page.waitForSelector(`${api} .wr-l`);
            await page.click(`${api} [data-wr-toggle]`);
            await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) (t as HTMLElement).style.display = 'none'; });
            await page.screenshot({ path: join(SHOTS, `finops-grouped-${width}-${theme === 'dark' ? 'dusk' : 'day'}.png`), fullPage: true });
          }
        }
        await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.goto(`${w.url}/#op/finops/${SRC}?by=node`);
        await page.reload();
        await page.waitForSelector('[data-wg="dop/node:node-a"]');
        await page.screenshot({ path: join(SHOTS, 'finops-grouped-1440-dusk-by-node.png'), fullPage: true });
      }
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
