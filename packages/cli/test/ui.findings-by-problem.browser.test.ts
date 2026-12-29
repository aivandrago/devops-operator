/**
 * Inbox → Findings by problem and the Fleet findings block of Inbox → Needs you (owner 2026-12-25), at scale: a
 * generated sample (made up) of 300 servers in 20 clusters, about 2,000 open findings of 46 problems from Ward,
 * Alertmanager and FinOps, served in the shape core sends (page.route; the groups by core's own findingGroups), the
 * rest a real serve. Sort, filter, unfold, the top 5 hosts, the page of one problem, the address; the Inbox block's 5
 * rows, their order, hidden with no finding, never counted in Needs you. Also the page with 10,000 findings.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the screenshots.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findingGroups, inboxRank } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fbp-'));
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
const D = 86_400_000;
let seed = 7;
const rnd = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
// 20 clusters: 12 production, 5 staging, 3 dev; 15 servers each
const REG = ['eu-west', 'eu-north', 'us-east', 'us-west', 'ap-south', 'ap-east'];
const CL = [...Array.from({ length: 12 }, (_, i) => ({ name: `${REG[i % 6]}-prod-${Math.floor(i / 6) + 1}`, env: 'production' })),
  ...Array.from({ length: 5 }, (_, i) => ({ name: `${REG[i]}-stage`, env: 'staging' })), ...Array.from({ length: 3 }, (_, i) => ({ name: `dev-${i + 1}`, env: 'dev' }))];
const SRV = CL.flatMap((c) => Array.from({ length: 15 }, (_, i) => ({ name: `${c.name}-n${String(i + 1).padStart(2, '0')}`, cluster: c.name, env: c.env })));
const servers = SRV.map((s) => ({ name: s.name, aliases: [], status: 'ok', why: [], machine: null, sources: ['prom'], findings: [], nodes: [{ cluster: s.cluster }], alertSources: [], alerts: [] }));
const clusters = CL.map((c) => ({ name: c.name, title: `Cluster ${c.name}`, read: true, state: 'ok', operators: [{ source: 'ward-sec', type: 'ward', read: true }], scopes: [], hosts: [],
  nodes: SRV.filter((s) => s.cluster === c.name).map((s) => ({ name: s.name, state: 'ok', facts: [['CPU', '16'], ['Memory', '64 GiB']] })), env: c.env }));
const subjects = [...CL.map((c) => ({ key: `cluster:${c.name}`, kind: 'cluster', name: c.name, env: c.env, from: `its labels env=${c.env}` })),
  ...SRV.map((s) => ({ key: `server:${s.name}`, kind: 'server', name: s.name, env: s.env, from: `node of cluster ${s.cluster}` }))];
const ENV = new Map(subjects.map((x) => [x.key, x.env]));
// 46 problems: Alertmanager alerts, Ward checks, FinOps savings
type Src = 'ward' | 'am' | 'fo';
const AM: [string, string][] = [['DiskFilling', 'high'], ['NodeHighCPU', 'medium'], ['ClockSkew', 'medium'], ['KubeletRestarts', 'high'], ['ContainerOOMKilled', 'high'], ['CertificateExpiresSoon', 'high'], ['PodCrashLooping', 'high'],
  ['NodeMemoryPressure', 'medium'], ['HighLatencyP99', 'medium'], ['ConntrackTableFull', 'high'], ['NetworkErrors', 'low'], ['InodesLow', 'medium'], ['SwapInUse', 'low'], ['NTPUnsynced', 'low'], ['LoadBalancerUnhealthy', 'high'], ['BackupMissed', 'high']];
const WD: [string, string][] = [['Privileged container', 'high'], ['No CPU or memory limits', 'medium'], ['Runs as root', 'medium'], ['hostPath volume', 'high'], ['Image tag latest', 'low'], ['No readiness probe', 'low'], ['Writable root filesystem', 'medium'],
  ['Secret in env variable', 'high'], ['Service account token mounted', 'low'], ['Host network', 'high'], ['Capabilities not dropped', 'medium'], ['Old kernel on node', 'medium'], ['SSH password login on', 'high'], ['Unpatched OpenSSL', 'high'],
  ['No network policy', 'medium'], ['Default namespace in use', 'low'], ['Pod security admission off', 'medium'], ['Exposed dashboard', 'high'], ['Kubelet anonymous auth', 'high'], ['Etcd not encrypted', 'medium']];
const FO: [string, string][] = [['right-size', 'medium'], ['idle-node', 'medium'], ['unattached-volume', 'low'], ['oversized-instance', 'low'], ['orphan-load-balancer', 'low'], ['old-snapshots', 'low'], ['spot-eligible', 'low'], ['unused-ip', 'low'], ['overprovisioned-replicas', 'low'], ['idle-gpu', 'medium']];
const RULES = [...AM.map(([l, s]) => ({ src: 'am' as Src, l, s })), ...WD.map(([l, s]) => ({ src: 'ward' as Src, l, s })), ...FO.map(([l, s]) => ({ src: 'fo' as Src, l, s }))]
  .map((r, i) => ({ ...r, trend: i % 5 === 0 ? 1 : i % 7 === 0 ? -1 : 0, prodOnly: i % 4 === 1, w: 0 }));
// a long tail: weights 1/(rank^0.9), ~2,000 findings in all, each a (problem, host) pair
const order = RULES.map((_, i) => i).sort(() => rnd() - 0.5);
order.forEach((ri, rank) => { RULES[ri]!.w = 1 / (rank + 1) ** 0.9; });
const W = RULES.reduce((a, r) => a + r.w, 0);
let fid = 5000;
type Fx = { id: number; key: string; kind: string; title: string; data: Record<string, unknown>; figure: number; hours: null; first: number; last: number; [k: string]: unknown };
const OPEN: Fx[] = RULES.flatMap((r, ri) => {
  const pool = SRV.filter((s) => !r.prodOnly || s.env === 'production');
  const n = Math.min(pool.length, Math.max(3, Math.round((r.w / W) * 2110)));
  const hosts = pool.slice().sort(() => rnd() - 0.5).slice(0, n);
  return hosts.map((s) => {
    const x = rnd();
    const age = r.trend > 0 ? x * x * 14 : r.trend < 0 ? 14 - x * x * 14 : x * 14;
    const first = now - age * D, last = now - rnd() * 3 * 3_600_000;
    const sev = r.s;
    const base = { workspace: 'acme', first, last, seen: 1 + Math.floor(rnd() * 9), hours: null, id: ++fid, status: 'open', severity: sev, figure: sev === 'high' ? 4 : sev === 'medium' ? 2 : 1, fixKind: 'pr' };
    if (r.src === 'am') return { ...base, kind: 'alert', key: `alert:prom-${s.env}:${r.l}:${s.name}`, title: `${r.l} on ${s.name}`, proposal: 'Follow the runbook of the alert.',
      data: { source: `prom-${s.env}`, alert: r.l, host: s.name, state: 'firing', severity: sev, labels: { cluster: s.cluster }, summary: `${r.l} for 10 minutes` } };
    if (r.src === 'ward') return { ...base, kind: 'source', key: `source:ward-sec:${s.cluster}/${ri}:${s.name}`, title: `${sev === 'high' ? 'High' : sev === 'medium' ? 'Medium' : 'Low'}: ${r.l} · Node ${s.name} in cluster ${s.cluster}`, proposal: 'Change the manifest where it is kept.',
      data: { source: 'ward-sec', checkID: `WD-${String(ri).padStart(3, '0')}`, level: sev, severity: sev, subject: `Node ${s.name}`, node: s.name, cluster: s.cluster } };
    return { ...base, kind: 'source', key: `source:cost:${s.cluster}/${ri}:${s.name}`, title: `${r.l} ${s.name}: ${Math.round(20 + rnd() * 300)} EUR a month`, proposal: 'Lower its requests.',
      data: { source: 'cost', by: 'finops', saving: r.l, target: s.name, node: s.name, cluster: s.cluster, monthly: 40, severity: sev } };
  });
});
const envOf = (h: string, c: string) => ENV.get(`server:${h}`) ?? ENV.get(`cluster:${c}`);
/** What core answers to GET /api/findings/groups for these findings. */
const groupsOf = (list: Fx[], u: URL) => {
  const hp = u.searchParams.get('hosts') ?? '5';
  const g = findingGroups(list as unknown as Parameters<typeof findingGroups>[0], { now, hosts: hp === 'all' ? 'all' : Number(hp), envOf });
  const problems = g.rules.length;
  if (u.searchParams.get('order') === 'inbox') g.rules.sort(inboxRank);
  const limit = u.searchParams.get('limit');
  return { ...g, problems, rules: limit === null ? g.rules : g.rules.slice(0, Number(limit)) };
};
const findingsOf = (list: Fx[], u: URL) => JSON.stringify({ findings: (u.searchParams.get('status') ?? 'open') === 'open' ? list : [], muted: [], person: true, tracker: null, dryRun: true, mayFile: true,
  autoFile: { rule: null, on: false, next: [], interrupted: [], today: 0, perDay: 0 } });

type Page = import('playwright-core').Page;
const hash = (page: Page) => page.evaluate(() => decodeURIComponent(location.hash));
const attrs = (page: Page, sel: string, a: string) => page.$$eval(sel, (xs, n) => xs.map((x) => x.getAttribute(n)!), a);

describe.runIf(!!PW)('Inbox → Findings by problem, and the Fleet findings block of Needs you', () => {
  it('sort, filter, unfold, the top 5, all hosts of a problem, the address; the Inbox block; 10,000 findings', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      let list = OPEN;
      const J: Record<string, string> = { '/api/fleet/servers': JSON.stringify({ servers, addresses: [] }), '/api/fleet/clusters': JSON.stringify({ clusters }),
        '/api/prod': JSON.stringify({ status: 'green', count: 0, problems: [], muted: [], production: [], since: now, checkedAt: now, subjects }) };
      for (const [p, body] of Object.entries(J)) await page.route((u) => u.pathname === p, (r) => r.fulfill({ body, contentType: 'application/json' }));
      await page.route((u) => u.pathname === '/api/findings', (r) => r.fulfill({ body: findingsOf(list, new URL(r.request().url())), contentType: 'application/json' }));
      const groupAsks: string[] = [];
      await page.route((u) => u.pathname === '/api/findings/groups', (r) => { const u = new URL(r.request().url()); groupAsks.push(u.search); return r.fulfill({ json: groupsOf(list, u) }); });
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });
      const G = groupsOf(OPEN, new URL('http://x/?hosts=all'));
      expect(G.rules.length).toBe(46);
      expect(OPEN.length).toBeGreaterThan(1800);
      const shot = async (name: string, o: { full?: boolean; el?: string } = {}) => {
        if (!SHOTS) return;
        await page.mouse.move(0, 0);
        if (o.el) { await page.locator(o.el).first().screenshot({ path: join(SHOTS, `${name}.png`) }); return; }
        await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: !!o.full });
      };

      // ---- the page: the first 12 problems, most hosts first, the first one unfolded with its top 5 hosts
      await page.goto(`${w.url}/#inbox/findings`);
      await page.reload();
      await page.waitForSelector('[data-blk=by-problem] [data-fd-list] .fd-row');
      expect(groupAsks.at(-1)).toBe('?hosts=all');
      expect(await page.locator('[data-blk=cloud]').count()).toBe(0);
      expect(await page.isVisible('[data-pattern-tiles]')).toBe(true);
      const rows = () => attrs(page, '[data-fd-list] > .fd-row', 'data-fd-rule');
      expect(await rows()).toEqual(G.rules.slice(0, 12).map((g) => g.key));
      expect(await page.getAttribute('[data-fd-rest]', 'data-fd-rest')).toBe('34');
      expect(await page.textContent('[data-fd-rest] > summary')).toMatch(/^Everything else: 34 problems, \d[\d,]* findings on \d+ hosts$/);
      expect(await page.textContent('[data-fd-sum]')).toContain(`${OPEN.length.toLocaleString('en-US')} open findings · 46 problems · `);
      const top = G.rules[0]!;
      expect(await page.getAttribute(`[data-fd-rule="${top.key}"]`, 'open')).toBe('');
      expect(await attrs(page, `[data-fd-top="${top.key}"] [data-fd-top-host]`, 'data-fd-top-host')).toEqual(top.hosts.slice(0, 5).map((x) => x.host));
      expect(await page.textContent(`[data-fd-rule="${top.key}"] > summary [data-fd-hosts]`)).toContain(`${top.hostN} hosts`);
      expect(await page.textContent(`[data-fd-rule="${top.key}"] > summary .fd-cl`)).toBe(`${top.clusters} clusters`);
      expect(await page.getAttribute(`[data-fd-rule="${top.key}"] > summary [data-fd-trend]`, 'data-fd-trend')).toBe(String(top.wk - top.prev));
      expect(await page.locator(`[data-fd-rule="${top.key}"] > summary [data-spk]`).count()).toBe(1);
      expect(await page.textContent(`[data-fd-all="${top.key}"]`)).toBe(`All ${top.hostN} hosts with this problem →`);
      // the proposals and their actions stay below, folded (owner 2026-12-28) until opened
      await page.click('[data-fold-toggle=proposals]');
      await page.waitForSelector('[data-blk=proposals] [data-findings] [data-finding] [data-fa-fix]');
      await shot('findings-page-top');
      // a click unfolds a row; the keyboard: rows take the focus, Enter unfolds
      const second = G.rules[1]!.key, third = G.rules[2]!.key;
      await page.click(`[data-fd-rule="${second}"] > summary`);
      await page.waitForSelector(`[data-fd-rule="${second}"][open] [data-fd-top-host]`);
      await page.focus(`[data-fd-rule="${third}"] > summary`);
      await page.keyboard.press('Enter');
      await page.waitForSelector(`[data-fd-rule="${third}"][open]`);
      await page.keyboard.press('Enter');
      await page.waitForSelector(`[data-fd-rule="${third}"]:not([open])`);
      await page.$eval(`[data-fd-rule="${second}"]`, (e) => { e.scrollIntoView({ block: 'start' }); scrollBy(0, -80); });
      await shot('findings-row-unfolded');
      // the rest unfolds to its rows
      await page.click('[data-fd-rest] > summary');
      await expect.poll(() => page.locator('[data-fd-rest] .fd-row').count()).toBe(34);

      // ---- the sort chips work, and stay in the address
      const sorted = (cmp: (a: typeof top, b: typeof top) => number) => G.rules.slice().sort(cmp).slice(0, 12).map((g) => g.key);
      await page.click('[data-fd-sort=rising]');
      expect(await page.getAttribute('[data-fd-sort=rising]', 'aria-pressed')).toBe('true');
      expect(await hash(page)).toBe('#inbox/findings?sort=rising');
      const rise = (g: typeof top) => g.wk - g.prev;
      expect(await rows()).toEqual(sorted((a, b) => rise(b) - rise(a) || b.wk - a.wk || b.hostN - a.hostN || a.label.localeCompare(b.label)));
      const trends = (await attrs(page, '[data-fd-list] > .fd-row > summary [data-fd-trend]', 'data-fd-trend')).map(Number);
      expect(trends).toEqual(trends.slice().sort((x, y) => y - x));
      expect(trends[0]).toBeGreaterThan(0);
      await page.click('[data-fd-sort=severity]');
      expect(await rows()).toEqual(sorted((a, b) => b.sev - a.sev || b.hostN - a.hostN || b.n - a.n || a.label.localeCompare(b.label)));
      expect(new Set(await attrs(page, '[data-fd-list] > .fd-row > summary [data-fd-sev]', 'data-fd-sev'))).toEqual(new Set(['high']));
      await page.click('[data-fd-sort=newest]');
      expect(await rows()).toEqual(sorted((a, b) => b.newest - a.newest || b.hostN - a.hostN || a.label.localeCompare(b.label)));
      expect(await hash(page)).toBe('#inbox/findings?sort=newest');
      await page.click('[data-fd-sort=hosts]');
      expect(await hash(page)).toBe('#inbox/findings');
      expect(await rows()).toEqual(G.rules.slice(0, 12).map((g) => g.key));

      // ---- the filter: a problem's name or a host's
      await page.fill('[data-fd-filter]', 'diskfill');
      await expect.poll(rows).toEqual(['am:DiskFilling']);
      expect(await hash(page)).toBe('#inbox/findings?q=diskfill');
      expect(await page.locator('[data-fd-rest]').count()).toBe(0);
      const host = 'us-east-prod-1-n07';
      const withHost = G.rules.filter((g) => g.hosts.some((x) => x.host.includes(host)));
      expect(withHost.length).toBeGreaterThan(1);
      await page.fill('[data-fd-filter]', host);
      await expect.poll(async () => (await rows()).length + await page.evaluate(() => Number(document.querySelector('[data-fd-rest]')?.getAttribute('data-fd-rest') ?? 0))).toBe(withHost.length);
      await page.fill('[data-fd-filter]', 'no such thing');
      await page.waitForSelector('[data-fd-none]');
      expect(await page.textContent('[data-fd-none]')).toBe('No problem or host matches "no such thing".');
      // the address brings sort and filter back after a reload
      await page.fill('[data-fd-filter]', 'Disk');
      await page.click('[data-fd-sort=severity]');
      expect(await hash(page)).toBe('#inbox/findings?sort=severity&q=Disk');
      await page.reload();
      await page.waitForSelector('[data-fd-list] .fd-row');
      expect(await page.getAttribute('[data-fd-sort=severity]', 'aria-pressed')).toBe('true');
      expect(await page.inputValue('[data-fd-filter]')).toBe('Disk');
      expect(await rows()).toEqual(G.rules.filter((g) => g.label.toLowerCase().includes('disk') || g.hosts.some((x) => x.host.toLowerCase().includes('disk'))).map((g) => g.key));
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('[data-fd-list] .fd-row');

      // ---- all hosts of a problem: every host, each finding with Discuss, Fix, Mute, Ticket
      // (the rows unfolded by hand stay as they were left: unfold the top one again if it was folded)
      if (await page.getAttribute(`[data-fd-rule="${top.key}"]`, 'open') === null) await page.click(`[data-fd-rule="${top.key}"] > summary`);
      await page.click(`[data-fd-all="${top.key}"]`);
      await page.waitForSelector(`[data-fd-rule-view="${top.key}"]`);
      expect(await hash(page)).toBe(`#inbox/findings?rule=${top.key}`);
      expect(await page.textContent('[data-blk=problem] .blkh')).toContain(top.label);
      expect(await page.getAttribute('[data-fd-rule-view] [data-fd-hosts]', 'data-fd-hosts')).toBe(String(top.hostN));
      const card = `[data-fd-rule-list] [data-fd-host="${top.hosts[0]!.host}"]`;
      for (const a of ['[data-discuss]', '[data-fa-mute]', '[data-fa-ticket]', '[data-fa-fix]', '[data-fsel]']) expect(await page.locator(`${card} ${a}`).count(), a).toBe(1);
      expect(await attrs(page, '[data-fd-rule-list] > [data-fd-host]', 'data-fd-host')).toEqual(top.hosts.slice(0, 50).map((x) => x.host));
      while (await page.locator('[data-pat-more=rule]').count()) await page.click('[data-pat-more=rule]');
      expect(new Set(await attrs(page, '[data-fd-rule-list] > [data-fd-host]', 'data-fd-host')).size).toBe(top.hostN);
      expect(await page.locator('[data-fd-rule-list] [data-finding]').count()).toBe(top.n);
      // a Mute opens its form there
      await page.click(`${card} [data-fa-mute]`);
      await page.waitForSelector(`${card} [data-mute-form] [data-mute-reason]`);
      await page.evaluate(() => scrollTo(0, 0));
      await shot('findings-all-hosts');
      // the address holds the problem: a reload keeps it; the breadcrumb goes back to all problems
      await page.reload();
      await page.waitForSelector(`[data-fd-rule-view="${top.key}"]`);
      await page.click('[data-fd-back]');
      await page.waitForSelector('[data-fd-list] .fd-row');
      expect(await hash(page)).toBe('#inbox/findings');
      // a problem no longer open says so
      await page.goto(`${w.url}/#inbox/findings?rule=am:NoSuchAlert`);
      await page.waitForSelector('[data-fd-gone]');

      // ---- the Inbox: three numbers, at most 5 problems by the ranking, not counted in Needs you
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-fd-inbox]');
      expect(groupAsks.at(-1)).toBe('?hosts=0&order=inbox&limit=5');
      const ib = G.rules.slice().sort(inboxRank);
      expect(await attrs(page, '[data-fd-inbox] [data-fd-ib-rule]', 'data-fd-ib-rule')).toEqual(ib.slice(0, 5).map((g) => g.key));
      // the ranking: severity first, then rising this week, then hosts
      const r5 = ib.slice(0, 5);
      for (let i = 1; i < 5; i++) {
        const [a, c] = [r5[i - 1]!, r5[i]!];
        expect(a.sev > c.sev || (a.sev === c.sev && (a.wk - a.prev > c.wk - c.prev || (a.wk - a.prev === c.wk - c.prev && a.hostN >= c.hostN)))).toBe(true);
      }
      expect(await page.getAttribute('[data-fd-inbox]', 'data-fd-inbox')).toBe(String(OPEN.length));
      expect(await page.getAttribute('[data-fd-ib-new]', 'data-fd-ib-new')).toBe(String(G.new24));
      expect(await page.textContent('[data-fd-ib-hosts]')).toBe(`${G.hosts} hosts in ${G.clusters} clusters`);
      expect(await page.textContent('[data-fd-ib-rest]')).toBe('Everything else: 41 problems on the full page.');
      expect(await page.getAttribute('[data-fd-ib-page]', 'href')).toBe('#inbox/findings');
      // not counted: Needs you is still "Nothing needs you", the tab has no number
      expect(await page.getAttribute('[data-needs-top]', 'data-n')).toBe('0');
      expect(await page.textContent('[data-needs-top]')).toBe('Nothing needs you');
      expect(await page.locator('[data-itab=needs] [data-need-count]').count()).toBe(0);
      // below the rows of Needs you (the production row stays on top of them)
      expect(await page.$eval('[data-fd-inbox]', (e) => !!(document.querySelector('[data-needs-top]')!.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
      await shot('inbox-block', { el: '[data-fd-inbox]' });
      await shot('inbox-needs-you');
      // Open goes to the page of that problem
      await page.click(`[data-fd-ib-open-rule="${ib[0]!.key}"]`);
      await page.waitForSelector(`[data-fd-rule-view="${ib[0]!.key}"]`);

      // ---- dark, and a phone
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.goto(`${w.url}/#inbox/findings`);
      await page.reload();
      await page.waitForSelector('[data-fd-list] .fd-row');
      await page.$eval('[data-blk=by-problem]', (e) => { e.scrollIntoView({ block: 'start' }); scrollBy(0, -70); });
      await shot('findings-dark');
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-fd-inbox]');
      await shot('inbox-block-dark', { el: '[data-fd-inbox]' });
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#inbox/findings`);
      await page.reload();
      await page.waitForSelector('[data-fd-list] .fd-row');
      // the rows stack: nothing wider than the screen
      expect(await page.$eval('[data-blk=by-problem]', (e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      const sum = await page.$eval(`[data-fd-rule="${top.key}"] > summary`, (e) => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height }; });
      expect(sum.w).toBeLessThanOrEqual(390);
      expect(sum.h).toBeGreaterThan(60);
      await page.$eval('[data-blk=by-problem]', (e) => { e.scrollIntoView({ block: 'start' }); scrollBy(0, -60); });
      await shot('findings-phone');
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-fd-inbox]');
      expect(await page.$eval('[data-fd-inbox]', (e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      await shot('inbox-block-phone', { el: '[data-fd-inbox]' });
      await page.setViewportSize({ width: 1440, height: 900 });

      // ---- no open finding: no block; Needs you as before
      list = [];
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-needs-top]');
      await page.waitForTimeout(300);
      expect(await page.locator('[data-fd-inbox]').count()).toBe(0);
      expect(await page.textContent('[data-needs-top]')).toBe('Nothing needs you');
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('[data-fd-none]');
      expect(await page.textContent('[data-fd-none]')).toBe('No open findings.');

      // ---- 10,000 findings: the page and the Inbox stay quick (core groups them; the page sorts and filters)
      list = Array.from({ length: 5 }, (_, k) => OPEN.map((f) => ({ ...f, id: f.id + (k + 1) * 100_000, key: `${f.key}:${k}` }))).flat();
      expect(list.length).toBeGreaterThan(9000);
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.waitForSelector('[data-infra-table=places]');
      let t = Date.now();
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('[data-fd-list] .fd-row');
      const pageMs = Date.now() - t;
      t = Date.now();
      await page.fill('[data-fd-filter]', 'n0');
      await page.waitForFunction(() => location.hash.includes('q=n0'));
      const filterMs = Date.now() - t;
      await page.fill('[data-fd-filter]', '');
      t = Date.now();
      await page.click('[data-fd-sort=rising]');
      const sortMs = Date.now() - t;
      t = Date.now();
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-fd-inbox]');
      const inboxMs = Date.now() - t;
      process.stdout.write(`\nfindings by problem, ${list.length} findings: page ${pageMs} ms, filter ${filterMs} ms, sort ${sortMs} ms, inbox ${inboxMs} ms\n`);
      expect(pageMs).toBeLessThan(15_000);
      expect(filterMs).toBeLessThan(2000);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 300_000);
});
