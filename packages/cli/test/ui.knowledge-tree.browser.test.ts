/**
 * The Tree tab of Knowledge in a real browser (SPEC §5.6): a hierarchical tree with connector lines, chevrons, kind
 * icons, counters and a health dot; the tree the whole width, a selected node's page in a drawer from the right (the
 * page makes room on a wide screen, a phone gets it full screen; × and Esc close it, Back opens it again, a live redraw
 * keeps it, the Map keeps its drawing when it opens and closes); keyboard (↑ ↓ ← → Enter Esc /); a search
 * that opens the ancestors of its matches and dims the rest; selection, folds and scroll in the address (Back and
 * Forward); the Map (a horizontal tidy tree); 500+ nodes; a 390 px phone. Sample data only, a real serve.
 * With DOP_SHOTS=<dir> it also writes the previews (1440 dusk and day, 390 dusk, the 500-node tree, the Map).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const ONLY_SHOTS = process.env.DOP_TREE_SHOTS_ONLY === '1';
type Page = import('playwright-core').Page;
const DAY = 86_400_000;

/** A sample company: three departments, six teams, a dozen services with environments and links; `big` adds ~480 generated services. */
async function world(big = false) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ktree-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  const docs: string[] = [
    `${H('OrgUnit', 'northwind')}spec: { level: company, title: Northwind, owners: [lee] }`,
    `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: northwind }`,
    `${H('OrgUnit', 'product')}spec: { level: department, title: Product, parent: northwind }`,
    `${H('OrgUnit', 'data')}spec: { level: department, title: Data, parent: northwind }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: product, owners: [dana] }`,
    `${H('OrgUnit', 'storefront')}spec: { level: team, title: Storefront, parent: product }`,
    `${H('OrgUnit', 'identity')}spec: { level: team, title: Identity, parent: platform }`,
    `${H('OrgUnit', 'infra')}spec: { level: team, title: Infrastructure, parent: platform }`,
    `${H('OrgUnit', 'analytics')}spec: { level: team, title: Analytics, parent: data }`,
    `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  description: Invoices and payments\n  environments: [staging, prod]\n  dependsOn: [ledger, auth]`,
    `${H('Service', 'ledger')}spec: { title: Ledger, team: payments, environments: [prod] }`,
    `${H('Service', 'payouts')}spec: { title: Payouts, team: payments, dependsOn: [ledger] }`,
    `${H('Service', 'gateway')}spec: { title: API gateway, team: storefront, dependsOn: [billing, auth] }`,
    `${H('Service', 'shop')}spec: { title: Shop, team: storefront, dependsOn: [gateway, search], environments: [staging, prod] }`,
    `${H('Service', 'search')}spec: { title: Search, team: storefront }`,
    `${H('Service', 'auth')}spec: { title: Auth, team: identity, environments: [prod] }`,
    `${H('Service', 'sso')}spec: { title: Single sign-on, team: identity, dependsOn: [auth] }`,
    `${H('Service', 'clusters')}spec: { title: Clusters, team: infra }`,
    `${H('Service', 'ci')}spec: { title: CI runners, team: infra }`,
    `${H('Service', 'warehouse')}spec: { title: Warehouse, team: analytics, dependsOn: [ledger] }`,
    `${H('Service', 'reports')}spec: { title: Reports, team: analytics, dependsOn: [warehouse] }`,
  ];
  if (big) {
    for (let d = 0; d < 4; d++) {
      docs.push(`${H('OrgUnit', `region-${d}`)}spec: { level: department, title: Region ${d + 1}, parent: northwind }`);
      for (let t = 0; t < 5; t++) {
        docs.push(`${H('OrgUnit', `r${d}-team-${t}`)}spec: { level: team, title: Region ${d + 1} team ${t + 1}, parent: region-${d} }`);
        for (let s = 0; s < 24; s++) docs.push(`${H('Service', `r${d}-t${t}-svc-${s}`)}spec: { title: Service ${d + 1}.${t + 1}.${s + 1}, team: r${d}-team-${t}${s ? `, dependsOn: [r${d}-t${t}-svc-0]` : ''} }`);
      }
    }
  }
  writeFileSync(join(agents, 'knowledge.yaml'), docs.join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const now = Date.now();
  const st = openProfileState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  const p = { kind: 'person' as const, by: 'anna' };
  const learned = { kind: 'learned' as const, by: 'learn', confidence: 0.8, origin: { kind: 'task' as const, ref: 'PAY-1', title: 'Slow deploy of billing', at: now - DAY } };
  k.addFact({ node: 'org:northwind', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: { ...p, topic: 'rule' }, always: true });
  k.addFact({ node: 'org:platform', text: 'No platform changes on Fridays after 15:00.', status: 'confirmed', source: p, always: true });
  k.addFact({ node: 'org:payments', text: 'Payments on-call is reached in #pay-oncall.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD from the main branch.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:billing', text: 'Billing writes invoices to the ledger and reads prices from Postgres.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod runs three replicas behind the gateway.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:billing', text: 'Billing migrations take about four minutes.', status: 'confirmed', source: learned });
  k.addFact({ node: 'service:billing', text: 'The billing node group takes about ten minutes to roll.', status: 'proposed', source: { kind: 'agent', by: 'terraform-specialist', task: 'PAY-1' } });
  k.addFact({ node: 'service:ledger', text: 'Ledger is append-only; never delete rows.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:gateway', text: 'The gateway terminates TLS for every public host.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:gateway', text: 'Gateway rate limits are set per tenant.', status: 'confirmed', source: learned });
  k.addFact({ node: 'service:shop', text: 'The shop is cached at the edge for 60 seconds.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:auth', text: 'Auth tokens live 15 minutes; refresh tokens 30 days.', status: 'confirmed', source: p });
  k.addFact({ node: 'service:auth', text: 'The signing keys rotate every 90 days; [to fill: who rotates them].', status: 'proposed', source: { kind: 'import', by: 'template' } });
  k.addFact({ node: 'service:search', text: 'The search index is rebuilt nightly.', status: 'confirmed', source: p, expires: now - DAY });
  k.addFact({ node: 'service:warehouse', text: 'Warehouse loads run hourly.', status: 'confirmed', source: learned });
  k.addFact({ node: 'service:warehouse', text: 'Warehouse keeps 13 months of history.', status: 'proposed', source: learned });
  k.addFact({ node: 'service:clusters', text: 'Every cluster runs the same base image.', status: 'confirmed', source: p });
  // a task's scratchpad: on its task's page, not listed under the tree
  k.addFact({ node: 'task:FIX-6', text: 'FIX-6 runs against the staging copy only.', status: 'confirmed', source: p });
  if (big) for (let i = 0; i < 60; i++) k.addFact({ node: `service:r${i % 4}-t${i % 5}-svc-${i % 24}`, text: `Generated fact number ${i}.`, status: i % 7 ? 'confirmed' : 'proposed', source: p });
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  return { url, anna, stop: async () => { ac.abort(); await done; } };
}

/** The gaps tasks asked about, in the shape core sends: one open on Auth. */
const GAPS = { total: 2, open: 1, nodes: [{ node: 'service:auth', where: 'Auth', asked: 2, open: 1, recent: [] }] };

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}
const theme = (page: Page, t: 'dark' | 'light') => page.evaluate((x) => { localStorage.setItem('dop-theme', x); document.documentElement.setAttribute('data-theme', x); }, t);
const shot = async (page: Page, name: string, full = true) => {
  await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) { t.classList.remove('on'); (t as HTMLElement).style.display = 'none'; } });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS!, `${name}.png`), fullPage: full });
};
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
/** Text colour against the first opaque background behind it: the WCAG ratio. */
const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim() && !e.closest('[data-dim]')).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100; });
})()`;
const rows = (page: Page) => page.$$eval('[data-tree] [data-node]', (xs) => xs.map((x) => x.getAttribute('data-node')));
/** Redraws by themselves, as live news makes them. */
const burst = (page: Page) => page.evaluate(async () => {
  const w = window as unknown as { refresh(byItself?: boolean): Promise<void> };
  await Promise.all(Array.from({ length: 5 }, () => w.refresh(true)));
  await new Promise((r) => setTimeout(r, 300));
});
const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;
const active = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-node]')?.getAttribute('data-node') ?? null);

describe.runIf(!!PW && !ONLY_SHOTS)('the knowledge tree', () => {
  it('rows with lines, chevrons, icons, counters, health; the drawer; folds; keyboard; search; Back and Forward; + Fact; Map; contrast', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route((u) => u.pathname === '/api/knowledge/gaps', (r) => r.fulfill({ json: GAPS }));
      await signIn(page, w);
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-tree] [data-node="org:northwind"]');

      // ---- render: a tree (role tree, items with levels), lines, chevrons, an icon each; services folded with their environments
      expect(await page.getAttribute('[data-tree]', 'role')).toBe('tree');
      const all = await rows(page);
      expect(all[0]).toBe('org:northwind');
      expect(all).toEqual(expect.arrayContaining(['org:platform', 'org:payments', 'service:billing', 'service:ledger', 'service:reports']));
      expect(all.some((x) => x!.includes('/env:'))).toBe(false);
      expect(all.indexOf('org:payments')).toBeLessThan(all.indexOf('service:billing'));
      expect(await page.getAttribute('[data-node="service:billing"]', 'aria-level')).toBe('4');
      expect(await page.getAttribute('[data-node="service:billing"]', 'aria-expanded')).toBe('false');
      expect(await page.getAttribute('[data-node="org:payments"]', 'aria-expanded')).toBe('true');
      expect(await page.locator('[data-tree] .kt-g i.end').count()).toBeGreaterThan(4);
      expect(await page.locator('[data-tree] .kt-g i.tee').count()).toBeGreaterThan(4);
      expect(await page.locator('[data-tree] .kt-ic svg').count()).toBe(all.length);
      // counters as chips: facts · learned · to review · gaps; the health dot: an expired fact is bad, a blank or an open gap waits
      expect(await page.getAttribute('[data-node="service:billing"] [data-counts]', 'data-counts')).toBe('4/1/0');
      expect(await page.textContent('[data-node="service:billing"] .kt-chips')).toBe('4 facts2 learned1 to review');
      expect(await page.textContent('[data-node="service:auth"] .kt-chips')).toContain('1 gap');
      expect(await page.getAttribute('[data-node="service:search"] [data-health]', 'data-health')).toBe('bad');
      expect(await page.getAttribute('[data-node="service:auth"] [data-health]', 'data-health')).toBe('warn');
      expect(await page.getAttribute('[data-node="service:auth"] [data-health]', 'aria-label')).toBe('1 starter fact to fill in · 1 open question');
      expect(await page.$('[data-node="service:ledger"] [data-health]')).toBeNull();
      // nothing chosen: no drawer, the tree has the whole width; the first row takes the keys
      expect(await page.$('[data-tree] [aria-selected=true]')).toBeNull();
      expect(await page.getAttribute('[data-node="org:northwind"]', 'tabindex')).toBe('0');
      expect(await page.isVisible('[data-tree-pane]')).toBe(false);
      const wide = (await box(page, '.kt-left')).width;
      expect(wide).toBeGreaterThan(1250);
      // the Overview's numbers on top, in one low row (the same tiles, each opens its view); no scratchpad line below
      const tiles = '[data-knowledge-tiles] > .kpi';
      expect(await page.$$eval(tiles, (xs) => xs.map((x) => x.getAttribute('data-kpi')))).toEqual(['k-services', 'k-learned', 'k-review', 'k-themes', 'k-gaps']);
      expect(await page.getAttribute('[data-knowledge-tiles] [data-kpi=k-services] [data-flip-open]', 'href')).toBe('#knowledge/tree');
      expect(await page.getAttribute('[data-knowledge-tiles] [data-kpi=k-learned] [data-flip-open]', 'href')).toBe('#knowledge/learned');
      expect(await page.getAttribute('[data-knowledge-tiles] [data-kpi=k-review] [data-flip-open]', 'href')).toBe('#knowledge/review/details');
      expect(await page.getAttribute('[data-knowledge-tiles] [data-kpi=k-gaps] [data-flip-open]', 'href')).toBe('#inbox/needs');
      // the number is the link (the low row has little room for the back's list)
      expect(await page.$$eval('[data-knowledge-tiles] [data-kstat-open]', (xs) => xs.map((x) => [x.getAttribute('data-kstat-open'), x.getAttribute('href')]))).toEqual([
        ['k-services', '#knowledge/tree'], ['k-learned', '#knowledge/learned'], ['k-review', '#knowledge/review/details'], ['k-themes', '#inbox/findings'], ['k-gaps', '#inbox/needs']]);
      expect(await page.textContent('[data-knowledge-tiles] [data-kpi=k-gaps]')).toMatch(/Gaps\s*1\s*of 2 asked/);
      const tb = await page.$$eval(tiles, (xs) => xs.map((x) => { const r = x.getBoundingClientRect(); return [Math.round(r.y), Math.round(r.height)]; }));
      expect(new Set(tb.map((t) => t[0])).size).toBe(1);
      expect(Math.max(...tb.map((t) => t[1]))).toBeLessThan(120);
      expect(tb[0]![0] + tb[0]![1]).toBeLessThan((await box(page, '.kt-left')).y);
      expect(await page.textContent('main')).not.toContain('scratchpad');
      expect(await page.textContent('main')).not.toContain('FIX-6');

      // ---- a click selects: its page in the drawer, its dependencies under the row, a new history entry
      const len0 = await page.evaluate(() => history.length);
      await page.click('[data-node="service:billing"] .kt-ic');
      await page.waitForSelector('[data-tree-pane] [data-knode="service:billing"]');
      expect(page.url()).toMatch(/#knowledge\/tree\/service%3Abilling$/);
      expect(await page.$('[data-tree-pane] [data-knode-back]')).toBeNull();
      // the drawer at the right edge; on a wide screen the page makes room for it (nothing of the tree under it)
      const dr = await box(page, '[data-tree-pane]');
      expect(dr.x + dr.width).toBeGreaterThan(1420);
      expect(dr.width).toBeGreaterThan(500);
      const lt1 = await box(page, '.kt-left');
      expect(lt1.x + lt1.width).toBeLessThanOrEqual(dr.x);
      expect(await page.textContent('[data-tree-drawer-kind]')).toBe('Service');
      expect(await page.getAttribute('[data-tree-drawer-open]', 'href')).toBe('#knowledge/node/service/billing');
      expect(await page.isVisible('[data-tree-pane] [data-knode-open]')).toBe(false);
      // the node beside the tree is calm: no form until asked, one line of numbers, the links folded, empty sections one line
      expect(await page.isVisible('[data-tree-pane] [data-fact-form]')).toBe(false);
      expect(await page.textContent('[data-tree-pane] [data-knode-line]')).toMatch(/^5 facts · no docs · no open findings · learned now · owners? /);
      expect(await page.$('[data-tree-pane] [data-knode-tiles]')).toBeNull();
      expect(await page.getAttribute('[data-tree-pane] [data-knode-links]', 'open')).toBeNull();
      expect(await page.textContent('[data-tree-pane] [data-knode-none]')).toBe('No gaps, findings or recent tasks.');
      await page.click('[data-tree-pane] [data-knode-add]');
      await page.waitForFunction(() => document.activeElement?.hasAttribute('data-fact-text'));
      // the tree stays in view while the page scrolls (the drawer scrolls inside itself)
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      expect(await page.evaluate(() => scrollY)).toBeGreaterThan(100);
      expect(await page.evaluate(() => { const b = document.querySelector('[data-tree-pane] .kt-db')!; return b.scrollHeight > b.clientHeight; })).toBe(true);
      await page.waitForTimeout(100);
      const lt = (await page.locator('.kt-left').boundingBox())!;
      expect(lt.y).toBeGreaterThan(40); expect(lt.y + lt.height).toBeLessThanOrEqual(1000);
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => history.length)).toBe(len0 + 1);
      expect(await page.getAttribute('[data-node="service:billing"]', 'aria-selected')).toBe('true');
      expect(await page.textContent('[data-tree-deps="service:billing"]')).toBe('depends on → Ledger, Auth · needed by ← API gateway');
      expect(await page.isVisible('[data-tree-deps="service:billing"]')).toBe(true);
      // a dependency is a link on the tree
      await page.click('[data-tree-deps="service:billing"] [data-dep="service:ledger"]');
      await page.waitForSelector('[data-tree-pane] [data-knode="service:ledger"]');
      await page.goBack();
      await page.waitForSelector('[data-tree-pane] [data-knode="service:billing"]');
      expect(await page.getAttribute('[data-node="service:billing"]', 'aria-selected')).toBe('true');
      await page.goForward();
      await page.waitForSelector('[data-tree-pane] [data-knode="service:ledger"]');
      expect(await page.getAttribute('[data-node="service:ledger"]', 'aria-selected')).toBe('true');
      // the path above the node's page selects on the tree; only the menu is a nav
      expect(await page.$$eval('[data-tree-pane] [data-knode-crumbs] a', (xs) => xs.map((x) => x.textContent))).toEqual(['Northwind', 'Product', 'Payments']);
      await page.click('[data-tree-pane] [data-crumb="org:payments"]');
      await page.waitForSelector('[data-tree-pane] [data-knode="org:payments"]');
      expect(await page.getAttribute('[data-node="org:payments"]', 'aria-selected')).toBe('true');
      expect(await page.locator('nav a[href="#knowledge"]').count()).toBe(1);

      // ---- the drawer stays through live redraws; × closes it (a step: Back opens it again), the tree the whole width; Esc closes it
      await burst(page);
      expect(await page.isVisible('[data-tree-pane] [data-knode="org:payments"]')).toBe(true);
      expect(page.url()).toMatch(/#knowledge\/tree\/org%3Apayments$/);
      await page.click('[data-tree-drawer-close]');
      await page.waitForSelector('[data-tree-pane]', { state: 'hidden' });
      expect(page.url()).toMatch(/#knowledge\/tree$/);
      expect(await page.$('[data-tree] [aria-selected=true]')).toBeNull();
      expect(await active(page)).toBe('org:payments');
      expect((await box(page, '.kt-left')).width).toBeCloseTo(wide, 0);
      await burst(page);
      expect(await page.isVisible('[data-tree-pane]')).toBe(false);
      await page.goBack();
      await page.waitForSelector('[data-tree-pane] [data-knode="org:payments"]');
      expect(await page.isVisible('[data-tree-pane]')).toBe(true);
      await page.click('[data-tree-pane] .knode-h h1');
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-tree-pane]', { state: 'hidden' });
      expect(await active(page)).toBe('org:payments');
      await page.goBack();
      await page.waitForSelector('[data-tree-pane] [data-knode="org:payments"]');

      // ---- folds: the chevron opens a service's environments; Collapse all, Level 2, Expand all; Back undoes a bulk fold
      await page.click('[data-tree-toggle="service:billing"]');
      await page.waitForSelector('[data-node="service:billing/env:prod"]');
      expect(page.url()).toContain('open=service%3Abilling');
      await page.click('[data-tree-toggle="service:billing"]');
      await page.waitForSelector('[data-node="service:billing/env:prod"]', { state: 'detached' });
      await page.click('[data-tree-all=fold]');
      await page.waitForFunction(() => document.querySelectorAll('[data-tree] [data-node]').length === 1);
      expect(await page.textContent('[data-tree-below="org:northwind"]')).toMatch(/^\d+ below$/);
      await page.click('[data-tree-level="2"]');
      await page.waitForSelector('[data-node="org:payments"]');
      expect(await page.$('[data-node="service:billing"]')).toBeNull();
      await page.click('[data-tree-all=open]');
      await page.waitForSelector('[data-node="service:billing/env:prod"]');
      await page.goBack();
      await page.waitForSelector('[data-node="service:billing/env:prod"]', { state: 'detached' });
      expect(await page.$('[data-node="service:billing"]')).toBeNull();
      await page.goBack();
      await page.waitForFunction(() => document.querySelectorAll('[data-tree] [data-node]').length === 1);
      await page.goBack(); // before Collapse all
      await page.waitForSelector('[data-node="service:billing"]');

      // ---- keyboard: ↓ ↑ move, ← to the parent and folds, → opens, Enter opens the page
      await page.goto(`${w.url}/#knowledge/tree/service%3Abilling`);
      await page.waitForSelector('[data-tree-pane] [data-knode="service:billing"]');
      await page.focus('[data-node="service:billing"]');
      await page.keyboard.press('ArrowDown');
      expect(await active(page)).toBe('service:ledger');
      await page.waitForSelector('[data-tree-pane] [data-knode="service:ledger"]');
      expect(page.url()).toMatch(/service%3Aledger$/);
      await page.keyboard.press('ArrowUp');
      expect(await active(page)).toBe('service:billing');
      await page.keyboard.press('ArrowRight');
      await page.waitForSelector('[data-node="service:billing/env:prod"]');
      await page.keyboard.press('ArrowLeft');
      await page.waitForSelector('[data-node="service:billing/env:prod"]', { state: 'detached' });
      await page.keyboard.press('ArrowLeft');
      expect(await active(page)).toBe('org:payments');
      await page.keyboard.press('ArrowLeft');
      await page.waitForSelector('[data-node="service:billing"]', { state: 'detached' });
      expect(await page.getAttribute('[data-node="org:payments"]', 'aria-expanded')).toBe('false');
      await page.keyboard.press('ArrowRight');
      await page.waitForSelector('[data-node="service:billing"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-knode="org:payments"] [data-knode-crumbs]');
      expect(page.url()).toMatch(/#knowledge\/node\/team\/payments$/);
      await page.goBack();
      await page.waitForSelector('[data-tree] [data-node="org:payments"][aria-selected=true]');

      // ---- search: "/" focuses it; matches lit, their ancestors open, the rest dim; "only matches" hides the rest; Back keeps it
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('/');
      expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-tree-find'))).toBe(true);
      await page.click('[data-tree-all=fold]');
      await page.waitForFunction(() => document.querySelectorAll('[data-tree] [data-node]').length === 1);
      await page.fill('[data-tree-find]', 'ledger');
      await page.waitForSelector('[data-node="service:ledger"][data-hit]');
      expect(await page.textContent('[data-node="service:ledger"] mark')).toBe('Ledger');
      expect(await page.getAttribute('[data-node="org:payments"]', 'aria-expanded')).toBe('true');
      expect(await page.$('[data-node="org:payments"][data-dim]')).toBeNull();
      expect(await page.$('[data-node="service:billing"][data-dim]')).not.toBeNull();
      expect(await page.textContent('[data-tree-sum]')).toBe('1 match');
      await page.check('[data-tree-only]');
      await page.waitForSelector('[data-node="service:billing"]', { state: 'detached' });
      expect(await rows(page)).toEqual(['org:northwind', 'org:product', 'org:payments', 'service:ledger']);
      expect(page.url()).toContain('find=ledger');
      await page.press('[data-tree-find]', 'Enter');
      await page.waitForSelector('[data-tree-pane] [data-knode="service:ledger"]');
      await page.fill('[data-tree-find]', 'nothing like it');
      await page.waitForSelector('[data-tree-nomatch]');
      await page.press('[data-tree-find]', 'Escape');
      await page.waitForSelector('[data-tree] [data-node="org:northwind"]');
      await page.uncheck('[data-tree-only]');

      // ---- + Fact on a row: the quick add beside the tree, set to that node, focused; the row's counts follow
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-node-add-fact="org:identity"]');
      await page.click('[data-node-add-fact="org:identity"]');
      await page.waitForFunction(() => (document.querySelector('[data-tree-pane] [data-fact-form] [data-fact-node]') as HTMLElement & { value: string } | null)?.value === 'org:identity');
      await page.waitForFunction(() => document.activeElement?.hasAttribute('data-fact-text'));
      await page.keyboard.type('Identity is reached at #identity-help.');
      await page.click('[data-fact-add]');
      await page.waitForSelector('[data-node="org:identity"] [data-counts="1/0/0"]');
      await page.waitForSelector('[data-tree-pane] [data-knode="org:identity"]');

      // ---- the Map: the same tree as a tidy tree, a click selects, + and − zoom, Back to the Tree
      await page.click('[data-tree-as=map]');
      await page.waitForSelector('[data-ktree-map] [data-map-node="org:northwind"]');
      expect(page.url()).toContain('show=map');
      const shown = await page.evaluate(() => (window as unknown as { dopKTree: { state(): { shown: number } } }).dopKTree.state().shown);
      expect(await page.locator('[data-ktree-map] [data-map-node]').count()).toBe(shown);
      await page.click('[data-ktree-map] [data-map-node="service:gateway"] circle.c');
      await page.waitForSelector('[data-tree-pane] [data-knode="service:gateway"]');
      expect(await page.getAttribute('[data-map-node="service:gateway"]', 'class')).toContain('sel');
      // the Map beside the drawer, the selected node in sight; closing gives it the width back without moving the drawing
      const mb = await box(page, '[data-ktree-map]');
      const pb = await box(page, '[data-tree-pane]');
      expect(mb.x + mb.width).toBeLessThanOrEqual(pb.x + 1);
      const gb = await box(page, '[data-map-node="service:gateway"] circle.c');
      expect(gb.x).toBeGreaterThan(mb.x); expect(gb.x + gb.width).toBeLessThan(mb.x + mb.width);
      const t1 = await page.getAttribute('[data-map-g]', 'transform');
      await page.click('[data-tree-drawer-close]');
      await page.waitForSelector('[data-tree-pane]', { state: 'hidden' });
      await page.waitForTimeout(150);
      expect((await box(page, '[data-ktree-map]')).width).toBeGreaterThan(mb.width + 300);
      expect(await page.getAttribute('[data-map-g]', 'transform')).toBe(t1);
      await page.goBack();
      await page.waitForSelector('[data-tree-pane] [data-knode="service:gateway"]');
      await page.waitForTimeout(150);
      expect(await page.getAttribute('[data-map-g]', 'transform')).toBe(t1);
      const before = await page.getAttribute('[data-map-g]', 'transform');
      await page.click('[data-map-zoom=in]');
      expect(await page.getAttribute('[data-map-g]', 'transform')).not.toBe(before);
      await page.goBack(); // the node before gateway, still on the Map
      await page.waitForSelector('[data-ktree-map] [data-map-node="org:identity"].sel', { state: 'attached' });
      await page.goBack(); // the Tree again
      await page.waitForSelector('[data-tree] [data-node="org:northwind"]');
      expect(await page.isVisible('[data-ktree-map]')).toBe(false);
      // a double click opens a fold on the Map
      await page.click('[data-tree-as=map]');
      await page.dblclick('[data-ktree-map] [data-map-node="service:billing"] circle.c');
      await page.waitForSelector('[data-ktree-map] [data-map-node="service:billing/env:prod"]');
      await page.click('[data-tree-as=tree]');

      // ---- contrast, both themes
      for (const t of ['light', 'dark'] as const) {
        await theme(page, t);
        await page.goto(`${w.url}/#knowledge/tree/service%3Abilling`);
        await page.reload();
        await page.waitForSelector('[data-tree-deps="service:billing"]');
        const ratios = await page.evaluate(contrastOf('.kt-name, .kt-chip, .kt-deps a, .kt-deps span, .kt-below, .kt-sum, .kt-act a, .kt-only, .kt-bar .seg button, .kt-bar .linkish')) as number[];
        expect(ratios.length).toBeGreaterThan(30);
        expect(Math.min(...ratios), t).toBeGreaterThanOrEqual(4.5);
      }
      await theme(page, 'dark');

      // ---- a phone: the tree as an indented list; a tap opens the drawer over the whole screen, × or Back comes back
      const phone = await b.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      phone.on('pageerror', (e) => errors.push(e.message));
      await signIn(phone, w);
      await phone.goto(`${w.url}/#knowledge/tree`);
      await phone.waitForSelector('[data-tree] [data-node="service:billing"]');
      expect(await phone.isVisible('[data-tree-pane]')).toBe(false);
      expect(await fits(phone)).toBe(true);
      // the numbers row scrolls sideways on a phone, the page does not
      expect(await phone.$$eval('[data-knowledge-tiles] > .kpi', (xs) => new Set(xs.map((x) => Math.round(x.getBoundingClientRect().y))).size)).toBe(1);
      expect(await phone.$eval('[data-knowledge-tiles]', (e) => e.scrollWidth > e.clientWidth)).toBe(true);
      await phone.click('[data-node="service:billing"] .kt-name');
      await phone.waitForSelector('[data-tree-pane] [data-knode="service:billing"] [data-knode-crumbs]');
      const pd = await box(phone, '[data-tree-pane]');
      expect(pd.x).toBeLessThan(1); expect(pd.y).toBeLessThan(1); expect(pd.width).toBeGreaterThan(388);
      expect(await fits(phone)).toBe(true);
      await phone.click('[data-tree-drawer-close]');
      await phone.waitForSelector('[data-tree-pane]', { state: 'hidden' });
      await phone.click('[data-node="service:billing"] .kt-name');
      await phone.waitForSelector('[data-tree-pane] [data-knode="service:billing"]');
      await phone.goBack();
      await phone.waitForSelector('[data-tree-pane]', { state: 'hidden' });
      await phone.waitForSelector('[data-tree] [data-node="service:billing"]');
      expect(await fits(phone)).toBe(true);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);

  it('500+ nodes: folded big branches, fast draws, search, scroll kept over Back, the Map', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world(true);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w);
      let t0 = Date.now();
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-tree] [data-node="org:northwind"]');
      const first = Date.now() - t0;
      const n = (await page.evaluate(() => fetch('/api/knowledge').then((r) => r.json()))).nodes.length as number;
      expect(n).toBeGreaterThan(500);
      // a team with 24 services is folded to one line until opened
      expect(await page.textContent('[data-tree-below="org:r0-team-0"]')).toBe('24 below');
      expect(await page.$('[data-node="service:r0-t0-svc-7"]')).toBeNull();
      expect(await page.getAttribute('[data-node="org:r0-team-0"] [data-tree-fold]', 'data-tree-fold')).toBe('org:r0-team-0');
      await page.click('[data-tree-toggle="org:r0-team-0"]');
      await page.waitForSelector('[data-node="service:r0-t0-svc-7"]');
      // everything open: every node a row
      t0 = Date.now();
      await page.click('[data-tree-all=open]');
      await page.waitForFunction((k) => document.querySelectorAll('[data-tree] [data-node]').length === k, n);
      const expandAll = Date.now() - t0;
      const drawAll = Number(await page.getAttribute('[data-tree]', 'data-draw-ms'));
      // the scroll is kept for Back: scrolled down, a row picked, Back
      await page.$eval('.kt-scroll', (e) => { e.scrollTop = 3000; });
      await page.waitForTimeout(300);
      const row = page.locator('[data-tree] [data-node]').nth(110);
      const id = await row.getAttribute('data-node');
      await row.locator('.kt-ic').click();
      await page.waitForSelector(`[data-tree-pane] [data-knode="${id}"]`);
      await page.$eval('.kt-scroll', (e) => { e.scrollTop = 0; });
      await page.waitForTimeout(300);
      await page.goBack();
      await page.waitForFunction(() => Math.abs(document.querySelector('.kt-scroll')!.scrollTop - 3000) < 40);
      // a search over 500: matches and their ancestors open
      t0 = Date.now();
      await page.fill('[data-tree-find]', 'Service 3.4.17');
      await page.waitForSelector('[data-node="service:r2-t3-svc-16"][data-hit]');
      const find = Date.now() - t0;
      await page.fill('[data-tree-find]', '');
      // the Map of every node
      t0 = Date.now();
      await page.click('[data-tree-as=map]');
      await page.waitForFunction((k) => document.querySelectorAll('[data-ktree-map] [data-map-node]').length === k, n);
      const map = Date.now() - t0;
      const mapDraw = Number(await page.getAttribute('[data-ktree-map]', 'data-draw-ms'));
      console.log(`ktree 500+: ${n} nodes · first page ${first} ms · expand all ${expandAll} ms (rows drawn in ${drawAll} ms) · search ${find} ms · map ${map} ms (drawn in ${mapDraw} ms)`);
      expect(drawAll).toBeLessThan(1500);
      expect(mapDraw).toBeLessThan(1500);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});

/** The owner's live numbers (2026-12-30): long words on two tiles, so one tile could stretch the row. */
const LONG_GAPS = { total: 21, open: 8, nodes: [{ node: 'service:auth', where: 'Auth', asked: 21, open: 8, recent: [] }] };
const LONG_THEMES = { cloud: [{ key: 'cost', label: '9.35 EUR of 10.07 EUR a month in cluster dop-work-prod, the biggest spender of all of them', count: 51 }] };

describe.runIf(!!PW && !ONLY_SHOTS)('the knowledge stats tiles: one size on Overview and Tree', () => {
  it('the same tiles at the same height on both pages, at 1440 and 390; long words clamped', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route((u) => u.pathname === '/api/knowledge/gaps', (r) => r.fulfill({ json: LONG_GAPS }));
      await page.route((u) => u.pathname === '/api/improve', (r) => r.fulfill({ json: LONG_THEMES }));
      await signIn(page, w);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); document.documentElement.setAttribute('data-theme', 'haze'); });
      const tag = process.env.DOP_TILES_TAG || 'after';
      const sizes = async () => page.$$eval('[data-knowledge-tiles] > .kpi', (xs) => xs.map((x) => { const r = x.getBoundingClientRect(); return { k: x.getAttribute('data-kpi'), y: Math.round(r.y), h: Math.round(r.height), text: (x.querySelector('.face.front') as HTMLElement).innerText.replace(/\s+/g, ' ').trim() }; }));
      for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        const seen: Record<string, Awaited<ReturnType<typeof sizes>>> = {};
        for (const [name, hash] of [['overview', '#knowledge'], ['tree', '#knowledge/tree']] as const) {
          await page.goto(`${w.url}/${hash}`);
          await page.waitForSelector('[data-knowledge-tiles] [data-kpi=k-themes]');
          await page.waitForTimeout(400);
          if (SHOTS && width === 1440) await shot(page, `${tag}-${name}-haze-1440`, false);
          seen[name] = await sizes();
        }
        const [o, t] = [seen.overview!, seen.tree!];
        // the same five tiles with the same words, one row, one height, the same on both pages
        expect(o.map((x) => x.k), `${width}`).toEqual(['k-services', 'k-learned', 'k-review', 'k-themes', 'k-gaps']);
        expect(t.map((x) => x.k), `${width}`).toEqual(o.map((x) => x.k));
        expect(t.map((x) => x.text), `${width}`).toEqual(o.map((x) => x.text));
        for (const xs of [o, t]) { expect(new Set(xs.map((x) => x.y)).size, `${width} one row`).toBe(1); expect(new Set(xs.map((x) => x.h)).size, `${width} one height`).toBe(1); }
        expect(t[0]!.h, `${width} same height on both pages`).toBe(o[0]!.h);
        expect(o[0]!.h).toBeLessThan(130);
        expect(o.find((x) => x.k === 'k-gaps')!.text).toMatch(/8 of 21 asked/);
      }
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});

describe.runIf(!!PW && ONLY_SHOTS)('the knowledge tree: previews only (also of the page before)', () => {
  it('writes the previews', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const b = await chromium.launch();
    for (const big of [false, true]) {
      const w = await world(big);
      try {
        const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
        await page.route((u) => u.pathname === '/api/knowledge/gaps', (r) => r.fulfill({ json: GAPS }));
        await signIn(page, w);
        const tag = process.env.DOP_TREE_TAG || 'new';
        const go = async (at: string) => { await page.goto(`${w.url}/${at}`); await page.waitForSelector('[data-tree] [data-node]'); };
        if (!big) {
          // Haze (the default light theme) at 1440 and 390, the tree with nothing selected: its top (the numbers row)
          await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); document.documentElement.setAttribute('data-theme', 'haze'); });
          for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
            await page.setViewportSize({ width, height });
            await go('#knowledge/tree');
            await page.waitForTimeout(400);
            await shot(page, `${tag}-haze-${width}`, true);
          }
          await page.setViewportSize({ width: 1440, height: 1000 });
          await theme(page, 'dark');
          await go('#knowledge/tree/service%3Abilling');
          await page.waitForSelector('[data-tree-pane] [data-knode]');
          await shot(page, `${tag}-1440-dusk`, tag === 'before');
          await theme(page, 'light'); await shot(page, `${tag}-1440-day`, tag === 'before'); await theme(page, 'dark');
          if (tag !== 'before') {
            await go('#knowledge/tree');
            await shot(page, `${tag}-closed-1440-dusk`, false);
            await page.setViewportSize({ width: 1024, height: 800 });
            await go('#knowledge/tree/service%3Abilling');
            await page.waitForSelector('[data-tree-pane] [data-knode]');
            await shot(page, `${tag}-1024-dusk`, false);
          }
          await page.setViewportSize({ width: 390, height: 844 });
          await go('#knowledge/tree');
          await shot(page, `${tag}-390-dusk`, tag === 'before');
          if (tag !== 'before') {
            await go('#knowledge/tree/service%3Abilling');
            await page.waitForSelector('[data-tree-pane] [data-knode]');
            await shot(page, `${tag}-390-drawer-dusk`, false);
          }
          await page.setViewportSize({ width: 1440, height: 1000 });
          if (tag !== 'before') {
            await go('#knowledge/tree?find=ledger');
            await shot(page, `${tag}-search-1440-dusk`, false);
            await go('#knowledge/tree/service%3Abilling?show=map');
            await page.waitForSelector('[data-ktree-map] svg');
            await shot(page, `${tag}-map-1440-dusk`, false);
            await theme(page, 'light'); await shot(page, `${tag}-map-1440-day`, false); await theme(page, 'dark');
          }
        } else {
          await go('#knowledge/tree');
          await shot(page, `${tag}-500-1440-dusk`, tag === 'before');
          if (tag !== 'before') {
            await go('#knowledge/tree?show=map&x=all');
            await page.waitForSelector('[data-ktree-map] svg');
            await shot(page, `${tag}-500-map-1440-dusk`, false);
          }
        }
        await page.close();
      } finally { await w.stop(); }
    }
    await b.close();
  }, 240_000);
});
