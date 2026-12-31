/**
 * Sources → Operators and alerts (owner 2026-12-22) in a real browser: ONE section of
 * compact tiles (no second list below); a tile has its kind, version and update, health, feed state, alerts, clusters,
 * objects, last read, an events sparkline with its numbers on hover, CPU and memory "—" with where they would come
 * from; a click opens the drawer: alerts, events newest first with a Warnings filter, objects, controller pods, the
 * feed with its switch, links; Esc closes and gives the focus back; #settings/infrastructure/operators/<name> opens it (the old #sources/operators/<name> lands there); Sources keeps one line; past 12 tiles a
 * search box and folding groups by kind or by cluster; contrast in both themes; a 390 px phone (one column, the drawer
 * full screen). GET /api/operators/summary is checked unstubbed first, then stubbed with sample data in the shape core
 * sends. With DOP_SHOTS=<dir> it writes the previews. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ops-'));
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
const H = 3_600_000;
const WHY = 'Not collected yet: the CPU and memory of the controller pods would come from metrics.k8s.io (pods).';
const hours = (xs: number[]) => [...Array(24 - xs.length).fill(0), ...xs];
const ev = (msAgo: number, warning: boolean, reason: string, object: string, message: string, from: 'k8s' | 'dop' = 'k8s') => ({ at: now - msAgo, warning, from, ...(from === 'k8s' ? { cluster: 'dop' } : { finding: 41 }), reason, object, message });
type Sum = Record<string, unknown>;
const op = (source: string, type: string, title: string, o: Sum): Sum => ({
  source, type, title, enabled: true, health: 'ok', why: 'read 12 objects, 0 findings', version: null, latest: null, update: false,
  clusters: [{ name: 'dop', own: true, ok: true, at: now - 120_000, crs: 3, controller: 'ready' }], crs: { total: 3, byKind: {}, list: [] },
  controller: { seen: true, workloads: [], pods: [], restarts: 0 }, resources: { cpu: null, memory: null, why: WHY }, lastAt: now - 4 * 60_000,
  perHour: hours([0, 1, 0, 2, 1]), events24h: 4, warnings24h: 0, events: [], alerts: { firing: null, open: 0 }, page: `#op/${type}/${source}`, docs: `https://example.com/${type}-operator/`, ...o });
const SUMMARY = { at: now, own: 'dop', operators: [
  op('ward-security', 'ward', 'Ward Operator', { health: 'warn', why: '2 warning events in the last hour', version: 'v0.0.9', latest: '0.1.0', update: true,
    clusters: [{ name: 'dop', own: true, ok: true, at: now - 60_000, crs: 25, controller: 'ready' }, { name: 'dop-workers', own: false, ok: true, at: now - 90_000, crs: 16, controller: 'notready' }],
    crs: { total: 41, byKind: { securityreports: 2, securityfindings: 39 }, list: [
      { kind: 'securityreport', name: 'cluster', cluster: 'dop-workers', state: 'bad', text: 'Ready no · ScanFailed · timeout reading nodes' },
      { kind: 'securityreport', name: 'cluster', cluster: 'dop', state: 'ok', text: 'Ready yes · Scanned' },
      { kind: 'securityfinding', name: 'wl-api-priv', namespace: 'shop', cluster: 'dop', state: 'unknown', text: 'no Ready condition' }] },
    controller: { seen: true, restarts: 7, workloads: [{ cluster: 'dop', kind: 'Deployment', namespace: 'ward-system', name: 'ward-operator', ready: 1, desired: 1, images: ['registry.example.com/ward-operator:v0.0.9'] },
      { cluster: 'dop-workers', kind: 'Deployment', namespace: 'ward-system', name: 'ward-operator', ready: 0, desired: 1, images: ['registry.example.com/ward-operator:v0.0.9'] }],
    pods: [{ cluster: 'dop-workers', namespace: 'ward-system', name: 'ward-operator-5d8f-x2k9q', phase: 'Running', reason: 'CrashLoopBackOff', restarts: 7 }] },
    perHour: hours([1, 0, 0, 2, 0, 1, 3, 0, 0, 1, 2, 5]), events24h: 15, warnings24h: 4, alerts: { firing: null, open: 3 },
    events: [ev(6 * 60_000, true, 'BackOff', 'Pod/ward-system/ward-operator-5d8f-x2k9q', 'Back-off restarting failed container manager'), ev(25 * 60_000, true, 'Finding · critical', 'cluster dop', 'Privileged container in shop/api', 'dop'),
      ev(48 * 60_000, false, 'Scanned', 'SecurityReport/cluster', 'score 68, 31 checks'), ev(3 * H, true, 'FailedScan', 'SecurityReport/cluster', 'timeout reading nodes'), ev(7 * H, false, 'Pulled', 'Pod/ward-system/ward-operator-5d8f-x2k9q', 'Container image already present')] }),
  op('finops-cost', 'finops', 'FinOps Operator', { version: 'v0.1.0', latest: '0.1.0', crs: { total: 5, byKind: {}, list: [{ kind: 'costreport', name: 'monthly', cluster: 'dop', state: 'ok', text: 'Ready yes · Priced' }] },
    clusters: [{ name: 'dop', own: true, ok: true, at: now - 60_000, crs: 3, controller: 'ready' }, { name: 'eks-staging', own: false, ok: true, at: now - 60_000, crs: 2, controller: 'ready' }],
    events: [ev(40 * 60_000, false, 'Reconciled', 'CostReport/monthly', 'priced 6 nodes')] }),
  op('alert-prom-staging', 'alert', 'Alert Operator', { version: 'v1.0.0', latest: '1.0.0', crs: { total: 132, byKind: {}, list: [] }, perHour: hours([2, 2, 3, 2, 2, 3, 2]), events24h: 16 }),
  op('subnet-aws-org', 'subnet', 'Subnet Operator', { health: 'bad', why: 'Subnet Operator is not installed in this cluster', clusters: [{ name: 'eks-staging', own: false, ok: false, at: now - 300_000, crs: 0, controller: null, error: 'not installed' }],
    controller: { seen: false, workloads: [], pods: [], restarts: 0 }, crs: { total: 0, byKind: {}, list: [] }, perHour: hours([]), events24h: 0, lastAt: now - 5 * 60_000 }),
  op('skt-staging', 'skt', 'SKT Operator', { health: 'unknown', why: 'not read yet', clusters: [], controller: { seen: false, workloads: [], pods: [], restarts: 0 }, crs: { total: 0, byKind: {}, list: [] }, perHour: hours([]), events24h: 0, lastAt: null }),
  op('am-main', 'alertmanager', 'Alertmanager', { health: 'warn', why: 'read 3 objects, 3 findings', clusters: [], crs: { total: 0, byKind: {}, list: [] }, controller: { seen: false, workloads: [], pods: [], restarts: 0 },
    alerts: { firing: 3, open: 3 }, page: '#op/alertmanager/am-main', docs: null, events: [ev(12 * 60_000, true, 'Finding · critical', 'am-main', 'NodeDiskFull on node-b', 'dop')] }),
] };
const AM_DASH = { source: 'am-main', type: 'alertmanager', enabled: true, read: { ok: true, at: now, objects: 3, findings: 3, firing: 3 }, listedAt: null,
  dashboard: { type: 'alertmanager', mode: 'pull', url: null, tiles: { firing: 3, critical: 1, warning: 2, info: 0, hosts: 2, resolved24h: 5 }, more: 0, resolved: [], hosts: [],
    firing: [{ finding: 51, key: 'a', alert: 'NodeDiskFull', severity: 'critical', level: 'critical', host: 'node-b', group: null, since: new Date(now - 50 * 60_000).toISOString(), resolvedAt: null, summary: '/var is 97% full', description: '', labels: {}, runbook: null, status: 'open', ticket: null, ticketUrl: null, task: null },
      { finding: 52, key: 'b', alert: 'HighLatency', severity: 'warning', level: 'medium', host: 'node-a', group: null, since: new Date(now - 20 * 60_000).toISOString(), resolvedAt: null, summary: 'p99 over 2 s', description: '', labels: {}, runbook: null, status: 'open', ticket: null, ticketUrl: null, task: null }] } };
const SOURCES = SUMMARY.operators.map((o) => ({ kind: 'Source', name: o.source, type: o.type, enabled: true, shared: false, waiting: [], ...(o.type === 'alertmanager' ? { read: { ok: true, at: now, objects: 3, findings: 3, firing: 3 } } : {}) }));
// past 12: 14 more operators over three clusters
const MANY = [...SUMMARY.operators, ...Array.from({ length: 14 }, (_, i) => {
  const type = ['ward', 'finops', 'alert', 'subnet', 'skt'][i % 5]!;
  const c = ['eu-prod', 'us-prod', 'staging'][i % 3]!;
  return op(`${type}-${c}-${i}`, type, `${type === 'skt' ? 'SKT' : type[0]!.toUpperCase() + type.slice(1)} Operator`, { clusters: [{ name: c, own: false, ok: true, at: now - 60_000, crs: 4, controller: 'ready' }], health: i === 5 ? 'bad' : 'ok', why: i === 5 ? 'controller not ready in staging' : 'read 4 objects, 0 findings' });
})];

const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map((v, i) => (c.startsWith('color(srgb') && i < 3 ? Number(v) * 255 : Number(v))); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim() && !e.closest('.off')).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return { r: Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100, t: e.className + ' ' + e.textContent.slice(0, 30) }; });
})()`;

describe.runIf(!!PW)('Settings → Infrastructure → Operators: the operators and alerts as tiles with a drawer; one line on Sources', () => {
  it('API summary, tiles, merged block, drawer, events filter, alerts, Esc, address, scale groups and search, contrast, 390', async () => {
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

      // ---- the API itself, unstubbed: one line per Source of the profile, nothing invented
      const api = await page.evaluate(async (t) => (await fetch('/api/operators/summary', { headers: { authorization: `Bearer ${t}` } })).json(), w.anna) as { own: string; operators: { source: string; type: string; health: string; resources: { cpu: unknown; memory: unknown; why: string }; perHour: number[]; docs: string | null }[] };
      expect(api.operators.map((o) => o.source).sort()).toEqual(['alert-prom-staging', 'finops-cost', 'skt-staging', 'subnet-aws-org', 'ward-security']);
      for (const o of api.operators) {
        expect(o.resources.cpu).toBeNull();
        expect(o.resources.memory).toBeNull();
        expect(o.resources.why).toMatch(/metrics\.k8s\.io/);
        expect(o.perHour).toHaveLength(24);
        expect(['ok', 'warn', 'bad', 'off', 'unknown']).toContain(o.health);
      }

      let summary: Sum = SUMMARY;
      let sources = SOURCES;
      await page.route('**/api/operators/summary', (r) => r.fulfill({ json: summary }));
      await page.route('**/api/operators/am-main/dashboard', (r) => r.fulfill({ json: AM_DASH }));
      await page.route('**/api/fleet', async (r) => { const resp = await r.fetch(); const j = await resp.json(); j.operators = [...j.operators.filter((o: { kind: string }) => o.kind !== 'Source'), ...sources]; await r.fulfill({ response: resp, json: j }); });
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      // ---- Sources: Systems and the folded 24 h line, nothing on top (owner 2026-12-22); only a failing operator is
      // named, one amber line, each a link to its details on Fleet
      await page.goto(`${w.url}/#sources`);
      await page.reload();
      await page.waitForSelector('[data-ops-failing]');
      expect(await page.locator('[data-op-tile], [data-op-block], [data-feed-summary], [data-jobs-line], [data-rail-workers], [data-src-rail]').count()).toBe(0);
      expect(await page.getAttribute('[data-ops-failing]', 'data-ops-failing')).toBe('1');
      expect(await page.getAttribute('[data-ops-failing] [data-op-failing=subnet-aws-org]', 'href')).toBe('#settings/infrastructure/operators/subnet-aws-org');
      expect(await page.getAttribute('[data-ops-failing] [data-ops-fleet]', 'href')).toBe('#settings/infrastructure/operators');
      expect((await page.textContent('[data-ops-failing]'))!.replace(/\s+/g, ' ')).toBe('subnet-aws-org is failing — Settings → Infrastructure → Operators →');
      // Systems right under it; the 24 h numbers as one line under Systems, the chart and tiles folded inside
      await page.waitForSelector('#systems');
      const order = await page.evaluate(() => ['[data-ops-failing]', '#systems', '[data-src-fold]'].map((q) => { const e = document.querySelector(q); return e ? Math.round(e.getBoundingClientRect().top + scrollY) : -1; }));
      expect(order[0]).toBeLessThan(order[1]!);
      if (order[2]! >= 0) {
        expect(order[1]).toBeLessThan(order[2]!);
        expect(await page.getAttribute('[data-src-fold]', 'open')).toBeNull();
        expect(await page.isVisible('[data-src-fold] [data-sources-chart]')).toBe(false);
        expect((await page.textContent('[data-src-line]'))!.replace(/\s+/g, ' ')).toMatch(/^Last 24 h: \S+ items? read · \S+ checks? · \S+ handed on · (\d+ of \d+ feeds failing · )?\d+ of \d+ feeds silent · \S+ failed — Details$/);
      }
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-sources-1440-dusk.png'), fullPage: true });
      await page.click('[data-ops-failing] [data-op-failing=subnet-aws-org]');
      await page.waitForSelector('[data-op-drawer].open');
      expect(await page.textContent('#opd-title')).toBe('subnet-aws-org');
      expect(page.url()).toMatch(/#settings\/infrastructure\/operators\/subnet-aws-org$/);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => location.hash === '#settings/infrastructure/operators');

      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.reload();
      await page.waitForSelector('[data-op-block] [data-op-tile=ward-security]');
      expect(await page.getAttribute('[data-set-item="infrastructure/operators"]', 'aria-current')).toBe('page');
      // dop itself: "dop", its kind "dop core"
      expect(await page.textContent('[data-op-tile=devops] [data-op-open]')).toBe('dop');
      expect(await page.textContent('[data-op-tile=devops] .opt-t small')).toBe('dop core');
      // grouping is offered on Fleet even with few: none, kind, cluster
      expect(await page.$$eval('[data-op-groupby]', (xs) => xs.map((x) => x.getAttribute('data-op-groupby')))).toEqual(['none', 'kind', 'cluster']);
      expect(await page.getAttribute('[data-op-groupby=none]', 'aria-pressed')).toBe('true');
      expect(await page.locator('[data-op-search]').count()).toBe(0);

      // ---- one section: the tiles; the list below is gone, the Source rows are not on the page
      expect(await page.locator('[data-op-block]').count()).toBe(1);
      expect(await page.locator('[data-kind=Source]').count()).toBe(0);
      expect(await page.locator('[data-feed^="Source/"]').count()).toBe(0);
      expect(await page.$$eval('[data-op-tile]', (xs) => xs.map((x) => x.getAttribute('data-op-tile')))).toEqual(['devops', 'kurwadb', ...SOURCES.map((s) => s.name)]);
      // a grid, not full-width rows: several tiles share a row
      const ys = await page.$$eval('[data-op-tile]', (xs) => xs.map((x) => Math.round(x.getBoundingClientRect().y)));
      expect(ys[1]).toBe(ys[0]);
      expect(await page.$eval('[data-op-tile=ward-security]', (x) => x.getBoundingClientRect().width)).toBeLessThan(420);
      const t = '[data-op-tile=ward-security]';
      expect(await page.getAttribute(`${t}`, 'data-health')).toBe('warn');
      expect(await page.textContent(`${t} [data-op-version]`)).toBe('v0.0.9');
      expect(await page.textContent(`${t} [data-op-update]`)).toBe('update 0.1.0');
      expect(await page.getAttribute(`${t} [data-op-clusters]`, 'data-op-clusters')).toBe('dop,dop-workers');
      expect(await page.getAttribute(`${t} [data-op-crs]`, 'data-op-crs')).toBe('41');
      expect(await page.getAttribute(`${t} [data-op-ev]`, 'data-op-ev')).toBe('15');
      expect(await page.textContent(`${t} [data-op-findings]`)).toBe('3 findings');
      expect(await page.textContent('[data-op-tile=am-main] [data-op-firing]')).toBe('3 firing');
      // a real Source of the profile: its feed state on the tile, a chip only when it is not flowing
      expect(await page.getAttribute(t, 'data-op-feed')).toBe('never');
      expect(await page.textContent(`${t} [data-op-feedchip]`)).toBe('feed off');
      // CPU and memory: no row of "—" on the tiles until there are numbers (the drawer says where they would come from)
      expect(await page.locator('[data-op-tile] [data-op-res]').count()).toBe(0);
      // every tile of the grid one height (owner 2026-12-25), dop core's short one too
      const dh = await page.$eval('[data-op-tile=devops]', (x) => x.getBoundingClientRect().height);
      expect(dh).toBe(await page.$eval(t, (x) => x.getBoundingClientRect().height));
      expect(await page.locator('[data-all-connected]').count()).toBe(0);
      // the sparkline gives the hour's count on hover
      const sp = page.locator(`${t} svg.spk`);
      const box = (await sp.boundingBox())!;
      await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2);
      await page.waitForSelector(`${t} [data-spk-tip].on`);
      expect(await page.textContent(`${t} [data-spk-tip]`)).toMatch(/^\d\d:00 5 events$/);
      // hovering the chart does not open the drawer, a click on it neither
      await sp.click();
      expect(await page.locator('[data-op-drawer].open').count()).toBe(0);

      // ---- the drawer
      await page.click(`${t} .opt-why`);
      await page.waitForSelector('[data-op-drawer].open');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-op-close'))).toBe('');
      expect(await page.getAttribute(`${t} [data-op-open]`, 'aria-expanded')).toBe('true');
      expect(await page.textContent('#opd-title')).toBe('ward-security');
      expect(await page.locator('[data-op-drawer] [data-op-event]').count()).toBe(5);
      const times = await page.$$eval('[data-op-drawer] [data-op-event] time', (xs) => xs.map((x) => Date.parse(x.getAttribute('datetime')!)));
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect(await page.textContent('[data-op-drawer] [data-op-event] time')).toMatch(/^\d\d:\d\d$|^[A-Z][a-z]{2} \d+ \d\d:\d\d$/);
      await page.click('[data-op-drawer] [data-op-evf=warn]');
      expect(await page.$$eval('[data-op-drawer] [data-op-event]', (xs) => xs.map((x) => x.getAttribute('data-warning')))).toEqual(['true', 'true', 'true']);
      expect(await page.getAttribute('[data-op-evf=warn]', 'aria-pressed')).toBe('true');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-op-evf'))).toBe('warn');
      await page.click('[data-op-drawer] [data-op-evf=all]');
      expect(await page.locator('[data-op-drawer] [data-op-event]').count()).toBe(5);
      expect(await page.getAttribute('[data-op-drawer] [data-op-cr]', 'data-state')).toBe('bad');
      expect(await page.textContent('[data-op-drawer] [data-op-pod]')).toContain('7 restarts');
      expect(await page.locator('[data-op-drawer] [data-op-workload]').count()).toBe(2);
      expect(await page.getAttribute('[data-op-drawer] [data-op-page]', 'href')).toBe('#op/ward/ward-security');
      expect(await page.getAttribute('[data-op-drawer] [data-op-docs]', 'href')).toBe('https://example.com/ward-operator/');
      expect(await page.textContent('[data-op-drawer] [data-op-res-why]')).toContain('metrics.k8s.io');
      expect(await page.textContent('[data-op-drawer] [data-op-res=cpu] .opr-v')).toBe('—');
      // the feed of the merged block: its switch and settings, in the drawer
      expect(await page.locator('[data-op-drawer] [data-feed="Source/ward-security"] [data-sw="Source/ward-security"]').count()).toBe(1);
      expect(await page.locator('[data-op-drawer] [data-feed="Source/ward-security"] [data-res="Source/ward-security"]').count()).toBe(1);
      // what the old Fleet card said: what it reads, who waits for it, its findings; its page and settings, no link back to Fleet
      expect(await page.textContent('[data-op-drawer] [data-op-reads]')).toContain('its objects in the cluster');
      expect(await page.getAttribute('[data-op-drawer] [data-op-waiting]', 'data-op-waiting')).toBe('0');
      expect(await page.getAttribute('[data-op-drawer] [data-op-settings=ward-security]', 'href')).toBe('#op/ward/ward-security/settings');
      expect(await page.locator('[data-op-drawer] [data-op-fleet]').count()).toBe(0);
      // Esc closes and gives the focus back to the tile
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-op-drawer]:not(.open)', { state: 'attached' });
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-op-open'))).toBe('ward-security');
      // keyboard: Enter on the name opens it
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-op-drawer].open');
      await page.click('[data-op-close]');

      // ---- dop itself: what the old DevOps card said, in its drawer
      await page.click('[data-op-open=devops]');
      await page.waitForSelector('[data-op-drawer].open [data-opd=now]');
      expect(await page.textContent('[data-op-drawer] [data-watches-link]')).toContain('Watches:');
      expect(await page.getAttribute('[data-op-drawer] [data-op-agents]', 'href')).toBe('#settings/ai/agents');
      await page.keyboard.press('Escape');

      // ---- an Alertmanager: its alerts in the drawer; from the old address of Sources, which lands on Fleet
      await page.goto(`${w.url}/#sources/operators/am-main`);
      await page.waitForSelector('[data-op-drawer].open [data-op-alerts=alertmanager]');
      expect(page.url()).toMatch(/#settings\/infrastructure\/operators\/am-main$/);
      expect(await page.$$eval('[data-op-drawer] [data-op-alert]', (xs) => xs.map((x) => x.getAttribute('data-op-alert')))).toEqual(['NodeDiskFull', 'HighLatency']);
      // its findings are on Inbox → Findings (Fleet → Findings until 2026-12-26), its group picked
      expect(await page.textContent('[data-op-drawer] [data-op-findings-link]')).toBe('Findings (3) →');
      expect(await page.textContent('[data-op-drawer]')).not.toContain('null');
      expect(await page.getAttribute('[data-op-drawer] [data-op-findings-link]', 'href')).toBe('#inbox/findings?group=alertmanager');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-fleet-1440-dusk-drawer-alerts.png') });
      await page.click('[data-op-drawer] [data-op-findings-link]');
      await page.waitForSelector('[data-itab=findings][aria-selected=true]');
      expect(page.url()).toMatch(/#inbox\/findings\?group=alertmanager$/);
      await page.waitForSelector('[data-op-drawer]:not(.open)', { state: 'attached' });
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-fleet-findings-1440-dusk.png') });
      await page.goto(`${w.url}/#settings/infrastructure/operators/am-main`);
      await page.waitForSelector('[data-op-drawer].open');
      await page.keyboard.press('Escape');
      // another page closes it
      await page.evaluate(() => { location.hash = '#settings/infrastructure/operators/ward-security'; });
      await page.waitForSelector('[data-op-drawer].open');
      await page.evaluate(() => { location.hash = '#settings/infrastructure/servers'; });
      await page.waitForSelector('[data-op-drawer]:not(.open)', { state: 'attached' });

      // ---- its dashboard: the icon itself and the glass "Dashboard" button at the bottom, on every tile (owner 2026-12-23,
      // 2026-12-25): dop's own page of the operator; no address set by hand, no dashboard link in the drawer's header
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.reload();
      await page.waitForSelector('[data-op-tile=ward-security] [data-op-dashbtn]');
      const dash = await page.$$eval('[data-op-tile]', (xs) => xs.map((x) => { const b = x.querySelector('.opt-h > a[data-op-dashbtn]') as HTMLAnchorElement | null;
        const c = x.querySelector('.opt-ft > a[data-op-dashctl]') as HTMLAnchorElement | null;
        return b && [x.getAttribute('data-op-tile'), b.getAttribute('href'), b.getAttribute('aria-label'), b.querySelector('.ob')?.getAttribute('data-op-glyph'), !!b.querySelector('.ob svg'), c && c.getAttribute('href') === b.getAttribute('href') && c.textContent === 'Dashboard', b.tabIndex, b.target]; }));
      expect(dash).toEqual([['devops', '#settings/infrastructure/health', 'Open dop dashboard', 'DO', true, true, 0, ''],
        ['kurwadb', '#op/kurwadb/acme', 'Open KurwaDB dashboard', 'KW', true, true, 0, ''],
        ...SOURCES.map((x) => [x.name, `#op/${x.type}/${x.name}`, `Open ${x.name} dashboard`, ({ skt: 'SK', subnet: 'SN', alert: 'AL', alertmanager: 'AM', finops: 'FO', ward: 'WD' } as Record<string, string>)[x.type], true, true, 0, ''])]);
      expect(await page.locator('[data-op-dash-add], [data-op-dash-open], [data-op-dash-field], [data-opd=dash], .opt-dash').count()).toBe(0);
      await page.click('[data-op-tile=ward-security] .opt-why');
      await page.waitForSelector('[data-op-drawer].open [data-op-page]');
      expect(await page.textContent('[data-op-drawer]')).not.toMatch(/Add a dashboard link|Its dashboard|Open dashboard/);
      expect(await page.locator('[data-op-drawer] .opd-h a, [data-op-drawer] .opd-h input').count()).toBe(0);
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-op-drawer]:not(.open)', { state: 'attached' });
      // the keyboard reaches it: Enter opens its dashboard, not the drawer
      await page.focus('[data-op-tile=ward-security] [data-op-dashbtn]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-op-dash=ward]');
      expect(page.url()).toMatch(/#op\/ward\/ward-security$/);
      // a click on the icon opens dop's page of it
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=finops-cost] [data-op-dashbtn]');
      await page.click('[data-op-tile=finops-cost] [data-op-dashbtn]');
      await page.waitForSelector('[data-op-dash=finops]');
      expect(page.url()).toMatch(/#op\/finops\/finops-cost$/);
      expect(await page.locator('[data-op-drawer].open').count()).toBe(0);

      // ---- contrast, both themes: body 7:1 where it is text to read, the small labels AA
      for (const theme of ['dark', 'light']) {
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        await page.goto(`${w.url}/#settings/infrastructure/operators/ward-security`);
        await page.reload();
        await page.waitForSelector('[data-op-drawer].open [data-op-event]');
        const body = await page.evaluate(contrastOf('.opt-n, .opt-why, .opd-evm, .opd-crt, .opd-kv dd, #opd-title')) as { r: number; t: string }[];
        expect(body.length).toBeGreaterThan(15);
        expect(body.filter((x) => x.r < 7), `${theme} body`).toEqual([]);
        const small = await page.evaluate(contrastOf('.opt-bl, .opt-t small, .opt-s, .opt-v, .opt-c, .opt-f span, [data-op-drawer] .opr-l, [data-op-drawer] .opr-v, .opd-ev time, .opd-kv dt, .pill, [data-op-drawer] .muted')) as { r: number; t: string }[];
        expect(small.length).toBeGreaterThan(20);
        expect(small.filter((x) => x.r < 4.5), `${theme} small`).toEqual([]);
      }
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));

      // ---- previews: current width 1440 (dusk, day), the drawer open
      if (SHOTS) {
        for (const theme of ['dark', 'light']) {
          await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
          await page.goto(`${w.url}/#settings/infrastructure/operators`);
          await page.reload();
          await page.waitForSelector('[data-op-tile=ward-security]');
          await page.screenshot({ path: join(SHOTS, `new-fleet-1440-${theme === 'dark' ? 'dusk' : 'day'}.png`) });
          await page.click('[data-op-open=ward-security]');
          await page.waitForSelector('[data-op-drawer].open [data-op-event]');
          await page.screenshot({ path: join(SHOTS, `new-fleet-1440-${theme === 'dark' ? 'dusk' : 'day'}-drawer.png`) });
          await page.keyboard.press('Escape');
        }
        await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      }

      // ---- past 12: a search box and groups by kind, folding; by cluster
      summary = { ...SUMMARY, operators: MANY };
      sources = MANY.map((o) => ({ kind: 'Source', name: String(o.source), type: String(o.type), enabled: true, shared: false, waiting: [] }));
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.reload();
      await page.waitForSelector('[data-op-search]');
      expect(await page.$$eval('[data-op-group]', (xs) => xs.map((x) => x.getAttribute('data-op-group')))).toEqual(['Alert Operator', 'Alertmanager', 'dop core', 'FinOps Operator', 'SKT Operator', 'Subnet Operator', 'Ward Operator'].sort((a, b) => a.localeCompare(b)));
      expect(await page.getAttribute('[data-op-group="Ward Operator"]', 'data-health')).toBe('bad');
      await page.click('[data-op-group="Ward Operator"]');
      expect(await page.getAttribute('[data-op-group="Ward Operator"]', 'aria-expanded')).toBe('false');
      expect(await page.locator('[data-op-g="Ward Operator"] [data-op-tile]').count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-op-group'))).toBe('Ward Operator');
      await page.click('[data-op-groupby=cluster]');
      expect(await page.$$eval('[data-op-group]', (xs) => xs.map((x) => x.getAttribute('data-op-group')))).toEqual(expect.arrayContaining(['eu-prod', 'us-prod', 'staging', 'dop']));
      expect(await page.locator('[data-op-g=eu-prod] [data-op-tile]').count()).toBe(5);
      await page.fill('[data-op-search]', 'subnet');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-op-search'))).toBe('');
      expect((await page.$$eval('[data-op-tile]', (xs) => xs.map((x) => x.getAttribute('data-op-type')))).every((x) => x === 'subnet')).toBe(true);
      await page.fill('[data-op-search]', 'nothing-like-this');
      await page.waitForSelector('[data-op-none]');
      await page.fill('[data-op-search]', '');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-fleet-1440-dusk-many-by-cluster.png'), fullPage: true });
      await page.click('[data-op-groupby=kind]');

      // ---- a phone: one column, the drawer full screen, nothing wider than the screen
      summary = SUMMARY;
      sources = SOURCES;
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.reload();
      await page.waitForSelector('[data-op-tile=ward-security]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const xs = await page.$$eval('[data-op-tile]', (ts) => ts.map((x) => Math.round(x.getBoundingClientRect().x)));
      expect(new Set(xs).size).toBe(1);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-fleet-390-dusk.png'), fullPage: true });
      await page.click('[data-op-open=ward-security]');
      await page.waitForSelector('[data-op-drawer].open [data-op-event]');
      const d = await page.$eval('[data-op-drawer]', (x) => { const r = x.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
      expect(d).toEqual({ x: 0, y: 0, w: 390, h: 844 });
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-fleet-390-dusk-drawer.png') });
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);

  it('a reason typed in the drawer survives the live redraws: the focus and the text stay, the switch sends it', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.goto(`${w.url}/#settings/infrastructure/operators/skt-staging`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      const row = '[data-op-drawer].open [data-op="Source/skt-staging"]';
      await page.waitForSelector(`${row} input`);
      const headers = { Authorization: `Bearer ${w.anna}`, 'Content-Type': 'application/json' };
      // another person's change: an audit event, so the page (and the drawer with it) is drawn again by itself
      const nudge = async (on: boolean) => {
        const r = await fetch(`${w.url}/api/settings/operators/Source/subnet-aws-org`, { method: 'POST', headers, body: JSON.stringify({ on, why: 'nudge' }) });
        expect(r.ok).toBe(true);
        await page.waitForTimeout(1800);
      };
      await page.focus(`${row} input`);
      await nudge(false);                       // lands while the field is focused and still empty
      await page.keyboard.type('kernel ');
      await nudge(true);                        // lands while half of the reason is typed
      await page.keyboard.type('upgrade');
      expect(await page.inputValue(`${row} input`)).toBe('kernel upgrade');
      expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('aria-label'))).toBe('why skt-staging');
      await page.click(`${row} button[data-sw]`);
      await page.waitForSelector('[data-op-drawer] [data-op="Source/skt-staging"][data-switch=off]');
      const ops = await (await fetch(`${w.url}/api/settings/operators`, { headers })).json() as { operators: { kind: string; name: string; changed?: { why?: string } }[] };
      expect(ops.operators.find((o) => o.kind === 'Source' && o.name === 'skt-staging')!.changed!.why).toBe('kernel upgrade');
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
