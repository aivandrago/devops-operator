/**
 * dop at scale (owner 2026-12-22 "servers may be many"): a generated SAMPLE of 500 servers in 5 clusters, 5,000 Ward
 * findings and 3,000 workloads (nothing real), served in the shape core sends (page.route), the rest a real serve.
 * Fleet, Ward, FinOps and Sources are each drawn under a time and a DOM-node budget, and a redraw (a search) under a
 * time budget. It prints one line per page: first render ms, redraw ms, DOM nodes, bytes of the answers read.
 * DOP_SCALE_BUDGET=off measures only (the "before" column of docs/ui-scale.md was taken that way on the older page).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the Fleet preview at 500.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const BUDGET = process.env.DOP_SCALE_BUDGET !== 'off';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-scale-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

// ---------------------------------------------------------------- the sample (deterministic, made up)
const now = Date.now();
let seed = 42;
const rnd = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const CLUSTERS = ['eu-1', 'eu-2', 'us-1', 'ap-1', 'lab'];
const ENVS = ['production', 'production', 'production', 'staging', 'dev'];
const NS = ['shop', 'payments', 'search', 'monitoring', 'kube-system', 'ingress', 'data', 'ml', 'auth', 'mail', 'cdn', 'batch'];
const KINDS = ['Deployment', 'StatefulSet', 'DaemonSet'];
const SERVERS = CLUSTERS.flatMap((c) => Array.from({ length: 100 }, (_, i) => ({ name: `${c}-node-${String(i + 1).padStart(3, '0')}`, cluster: c })));
const servers = SERVERS.map((s, i) => ({ name: s.name, aliases: [], status: i % 37 === 0 ? 'attention' : 'ok', why: i % 37 === 0 ? ['an alert fires'] : [], machine: null, sources: ['prom'], findings: [], nodes: [{ cluster: s.cluster }], alertSources: [],
  alerts: i % 37 === 0 ? [{ alert: 'DiskFilling', severity: 'warning', summary: '/var at 87%', labels: {}, since: new Date(now - 600e3).toISOString(), source: 'prom' }] : [] }));
const node = (name: string) => ({ name, state: 'ok', facts: [['CPU', '16'], ['Memory', '64 GiB'], ['Kubelet', 'v1.31.2']] });
const clusters = CLUSTERS.map((c, ci) => ({ name: c, title: `Cluster ${c}`, read: true, state: 'ok', operators: [{ source: 'sec', type: 'ward', read: true }, { source: 'cost', type: 'finops', read: true }], scopes: [], hosts: [],
  nodes: SERVERS.filter((s) => s.cluster === c).map((s) => node(s.name)), env: ENVS[ci] }));
const subjects = [...CLUSTERS.map((c, i) => ({ key: `cluster:${c}`, kind: 'cluster', name: c, env: ENVS[i], from: `its labels env=${ENVS[i]}` })),
  ...SERVERS.map((s) => ({ key: `server:${s.name}`, kind: 'server', name: s.name, env: ENVS[CLUSTERS.indexOf(s.cluster)], from: `node of cluster ${s.cluster}` }))];
// 5,000 Ward findings: 1,000 a cluster
const LV = ['critical', 'high', 'medium', 'medium', 'low', 'low', 'low', 'info'];
const wardRows = CLUSTERS.map((c) => Array.from({ length: 1000 }, (_, i) => {
  const onNode = i % 10 === 0;
  const where = onNode ? { kind: 'Node', namespace: '', name: SERVERS[CLUSTERS.indexOf(c) * 100 + (Math.floor(i / 10) % 100)]!.name } : { kind: pick(KINDS), namespace: pick(NS), name: `app-${i % 60}` };
  const level = pick(LV);
  return { name: `${c}-f${i}`, rank: i + 1, priority: 1000 - i, level, checkID: `WL-${String(i % 40).padStart(3, '0')}`, title: `Sample check ${i % 40}`, category: onNode ? 'node' : 'workload',
    subject: `${where.kind} ${where.namespace ? `${where.namespace}/` : ''}${where.name}`, message: 'sample finding', remediation: 'Change the manifest where it is kept.', exposure: 'cluster', system: false, suppressed: false,
    evidence: [{ path: 'spec.x', value: 'true' }], controls: [], firstSeen: now - (i % 7) * 86_400_000, where };
}));
const counts = (rows: typeof wardRows[number]) => { const o: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0, suppressed: 0, total: rows.length }; for (const r of rows) o[r.level]!++; return o; };
let fid = 1000;
const wardCards = CLUSTERS.flatMap((c, ci) => wardRows[ci]!.filter((r) => ['critical', 'high'].includes(r.level)).slice(0, 20).map((r) => ({ workspace: 'acme', first: now - 86_400_000, last: now, seen: 1, hours: null, id: ++fid,
  key: `source:sec:${ci ? `${c}/` : ''}sec:${r.name}`, kind: 'source', status: 'open', severity: 'high', ward: true, figure: r.priority, fixKind: 'pr', title: `${r.level}: ${r.title} · ${r.subject}`, proposal: r.remediation,
  data: { source: 'sec', ward: r.name, level: r.level, severity: 'high', checkID: r.checkID, subject: r.subject, category: r.category, ...(ci ? { cluster: c } : {}) } })));
const WARD = { source: 'sec', type: 'ward', enabled: true, read: { ok: true, at: now, objects: 5000, findings: wardCards.length }, listedAt: now, cards: wardCards, cardsMuted: [],
  dashboard: { kind: 'ward', missing: [], clusters: CLUSTERS.map((c, ci) => ({ cluster: c, own: ci === 0, at: now, trend: [{ at: now - 7_200_000, score: 60 + ci }, { at: now, score: 62 + ci }],
    security: { score: 62 + ci, counts: counts(wardRows[ci]!), checks: 40, generatedAt: now - 60_000, error: null, byCategory: { workload: 900, node: 100 }, findings: wardRows[ci]!.slice(0, 500) } })) } };
// 3,000 workloads: 600 a cluster, on its 100 nodes
const FO_CL = CLUSTERS.map((c, ci) => {
  const nodes = SERVERS.filter((s) => s.cluster === c).map((s) => ({ name: s.name, provider: 'hetzner', instanceType: 'ccx33', source: 'pricebook/rent', monthly: 60, allocatedPercent: 30 + Math.floor(rnd() * 60), bareMetal: false }));
  const workloads = Array.from({ length: 600 }, (_, i) => ({ namespace: NS[i % NS.length]!, kind: KINDS[i % 3]!, name: `app-${i}`, node: nodes[i % 100]!.name, pods: 1 + (i % 3), monthly: Math.round(rnd() * 4000) / 100,
    cpu: { request: 1 + (i % 4), usage: Math.round(rnd() * 100) / 100 }, memory: { request: 2 + (i % 6), usage: Math.round(rnd() * 300) / 100 } }));
  const savings = workloads.filter((_, i) => i % 10 === 0).map((w) => ({ kind: 'right-size', target: `${w.namespace}/${w.kind}/${w.name}`, monthly: Math.round(rnd() * 15000) / 100, risk: 'medium', reason: 'requests exceed current usage x 1.3' }));
  const total = nodes.length * 60;
  return { cluster: c, own: ci === 0, at: now, trend: [{ at: now - 7_200_000, monthly: total - 40, idle: total * 0.3, currency: 'EUR' }, { at: now, monthly: total, idle: total * 0.32, currency: 'EUR' }],
    cost: { report: 'monthly', currency: 'EUR', fxRate: '0.934230', fxSource: 'ecb', usageSource: 'metrics.k8s.io', lastSample: now - 60_000, samples: 100,
      monthly: { total, compute: total - 300, storage: 200, loadBalancer: 100, idle: total * 0.32 }, period: { total: total / 3, idle: total * 0.1 }, coverage: { nodes: 100, priced: 100, unpriced: 0 }, priced: true,
      namespaces: [...NS.map((n) => ({ name: n, monthly: Math.round(total * 0.05), period: 0 })), { name: '(idle)', monthly: total * 0.32, period: 0 }], groups: [], nodes, savings, movers: [], ready: { ok: true, message: 'ok' }, workloads } };
});
const foCards = FO_CL.flatMap((x, ci) => x.cost.savings.slice(0, 20).map((v) => ({ workspace: 'acme', first: now - 86_400_000, last: now, seen: 1, hours: null, id: ++fid,
  key: `source:cost:${ci ? `${x.cluster}/` : ''}monthly:saving:${v.kind}:${v.target}`, kind: 'source', status: 'open', severity: 'medium', figure: v.monthly, fixKind: 'pr', title: `Right-size ${v.target}: ${v.monthly} EUR a month`, proposal: 'Lower its requests.',
  data: { source: 'cost', severity: 'medium', by: 'finops', saving: v.kind, target: v.target, monthly: v.monthly, risk: v.risk, reason: v.reason, ...(ci ? { cluster: x.cluster } : {}) } })));
const FINOPS = { source: 'cost', type: 'finops', enabled: true, read: { ok: true, at: now, objects: 5, findings: foCards.length }, listedAt: now, cards: foCards, cardsMuted: [], dashboard: { kind: 'finops', missing: [], clusters: FO_CL } };

// the map's places: one SKT-like operator reading the 500 nodes (a few with something found)
const POINTS = SERVERS.map((x, i) => ({ id: `node:${x.name}`, name: x.name, cluster: x.cluster, clusterLabel: `Cluster ${x.cluster}`, kind: 'node', operator: 'skt', state: i % 53 === 0 ? 'symptom' : 'ok', facts: [['Kernel', '6.8']] }));
const MAP_OP = { kind: 'Source', name: 'tuning', type: 'skt', enabled: true, read: { ok: true, at: now, objects: 500, findings: 0, points: POINTS }, waiting: [] };
// 5,000 open findings for Patterns (the open list of /api/findings), from all clusters' Ward rows
const OPEN = wardRows.flat().map((r, i) => ({ workspace: 'acme', first: now - 86_400_000, last: now, seen: 1 + (i % 4), hours: null, id: 100_000 + i, key: `source:sec:${r.name}`, kind: 'source', status: 'open',
  severity: r.level === 'critical' || r.level === 'high' ? 'high' : 'medium', figure: r.priority, fixKind: 'pr', title: `${r.level}: ${r.title} · ${r.subject}`, proposal: r.remediation, data: { source: 'sec', level: r.level, subject: r.subject } }));
const findingsOf = (u: URL) => {
  const list = (u.searchParams.get('status') ?? 'open') === 'open' ? OPEN : [];
  const l = u.searchParams.get('limit'), from = Number(u.searchParams.get('cursor') ?? '0');
  const part = l ? list.slice(from, from + Number(l)) : list;
  return JSON.stringify({ findings: part, ...(l ? { total: list.length, next: from + Number(l) < list.length ? String(from + Number(l)) : null } : {}), muted: [], person: true, tracker: null, dryRun: true, mayFile: true, autoFile: { rule: null, on: false, next: [], interrupted: [], today: 0, perDay: 0 } });
};
const JSONS: Record<string, string> = {
  '/api/fleet/servers': JSON.stringify({ servers, addresses: [] }),
  '/api/fleet/clusters': JSON.stringify({ clusters }),
  '/api/prod': JSON.stringify({ status: 'green', count: 0, problems: [], muted: [], production: [], since: now, checkedAt: now, subjects }),
  '/api/operators/sec/dashboard': JSON.stringify(WARD),
  '/api/operators/cost/dashboard': JSON.stringify(FINOPS),
};

describe.runIf(!!PW)('500 servers, 5,000 findings, 3,000 workloads (a generated sample)', () => {
  it('Fleet, Ward, FinOps and Sources draw under their time and DOM budgets; a search redraws fast', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const lines: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      let bytes = 0;
      for (const [path, body] of Object.entries(JSONS)) await page.route(`**${path}${path === '/api/prod' ? '**' : ''}`, (r) => { bytes += body.length; return r.fulfill({ body, contentType: 'application/json' }); });
      await page.route((u) => u.pathname === '/api/findings', (r) => { const body = findingsOf(new URL(r.request().url())); bytes += body.length; return r.fulfill({ body, contentType: 'application/json' }); });
      await page.route('**/api/fleet', async (r) => { const res = await r.fetch(); const j = await res.json(); j.operators.push(MAP_OP); return r.fulfill({ response: res, json: j }); });
      page.on('response', async (r) => { if (new URL(r.url()).pathname.startsWith('/api/') && !Object.keys(JSONS).some((p) => new URL(r.url()).pathname === p)) { try { bytes += (await r.body()).length; } catch { /* gone */ } } });
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // a page: from the hash to its selector, the DOM it left, the bytes it read; then a search typed and drawn
      const measure = async (name: string, hash: string, ready: string, search: string | null, term: string, budget: { ms: number; dom: number; redraw: number }) => {
        await page.goto(`${w.url}/#inbox`);
        // the Inbox itself, not the top bar every page has: an Inbox still on its way when the hash moves on would be
        // drawn over the page measured (and drawn again after it), so the count below would read the Inbox
        await page.waitForSelector('main [data-itab=jobs][aria-selected=true]');
        await page.waitForSelector('[data-profile-switcher] .psw-btn');
        bytes = 0;
        const t0 = Date.now();
        await page.evaluate((x) => { location.hash = x; }, hash);
        await page.waitForSelector(ready, { timeout: 60_000 }).catch(async (e: Error) => {
          // what is on screen instead: the address, the menu item marked, the blocks of the page
          const st = await page.evaluate(() => ({ hash: location.hash, on: document.querySelector('nav a.on')?.getAttribute('href'), blocks: [...document.querySelectorAll('main [data-blk]')].map((x) => x.getAttribute('data-blk')).slice(0, 12), text: (document.querySelector('main')?.textContent || '').slice(0, 300) })).catch(() => null);
          throw new Error(`${name}: ${ready} not drawn; on screen: ${JSON.stringify(st)}\n${e.message}`);
        });
        const first = Date.now() - t0;
        await page.waitForTimeout(500); // the answers read after the first draw (the bell, the environments)
        const dom = await page.evaluate(() => document.getElementsByTagName('*').length);
        let redraw = -1;
        if (search && await page.$(search)) {
          redraw = await page.evaluate(async ([sel, t]) => {
            const i = document.querySelector(sel) as HTMLInputElement;
            const a = performance.now();
            i.value = t; i.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise((r) => setTimeout(r, 200)); // the pages wait 150 ms for the typing to stop
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            return Math.round(performance.now() - a - 200);
          }, [search, term] as const);
        }
        lines.push(`${name.padEnd(8)} first ${String(first).padStart(5)} ms · redraw ${String(redraw).padStart(4)} ms · DOM ${String(dom).padStart(6)} · read ${(bytes / 1024).toFixed(0).padStart(6)} KiB`);
        if (BUDGET) {
          expect(first, `${name} first render`).toBeLessThan(budget.ms);
          expect(dom, `${name} DOM nodes`).toBeLessThan(budget.dom);
          if (redraw >= 0) expect(redraw, `${name} redraw`).toBeLessThan(budget.redraw);
        }
      };
      await measure('Fleet', '#fleet/all', '[data-fleet-list] .fcard', '[data-fleet-search]', 'node-04', { ms: 8000, dom: 20_000, redraw: 800 });
      if (BUDGET) {
        // grouped by cluster, at most 12 cards a group; Show more adds the next ones
        expect(await page.$$eval('[data-fleet-group^="nodes:"]', (xs) => xs.length)).toBe(5);
        await page.fill('[data-fleet-search]', '');
        const g = '[data-fleet-group="nodes:us-1"]';
        expect(await page.$$eval(`${g} .fcard`, (xs) => xs.length)).toBe(12);
        await page.click(`${g} [data-fleet-more]`);
        expect(await page.$$eval(`${g} .fcard`, (xs) => xs.length)).toBe(36);
        expect(await page.textContent(`${g} [data-fleet-more]`)).toMatch(/Show 24 more · 6[0-9] not shown/);
        await page.fill('[data-fleet-search]', 'us-1-node-077');
        expect(await page.$$eval('[data-fleet-list] .fcard', (xs) => xs.map((x) => x.getAttribute('data-server')))).toEqual(['us-1-node-077']);
        await page.fill('[data-fleet-search]', '');
      }
      // Overview: the map of 500 places, full width; #fleet and #fleet/map come here; Back and Forward between tabs
      await page.goto(`${w.url}/#fleet`);
      await page.waitForSelector('[data-fleet-map] canvas');
      expect(new URL(page.url()).hash).toBe('#fleet/overview');
      expect(await page.getAttribute('[data-fleet-tab=overview]', 'aria-selected')).toBe('true');
      // the map is drawn (a still map is not drawn again, but a resize clears the canvas and must draw it)
      await page.waitForFunction(() => { const c = document.querySelector('[data-fleet-map] canvas') as HTMLCanvasElement; if (!c.width) return false; const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n > 1000; }, null, { timeout: 10_000 });
      expect(await page.$('[data-stats-row=fleet][data-fleet-summary]')).not.toBeNull();
      // one vocabulary: the strip counts the map's places by the kinds of its chips; no stray line under the tabs
      await page.waitForSelector('[data-summary=places]');
      expect(await page.textContent('[data-summary=places] .kv')).toBe(await page.$eval('[data-map-kind=all] .muted', (x) => x.textContent));
      expect(await page.textContent('[data-summary=places] .kc')).toMatch(/^\d+ cluster nodes/);
      expect(await page.$('[data-summary=servers]')).toBeNull();
      expect(await page.isVisible('[data-fleet-sel]')).toBe(false);
      // the groups are in the side panel (name · places · found), with Show to turn to one
      expect(await page.$$eval('[data-map-info] [data-map-hub]', (xs) => xs.length)).toBeGreaterThanOrEqual(5);
      expect(await page.textContent('[data-map-info] [data-map-hub="Cluster us-1"] summary')).toMatch(/Cluster us-1 · 100 · \d+ found/);
      expect(await page.$('[data-fleet-map] > [data-map-list]')).toBeNull();
      await page.click('[data-map-go="Cluster us-1"]');
      expect(await page.$('[data-fleet-list]')).toBeNull();
      // the list under the map: one line a group with its count, its places made when it opens (24 at a time)
      expect(await page.$$eval('[data-map-list] details[data-map-hub]', (xs) => xs.length)).toBeGreaterThanOrEqual(5);
      expect(await page.$$eval('[data-map-point]', (xs) => xs.length)).toBe(0);
      await page.click('[data-map-hub="Cluster us-1"] summary b');
      await page.waitForSelector('[data-map-hub="Cluster us-1"] [data-map-point]');
      expect(await page.$$eval('[data-map-hub="Cluster us-1"] [data-map-point]', (xs) => xs.length)).toBe(24);
      await page.click('[data-map-point="acme/node:us-1-node-003"]');
      await page.waitForSelector('[data-map-info] h3:has-text("us-1-node-003")');
      expect(await page.$('[data-map-info] [data-map-groups]')).not.toBeNull();
      // the map stays on the page: a tab and back (or a minute's refresh) keeps the same canvas and the open card
      await page.evaluate(() => { (window as unknown as { cv: Element }).cv = document.querySelector('[data-fleet-map] canvas')!; });
      await page.click('[data-fleet-tab=all]');
      await page.waitForSelector('[data-fleet-list] .fcard');
      expect(new URL(page.url()).hash).toBe('#fleet/all');
      await page.goBack();
      await page.waitForSelector('[data-fleet-map] canvas');
      expect(await page.evaluate(() => document.querySelector('[data-fleet-map] canvas') === (window as unknown as { cv: Element }).cv)).toBe(true);
      expect(await page.textContent('[data-map-info] h3')).toContain('us-1-node-003');
      await page.goForward();
      await page.waitForSelector('[data-fleet-list] .fcard');
      await page.goto(`${w.url}/#fleet/map`);
      await page.waitForSelector('[data-fleet-map] canvas');
      expect(new URL(page.url()).hash).toBe('#fleet/overview');
      if (SHOTS) {
        await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
        for (const [wd, ht] of [[1440, 1000], [390, 844]] as const) {
          await page.setViewportSize({ width: wd, height: ht });
          await page.goto(`${w.url}/#fleet/overview`);
          await page.reload();
          await page.waitForSelector('[data-fleet-map] canvas');
          await page.waitForTimeout(400);
          await page.screenshot({ path: join(SHOTS, `fleet-overview-${wd}-dusk.png`), fullPage: true });
          // one tile turned to its extra values (the places by kind), then back
          await page.waitForSelector('[data-summary=places]');
          await page.click('[data-summary=places] .kl');
          await page.waitForSelector('[data-summary=places][data-flipped=true]');
      await page.waitForTimeout(800); // the turn has ended
          await page.screenshot({ path: join(SHOTS, `fleet-overview-flipped-${wd}-dusk.png`), fullPage: false });
          await page.keyboard.press('Escape');
          await page.waitForSelector('[data-summary=places][data-flipped=false]');
        }
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      if (SHOTS) {
        for (const theme of ['dark', 'light']) {
          await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
          await page.goto(`${w.url}/#fleet/all`);
          await page.reload();
          await page.waitForSelector('[data-fleet-list] .fcard');
          await page.screenshot({ path: join(SHOTS, `fleet-500-1440-${theme === 'dark' ? 'dusk' : 'day'}.png`), fullPage: true });
        }
        await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      }
      await measure('Ward', '#op/ward/sec', '[data-ward-cluster]', '[data-ward-q]', 'app-7', { ms: 8000, dom: 20_000, redraw: 1500 });
      await measure('FinOps', '#op/finops/cost', '[data-finops-cluster]', '[data-fo-q]', 'app-17', { ms: 8000, dom: 20_000, redraw: 1500 });
      if (BUDGET) {
        // 100 node groups of a cluster: 50 at first, then Show more; a namespace's workloads 50 at a time
        await page.goto(`${w.url}/#op/finops/cost?cluster=eu-1&by=node`);
        await page.waitForSelector('[data-wg-rows="eu-1/by-node"]');
        expect(await page.$$eval('[data-wg-rows="eu-1/by-node"] > [data-wg]', (xs) => xs.length)).toBe(50);
        await page.click('[data-wg-more="eu-1/by-node"]');
        expect(await page.$$eval('[data-wg-rows="eu-1/by-node"] > [data-wg]', (xs) => xs.length)).toBe(100);
        await page.goto(`${w.url}/#op/finops/cost?cluster=eu-1&g=all`);
        await page.waitForSelector('[data-wg="eu-1/ns:shop"] [data-fo-row]');
        expect(await page.$$eval('[data-wg="eu-1/ns:shop"] [data-fo-row]', (xs) => xs.length)).toBe(50);
        // Ward: a cluster's 100 nodes and 12 namespaces, 50 groups at first; at most 8 open by themselves
        await page.goto(`${w.url}/#op/ward/sec?cluster=us-1`);
        await page.waitForSelector('[data-wg-rows="us-1/places"]');
        expect(await page.$$eval('[data-wg-rows="us-1/places"] > [data-wg]', (xs) => xs.length)).toBe(50);
        expect(await page.$$eval('[data-wg-rows="us-1/places"] > [data-wg][data-open=true]', (xs) => xs.length)).toBeLessThanOrEqual(8);
      }
      if (BUDGET) {
        // a cluster's page: its 100 nodes 50 rows at a time
        await page.goto(`${w.url}/#fleet/cluster/eu-2`);
        await page.waitForSelector('tr[data-node]');
        expect(await page.$$eval('tr[data-node]', (xs) => xs.length)).toBe(50);
        await page.click('tr.od-more button');
        expect(await page.$$eval('tr[data-node]', (xs) => xs.length)).toBe(100);
      }
      if (BUDGET) {
        // the knowledge tree with 150 services under one team: folded to one line, opened by a click; a search finds one
        await page.route((u) => u.pathname === '/api/knowledge', async (r) => {
          const res = await r.fetch(); const j = await res.json();
          const zero = { confirmed: 0, proposed: 0, chunks: 0 };
          let team = j.nodes.find((n: any) => n.kind === 'team');
          if (!team) { team = { id: 'team:gen', kind: 'team', name: 'gen', title: 'Generated team', parent: null, children: [], own: zero, total: zero }; j.nodes.push(team); }
          const svc = j.nodes.find((n: any) => n.kind === 'service') ?? { kind: 'service', own: zero, total: zero };
          const more = Array.from({ length: 150 }, (_, i) => ({ ...svc, id: `service:gen-${i}`, name: `gen-${i}`, title: `Generated ${i}`, parent: team.id, children: [] }));
          team.children = [...team.children, ...more.map((n) => n.id)];
          j.nodes.push(...more);
          return r.fulfill({ response: res, json: j });
        });
        await page.goto(`${w.url}/#knowledge/tree`);
        await page.waitForSelector('[data-tree-fold]');
        const team = await page.getAttribute('[data-tree-fold]', 'data-tree-fold');
        expect(await page.$('[data-tree] [data-node="service:gen-7"]')).toBeNull();
        expect(await page.textContent(`[data-tree-below="${team}"]`)).toMatch(/^\d+ below$/);
        await page.click('[data-tree-fold]');
        await page.waitForSelector('[data-tree] [data-node="service:gen-7"]');
        await page.click('[data-tree-fold]');
        await page.waitForSelector('[data-tree] [data-node="service:gen-7"]', { state: 'detached' });
        // a search opens the fold of its match; the rest of the branch dims, "only matches" hides it
        await page.fill('[data-tree-find]', 'generated 149');
        await page.waitForSelector('[data-tree] [data-node="service:gen-149"][data-hit]');
        expect(await page.$('[data-tree] [data-node="service:gen-148"][data-dim]')).not.toBeNull();
        await page.check('[data-tree-only]');
        await page.waitForSelector('[data-tree] [data-node="service:gen-148"]', { state: 'detached' });
        await page.uncheck('[data-tree-only]');
        await page.fill('[data-tree-find]', '');
        await page.unroute((u) => u.pathname === '/api/knowledge');
      }
      await measure('Patterns', '#fleet/findings', '[data-findings] [data-finding]', null, '', { ms: 8000, dom: 20_000, redraw: 0 });
      if (BUDGET) {
        // 5,000 open findings: 50 cards, then Show more; the tile still counts all of them
        expect(await page.$$eval('[data-findings] > [data-finding]', (xs) => xs.length)).toBe(50);
        expect(await page.textContent('[data-pattern-tiles] [data-kpi="p-open"] .kv')).toBe('5000');
        await page.click('[data-pat-more=open]');
        expect(await page.$$eval('[data-findings] > [data-finding]', (xs) => xs.length)).toBe(100);
        // a link to one far down the list draws it
        await page.goto(`${w.url}/#fleet/findings/${encodeURIComponent(OPEN[4321]!.key)}`);
        await page.waitForSelector('[data-finding][data-linked]');
        // Settings reads one finding for its auto-filing line, not all of them
        const asked: string[] = [];
        page.on('request', (q) => { if (new URL(q.url()).pathname === '/api/findings') asked.push(new URL(q.url()).search); });
        await page.goto(`${w.url}/#settings/infrastructure/findings-tickets`);
        await page.waitForSelector('[data-ft-card]');
        await page.waitForTimeout(300);
        expect(asked.every((x) => x.includes('limit='))).toBe(true);
      }
      await measure('Sources', '#sources', '[data-feed]', null, '', { ms: 8000, dom: 20_000, redraw: 0 });
      expect(errors).toEqual([]);
    } finally {
      // the numbers, for the table in docs/ui-scale.md and the PR
      process.stdout.write(`\nscale sample (500 servers, 5,000 findings, 3,000 workloads):\n${lines.join('\n')}\n`);
      if (SHOTS) writeFileSync(join(SHOTS, `scale-${BUDGET ? 'after' : 'before'}.txt`), `${lines.join('\n')}\n`);
      await b.close();
      await w.stop();
    }
  }, 600_000);
});
