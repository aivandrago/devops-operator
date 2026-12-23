/**
 * The page of one entity of the knowledge tree in a real browser (SPEC §5.6.11): a click on a point of the map's sphere
 * opens a small card with "Open →", Enter opens it too, the entity page has its path (each part a link), five flip
 * tiles, its own sphere and every fact grouped with search and filters; Back finds the map turned as it was left;
 * contrast in both themes; a 390 px phone where the sphere folds away. Sample data only, a real serve.
 * With DOP_SHOTS=<dir> it also writes the previews (company and service pages, 1440 and 390, dusk and light).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openWorkspaceState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const DAY = 86_400_000;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-knode-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme, owners: [lee] }`,
    `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform, owners: [dana] }`,
    `${H('OrgUnit', 'storefront')}spec: { level: team, title: Storefront, parent: platform }`,
    `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  description: Invoices and payments\n  repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing }]\n  environments: [staging, prod]\n  dependsOn: [ledger]`,
    `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
    `${H('Service', 'gateway')}spec: { title: API gateway, team: storefront, dependsOn: [billing] }`,
    `${H('Service', 'shop')}spec: { title: Shop, team: storefront, dependsOn: [gateway] }`,
  ].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  // what is known: people's facts, one learned from a task, one an agent proposed, one not changed for 120 days
  const now = Date.now();
  const old = openWorkspaceState(join(dir, 'data'), 'acme', { now: () => now - 120 * DAY });
  old.knowledge('acme').addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD from the main branch.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  old.close();
  const st = openWorkspaceState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  const anna_ = { kind: 'person' as const, by: 'anna' };
  k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: { ...anna_, topic: 'rule' }, always: true });
  k.addFact({ node: 'org:acme-co', text: 'Incidents are reported in #incidents; the on-call lead answers within 15 minutes.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'org:platform', text: 'No platform changes on Fridays after 15:00.', status: 'confirmed', source: anna_, always: true });
  k.addFact({ node: 'org:payments', text: 'Payments on-call is reached in #pay-oncall.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'service:billing', text: 'Billing is owned by the payments team; dana is the lead.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'service:billing', text: 'To restart billing, run kubectl rollout restart deployment/billing, one replica at a time.', status: 'confirmed', source: { ...anna_, topic: 'howto' } });
  k.addFact({ node: 'service:billing', text: 'Billing writes invoices to the ledger service and reads prices from Postgres.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod runs three replicas behind the gateway.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'service:billing', text: 'Billing staging is reset every night at 02:00.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'service:billing', text: 'We decided to keep billing on a single region until Q3.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'service:billing', text: 'Billing migrations take about four minutes; plan deploys around them.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.72, origin: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy of billing', at: now - DAY } } });
  k.addFact({ node: 'service:billing', text: 'The billing node group takes about ten minutes to roll.', status: 'proposed', source: { kind: 'agent', by: 'terraform-specialist', task: 'PAY-1' } });
  k.addFact({ node: 'service:ledger', text: 'Ledger is append-only; never delete rows.', status: 'confirmed', source: anna_ });
  k.addFact({ node: 'service:gateway', text: 'The gateway terminates TLS for every public host.', status: 'confirmed', source: anna_ });
  k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: '4f1c2e9a7b', bytes: 900, chunks: [{ heading: 'Restart', text: 'kubectl rollout restart' }, { heading: 'Scale', text: 'kubectl scale' }] });
  k.setRepo({ service: 'billing', repo: 'gitea:acme/billing', commit: '4f1c2e9a7b', at: now - 3_600_000, ok: true, files: 1, chunks: 2, skipped: [], errors: [] });
  const src = { kind: 'task' as const, ref: 'PAY-1', title: 'Slow deploy of billing', at: now - DAY };
  k.upsertLearned({ kind: 'node', type: 'host', name: 'edge-1', title: 'edge-1', node: 'host:edge-1', status: 'accepted', confidence: 0.9, source: src, by: 'learn' });
  k.upsertLearned({ kind: 'edge', type: 'edge', name: 'runs-on', title: 'billing runs-on edge-1', node: 'service:billing', target: 'host:edge-1', rel: 'runs-on', status: 'accepted', confidence: 0.9, source: src, by: 'learn' });
  st.upsertTask({ key: 'PAY-1', workspace: 'acme', title: 'Slow deploy of billing', state: 'Done' });
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (path: string) => (await fetch(url + path, { headers: { Authorization: `Bearer ${anna}` } })).json() as Promise<any>;
  return { url, anna, call, stop: async () => { ac.abort(); await done; } };
}

const FINDING = { id: 11, workspace: 'acme', key: 'source:sec:billing-priv', kind: 'source', status: 'open', severity: 'high', ward: true, figure: 50, first: Date.now() - 5 * DAY, last: Date.now() - 600_000, seen: 4, hours: null,
  title: 'High: Privileged container · Deployment billing/api', proposal: 'Drop privileged; grant only the capabilities it needs.', service: 'billing',
  data: { source: 'sec', ward: 'wl-001-api', level: 'high', severity: 'high', checkID: 'WL-001', subject: 'Deployment billing/api' } };

/** Text colour against the first opaque background behind it: the WCAG ratio. */
const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim()).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100; });
})()`;
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const mapAt = (page: Page, id: string) => page.evaluate((i) => (document.querySelector('[data-knowledge-map] canvas') as HTMLCanvasElement & { kmapAt(id: string): { x: number; y: number; z: number } | null }).kmapAt(i), id);
const nodeAt = (page: Page, id: string) => page.evaluate((i) => (document.querySelector('[data-knode-sphere] canvas') as HTMLCanvasElement & { knodeAt(id: string): { x: number; y: number; z: number } | null }).knodeAt(i), id);
const onScreen = async (page: Page, sel: string, p: { x: number; y: number }) => { const r = (await page.locator(sel).boundingBox())!; return { x: r.x + p.x, y: r.y + p.y }; };

/** The previews: this page at 1440 and 390, dusk (the default) and light. */
async function shots(page: Page, name: string): Promise<void> {
  const vp = page.viewportSize()!;
  await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) { t.classList.remove('on'); (t as HTMLElement).style.display = 'none'; } });
  for (const theme of ['dark', 'light']) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.setAttribute('data-theme', t); }, theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(SHOTS!, `${name}-${width}-${theme === 'dark' ? 'dusk' : 'light'}.png`), fullPage: true });
    }
  }
  await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); document.documentElement.setAttribute('data-theme', 'dark'); });
  await page.setViewportSize(vp);
}

describe.runIf(!!PW)('the page of one entity of the knowledge tree', () => {
  it('sphere click → card → page; path; tiles; its sphere; all facts with filters; Back keeps the map; contrast; a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      // an open finding about billing, in the shape core sends (a source's findings close without a live operator)
      await page.route(/\/api\/knowledge\/node\/service\/billing(\?.*)?$/, safeRoute(async (r) => {
        const real = await (await r.fetch()).json() as Record<string, any>;
        await r.fulfill({ json: { ...real, findings: [FINDING], counts: { ...real.counts, findings: 1 } } });
      }));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // ---- the map: a click on a point opens a small card at it with "Open →"
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas[data-drawn]');
      await page.click('[data-kmap-node="org:payments"]');
      await page.waitForSelector('[data-kmap-pop]:not([hidden])');
      const pay = (await mapAt(page, 'org:payments'))!;
      const at = await onScreen(page, '[data-knowledge-map] canvas', pay);
      await page.click('[data-kmap-pop] .kpx');
      expect(await page.isHidden('[data-kmap-pop]')).toBe(true);
      await page.mouse.click(at.x, at.y);
      await page.waitForSelector('[data-kmap-pop]:not([hidden])');
      expect(await page.textContent('[data-kmap-pop]')).toContain('Payments');
      expect(await page.textContent('[data-kmap-pop]')).toMatch(/Team · \d+ facts/);
      expect(await page.getAttribute('[data-kmap-pop-open]', 'href')).toBe('#knowledge/node/team/payments');
      // the side card opens the page too, for every kind
      expect(await page.getAttribute('[data-kmap-open]', 'href')).toBe('#knowledge/node/team/payments');
      const before = await page.evaluate(() => { const k = eval('kmap'); return { yaw: k.yaw, pitch: k.pitch, zoom: k.zoom, sel: k.sel }; });
      // Enter on the focused sphere opens the page of the node in its card
      await page.focus('[data-knowledge-map] canvas');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-knode="org:payments"]');
      expect(page.url()).toMatch(/#knowledge\/node\/team\/payments$/);

      // ---- the team page: the path, five tiles, its own facts, then with everything below
      expect(await page.$$eval('[data-knode-crumbs] a', (xs) => xs.map((x) => [x.textContent, x.getAttribute('href')]))).toEqual([['Knowledge', '#knowledge'], ['Acme', '#knowledge/node/company/acme-co'], ['Platform', '#knowledge/node/department/platform']]);
      expect(await page.textContent('[data-knode-crumbs] [aria-current=page]')).toBe('Payments');
      expect(await page.locator('[data-knode-tiles] .kpi').count()).toBe(5);
      expect(await page.locator('[data-knode-fact]').count(), `${errors.join(' | ')}\n${(await page.textContent('[data-knode-facts]'))?.slice(0, 600)}`).toBe(1);
      expect(await page.textContent('[data-kpi=kn-people]')).toContain('dana');
      await page.check('[data-knode-below]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length > 5);
      expect(await page.textContent('[data-knode-factlist]')).toContain('Ledger is append-only');
      expect(await page.textContent('[data-knode-count]')).toContain('here and below');
      // its sphere: Payments in the middle, Platform above, its two services below
      expect(await page.$$eval('[data-knode-list] a', (xs) => xs.map((x) => x.getAttribute('data-knode-node')).sort())).toEqual(['org:platform', 'service:billing', 'service:ledger']);

      // ---- Back: the map as it was left (turn, zoom, the selected node)
      await page.goBack();
      await page.waitForSelector('[data-knowledge-map] canvas[data-drawn]');
      const after = await page.evaluate(() => { const k = eval('kmap'); return { yaw: k.yaw, pitch: k.pitch, zoom: k.zoom, sel: k.sel }; });
      expect(after).toEqual(before);
      expect(await page.isHidden('[data-kmap-pop]')).toBe(true);
      // a double click on billing goes straight to its page
      await page.click('[data-kmap-node="service:billing"]');
      await page.click('[data-kmap-pop] .kpx');
      const bill = await onScreen(page, '[data-knowledge-map] canvas', (await mapAt(page, 'service:billing'))!);
      await page.mouse.dblclick(bill.x, bill.y);
      await page.waitForSelector('[data-knode="service:billing"]');
      expect(page.url()).toMatch(/#knowledge\/node\/service\/billing$/);

      // ---- the service page: every fact grouped, its sources, filters, search, the environments
      const all = await page.$$eval('[data-knode-group]', (xs) => xs.map((x) => x.getAttribute('data-knode-group')));
      expect(all).toEqual(['identity', 'architecture', 'runbook', 'environments', 'decisions', 'learned']);
      expect(await page.locator('[data-knode-fact]').count()).toBe(9);
      expect(await page.textContent('[data-knode-fact] [data-fact-origin=PAY-1]')).toBe('PAY-1');
      expect(await page.textContent('[data-kpi=kn-facts] .kv')).toContain('9');
      expect(await page.textContent('[data-kpi=kn-facts]')).toContain('7 confirmed by people · 2 learned');
      expect(await page.textContent('[data-kpi=kn-work] .kv')).toContain('1');
      expect(await page.textContent('[data-kpi=kn-docs] .kv')).toContain('1');
      await page.click('[data-knode-filter=proposed]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 2);
      await page.click('[data-knode-filter=stale]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 1);
      expect(await page.textContent('[data-knode-fact] .kft')).toContain('Argo CD');
      expect(await page.locator('[data-knode-fact] [data-stale]').count()).toBe(1);
      await page.click('[data-knode-filter=learned]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 2);
      await page.click('[data-knode-filter=confirmed]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 7);
      await page.click('[data-knode-filter=all]');
      await page.fill('[data-knode-search]', 'replicas');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 1);
      expect(await page.textContent('[data-knode-fact] .kft')).toContain('three replicas');
      await page.fill('[data-knode-search]', '');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 9);
      await page.click('[data-knode-env=staging]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 1);
      expect(await page.textContent('[data-knode-fact] .kft')).toContain('staging');
      await page.click('[data-knode-env=all]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 9);
      // a click on a fact lights the node it is about on the sphere (the environment it sits on; a node its text names)
      await page.click('[data-knode-fact] .kft:has-text("three replicas")');
      expect(await page.getAttribute('[data-knode-sphere] canvas', 'data-lit')).toBe('service:billing/env:prod');
      await page.click('[data-knode-fact] .kft:has-text("writes invoices to the ledger")');
      expect(await page.getAttribute('[data-knode-sphere] canvas', 'data-lit')).toBe('service:ledger');
      // wide: the sphere stays in view while the facts scroll
      await page.evaluate(() => window.scrollTo(0, 900));
      const sph = (await page.locator('[data-knode-sphere]').boundingBox())!;
      expect(sph.y).toBeGreaterThanOrEqual(50);
      expect(sph.y).toBeLessThan(120);
      await page.evaluate(() => window.scrollTo(0, 0));
      // the fact actions dop has: Confirm a proposed fact (the same write path as everywhere)
      const agentFact = await page.$eval('[data-knode-fact][data-status=proposed] [data-fact-confirm]', (x) => x.getAttribute('data-fact-confirm'));
      await page.click(`[data-fact-confirm="${agentFact}"]`);
      await page.waitForSelector(`[data-knode-fact="${agentFact}"][data-status=confirmed]`);
      // its open finding with Mute, Ticket and Fix; its tasks; its docs
      expect(await page.$$eval('[data-flist=knode] [data-fact] .btn', (xs) => xs.map((x) => x.textContent))).toEqual(['Mute', 'Ticket', 'Fix']);
      expect(await page.textContent('[data-knode-tasks]')).toContain('PAY-1');
      expect(await page.textContent('[data-knode-docs]')).toContain('docs/runbook.md');

      // ---- its sphere: above, below, depends on, needed by, learned; chips; a click opens a card, Open → goes deeper
      expect(await page.$$eval('[data-knode-list] a', (xs) => xs.map((x) => x.getAttribute('data-knode-node')).sort())).toEqual(['host:edge-1', 'org:payments', 'service:billing/env:prod', 'service:billing/env:staging', 'service:billing/repo:gitea:acme/billing', 'service:gateway', 'service:ledger']);
      await page.click('[data-knode-rel-chip=depends-on]');
      expect(await page.$$eval('[data-knode-list] a:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-knode-node')))).toEqual(['service:ledger']);
      await page.click('[data-knode-rel-chip=all]');
      const led = await onScreen(page, '[data-knode-sphere] canvas', (await nodeAt(page, 'service:ledger'))!);
      await page.mouse.click(led.x, led.y);
      await page.waitForSelector('[data-knode-pop]:not([hidden])');
      expect(await page.textContent('[data-knode-pop]')).toContain('Ledger');
      expect(await page.textContent('[data-knode-pop]')).toContain('depends-on');
      await page.click('[data-knode-pop-open]');
      await page.waitForSelector('[data-knode="service:ledger"]');
      expect(await page.textContent('[data-knode-factlist]')).toContain('append-only');
      // the path: a click on the team
      await page.click('[data-crumb="org:payments"]');
      await page.waitForSelector('[data-knode="org:payments"]');
      // a learned host and an environment by its node id; an unknown one says so
      await page.goto(`${w.url}/#knowledge/node/host/edge-1`);
      await page.waitForSelector('[data-knode="host:edge-1"]');
      expect(await page.textContent('[data-knode-list]')).toContain('Billing API');
      await page.goto(`${w.url}/#knowledge/node/env/${encodeURIComponent('service:billing/env:prod')}`);
      await page.waitForSelector('[data-knode="service:billing/env:prod"]');
      expect(await page.$$eval('[data-knode-crumbs] a', (xs) => xs.map((x) => x.textContent))).toEqual(['Knowledge', 'Acme', 'Platform', 'Payments', 'Billing API']);
      await page.goto(`${w.url}/#knowledge/node/host/nowhere`);
      await page.waitForSelector('[data-knode-missing]');
      // the tree and the service's docs page lead here
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-knode-link="service:billing"]');
      expect(await page.getAttribute('[data-knode-link="service:billing"]', 'href')).toBe('#knowledge/node/service/billing');
      expect(await page.getAttribute('[data-service-link=billing]', 'href')).toBe('#knowledge/service/billing');

      // ---- contrast of the new parts, both themes
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.goto(`${w.url}/#knowledge/node/service/billing`);
        await page.reload();
        await page.waitForSelector('[data-knode-fact]');
        const ratios = await page.evaluate(contrastOf('.kcrumb a, .kcrumb b, .knode-h h1, .knode-h .muted, .kft, .kfm .muted, .kfm .key, .knode-l a, .knode-facts .kgrp h3, [data-knode-filter], [data-knode-search]')) as number[];
        expect(ratios.length).toBeGreaterThan(20);
        expect(Math.min(...ratios), theme).toBeGreaterThanOrEqual(4.5);
        const p = await onScreen(page, '[data-knode-sphere] canvas', (await nodeAt(page, 'service:ledger'))!);
        await page.mouse.click(p.x, p.y);
        await page.waitForSelector('[data-knode-pop]:not([hidden])');
        const pr = await page.evaluate(contrastOf('[data-knode-pop] b, [data-knode-pop] .muted')) as number[];
        expect(Math.min(...pr), `${theme} card`).toBeGreaterThanOrEqual(4.5);
      }

      // ---- previews
      if (SHOTS) {
        await page.goto(`${w.url}/#knowledge/node/company/acme-co`);
        await page.waitForSelector('[data-knode="org:acme-co"]');
        await page.check('[data-knode-below]');
        await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length > 10);
        await shots(page, 'knode-company');
        await page.goto(`${w.url}/#knowledge/node/service/billing`);
        await page.waitForSelector('[data-knode="service:billing"] [data-knode-fact]');
        await shots(page, 'knode-service');
        await page.goto(`${w.url}/#knowledge`);
        await page.waitForSelector('[data-knowledge-map] canvas[data-drawn]');
        await page.click('[data-kmap-node="service:billing"]');
        await page.waitForSelector('[data-kmap-pop]:not([hidden])');
        await page.screenshot({ path: join(SHOTS, 'knode-map-popover-1440-dusk.png') });
      }

      // ---- a phone: the sphere folds away behind a button, the facts take the width; nothing wider than the screen
      const phone = await b.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.goto(`${w.url}/`);
      await phone.fill('input[aria-label="API token"]', w.anna);
      await phone.click('button:has-text("Sign in")');
      await phone.waitForSelector('[data-profile-switcher] .psw-btn');
      await phone.goto(`${w.url}/#knowledge/node/service/billing`);
      await phone.waitForSelector('[data-knode-fact]');
      expect(await phone.isHidden('[data-knode-sphere] .knode-stage')).toBe(true);
      expect(await phone.isVisible('[data-knode-list]')).toBe(true);
      expect(await fits(phone)).toBe(true);
      const list = (await phone.locator('[data-knode-facts]').boundingBox())!;
      expect(list.width).toBeGreaterThan(330);
      await phone.click('[data-knode-sphere-toggle]');
      await phone.waitForSelector('[data-knode-sphere] .knode-stage', { state: 'visible' });
      expect(await phone.getAttribute('[data-knode-sphere-toggle]', 'aria-expanded')).toBe('true');
      expect(await fits(phone)).toBe(true);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
