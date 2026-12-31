/**
 * A knowledge node's row in a real browser: + Fact, Ask about this, Add a source and Confirm all (N) only when N > 0; the
 * rare actions (Upload files, Docs from its repositories, Move knowledge, Delete) in a ⋯ menu at its end that the keyboard opens and moves
 * through, and Esc or a click outside closes; on the page and in the Tree's drawer, at 1440 and 390 (nothing overflows).
 * Archive on a fact with Undo in the toast, Restore from the Archived filter; Delete with its dialog, Undo, and
 * a team that has services refused. Sample data only, a real serve.
 * With DOP_SHOTS=<dir> it writes the previews (a service at 1440 in Haze, its menu open, the archive dialog).
 * DOP_KBM_SHOTS_ONLY=1 runs only the preview of a service page (it also runs on a build without the menu: the before).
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
const ONLY_SHOTS = process.env.DOP_KBM_SHOTS_ONLY === '1';
type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kbm-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('OrgUnit', 'northwind')}spec: { level: company, title: Northwind, owners: [lee] }`,
    `${H('OrgUnit', 'product')}spec: { level: department, title: Product, parent: northwind }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: product, owners: [dana] }`,
    `${H('OrgUnit', 'storefront')}spec: { level: team, title: Storefront, parent: product }`,
    `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  description: Invoices and payments\n  environments: [staging, prod]\n  dependsOn: [ledger]`,
    `${H('Service', 'ledger')}spec: { title: Ledger, team: payments, environments: [prod] }`,
    `${H('Service', 'search')}spec: { title: Search, team: storefront }`,
  ].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  const p = { kind: 'person' as const, by: 'anna' };
  const ids = {
    deploy: k.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD from the main branch.', status: 'confirmed', source: p }).id,
    ledger: k.addFact({ node: 'service:billing', text: 'Billing writes invoices to the ledger.', status: 'confirmed', source: p }).id,
    waits: k.addFact({ node: 'service:billing', text: 'The billing node group takes about ten minutes to roll.', status: 'proposed', source: { kind: 'agent', by: 'terraform-specialist', task: 'PAY-1' } }).id,
    append: k.addFact({ node: 'service:ledger', text: 'Ledger is append-only; never delete rows.', status: 'confirmed', source: p }).id,
    search: k.addFact({ node: 'service:search', text: 'The search index is rebuilt nightly.', status: 'confirmed', source: p }).id,
  };
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, ids, stop: async () => { ac.abort(); await done; } };
}

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}
const haze = (page: Page) => page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); document.documentElement.setAttribute('data-theme', 'haze'); });
const shot = async (page: Page, name: string, full = false) => {
  if (!SHOTS) return;
  await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) { t.classList.remove('on'); (t as HTMLElement).style.display = 'none'; } });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full });
  // the toast is back for what follows (its Undo is tested)
  await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) (t as HTMLElement).style.display = ''; });
};
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
/** The labels of a row's direct actions, in order (the ⋯ menu as "⋯"). */
const rowLabels = (page: Page, scope: string) => page.$$eval(`${scope} [data-knode-acts] > *`, (xs) => xs.filter((x) => (x as HTMLElement).offsetParent).map((x) => (x.matches('details') ? '⋯' : x.textContent!.trim())));
/** Every visible part of the row and of its open menu lies inside the window (and inside the drawer when it is in one). */
const inside = (page: Page, scope: string) => page.$$eval(`${scope} [data-knode-acts], ${scope} [data-knode-acts] > *, ${scope} [data-knode-more][open] .menu`, (xs) => xs.filter((x) => (x as HTMLElement).offsetParent).every((x) => { const r = x.getBoundingClientRect(); return r.left >= -1 && r.right <= window.innerWidth + 1; }));

describe.runIf(!!PW && ONLY_SHOTS)('knowledge node: the preview only', () => {
  it('a service at 1440 in Haze', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      await signIn(page, w);
      await haze(page);
      await page.goto(`${w.url}/#knowledge/node/service/billing`);
      await page.waitForSelector('[data-knode="service:billing"]');
      await shot(page, process.env.DOP_KBM_SHOT_NAME || 'dop-kb-node-menu-service-1440-haze');
      await page.goto(`${w.url}/#knowledge/tree/service%3Abilling`);
      await page.waitForSelector('[data-tree-pane] [data-knode="service:billing"]');
      await shot(page, `${process.env.DOP_KBM_SHOT_NAME || 'dop-kb-node-menu-service-1440-haze'}-drawer`);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});

describe.runIf(!!PW && !ONLY_SHOTS)('knowledge node: the row and its ⋯ menu', () => {
  it('the row: the often used first, Confirm all only with something waiting, the rest in ⋯ (keyboard, Esc, a click outside); 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w);
      await haze(page);
      // ---- a service on its own page: + Fact, Ask about this (when the chat is on), Add a source, Confirm all (1), ⋯
      await page.goto(`${w.url}/#knowledge/node/service/billing`);
      await page.waitForSelector('[data-knode="service:billing"] [data-knode-acts]');
      const labels = await rowLabels(page, '[data-knode="service:billing"]');
      expect(labels.filter((x) => x !== 'Ask about this')).toEqual(['+ Fact', 'Add a source', 'Confirm all (1)', 'Delete', '⋯']);
      expect(labels.at(-1)).toBe('⋯');
      // Docs import and Export / Import are no longer on the row
      expect(await page.isVisible('[data-knode-acts] > [data-knode-docs-page]')).toBe(false);
      expect(await page.isVisible('[data-knode-acts] > [data-kx-menu] > summary:has-text("Export / Import")')).toBe(false);
      const more = '[data-knode-more="service:billing"]';
      expect(await page.getAttribute(`${more} > summary`, 'aria-label')).toBe('More for Billing API');
      expect(await page.isVisible(`${more} .menu`)).toBe(false);
      await shot(page, 'dop-kb-node-menu-service-1440-haze-after');
      // the keyboard: Enter opens it, ↓ moves into it, Esc closes it and gives the focus back to ⋯
      await page.focus(`${more} > summary`);
      await page.keyboard.press('Enter');
      expect(await page.getAttribute(more, 'open')).toBe('');
      expect(await page.$$eval(`${more} [role=menuitem]`, (xs) => xs.filter((x) => (x as HTMLElement).offsetParent).map((x) => x.firstChild!.textContent!.trim()))).toEqual(['Upload files (Markdown, zip)…', 'Docs from its repositories…', 'Move knowledge to another profile or file…', 'Settings of this node…']);
      expect(await page.getAttribute(`${more} [data-knode-settings]`, 'href')).toBe('#config/Service/billing');
      expect(await page.getAttribute(`${more} [data-kx-export]`, 'href')).toBe('#knowledge/transfer/export?node=service%3Abilling');
      expect(await page.getAttribute(`${more} [data-kx-import]`, 'href')).toBe('#knowledge/transfer/import?node=service%3Abilling');
      await page.keyboard.press('ArrowDown');
      expect(await page.evaluate(() => document.activeElement?.textContent)).toMatch(/^Upload files \(Markdown, zip\)…read your own docs/);
      await page.keyboard.press('ArrowDown');
      expect(await page.evaluate(() => document.activeElement?.textContent)).toMatch(/^Docs from its repositories…/);
      await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
      expect(await page.evaluate(() => document.activeElement?.textContent)).toMatch(/^Settings of this node/);
      await shot(page, 'dop-kb-node-menu-service-1440-haze-menu');
      await page.keyboard.press('Escape');
      expect(await page.getAttribute(more, 'open')).toBeNull();
      expect(await page.evaluate(() => document.activeElement?.closest('[data-knode-more]')?.getAttribute('data-knode-more'))).toBe('service:billing');
      // a click outside closes it
      await page.click(`${more} > summary`);
      expect(await page.getAttribute(more, 'open')).toBe('');
      await page.click('h1');
      expect(await page.getAttribute(more, 'open')).toBeNull();
      // a link in it goes and closes it
      await page.click(`${more} > summary`);
      await page.click(`${more} [data-knode-docs-page]`);
      await page.waitForFunction(() => location.hash === '#knowledge/service/billing');

      // ---- nothing waits on the ledger: no Confirm all; a team has Upload files, Move knowledge and Delete, no repository docs
      await page.goto(`${w.url}/#knowledge/node/service/ledger`);
      await page.waitForSelector('[data-knode="service:ledger"] [data-knode-acts]');
      expect((await rowLabels(page, '[data-knode="service:ledger"]')).filter((x) => x !== 'Ask about this')).toEqual(['+ Fact', 'Add a source', 'Delete', '⋯']);
      for (const [kind, name, id] of [['team', 'payments', 'org:payments'], ['department', 'product', 'org:product'], ['company', 'northwind', 'org:northwind']]) {
        await page.goto(`${w.url}/#knowledge/node/${kind}/${name}`);
        await page.waitForSelector(`[data-knode="${id}"] [data-knode-acts]`);
        await page.click(`[data-knode-more="${id}"] > summary`);
        expect(await page.$$eval(`[data-knode-more="${id}"] [role=menuitem]`, (xs) => xs.filter((x) => (x as HTMLElement).offsetParent).map((x) => x.firstChild!.textContent!.trim())), kind).toEqual(['Upload files (Markdown, zip)…', 'Move knowledge to another profile or file…', 'Settings of this node…']);
        expect(await page.isVisible(`[data-knode-acts] > [data-knode-delete="${id}"]`), kind).toBe(true);
        expect(await page.getAttribute(`[data-knode-more="${id}"] [data-knode-settings]`, 'href')).toBe(`#config/OrgUnit/${name}`);
        await page.keyboard.press('Escape');
      }
      // no node kind shows Export / Import outside ⋯: not on the company's page, not in its drawer (owner 2026-12-31)
      const noExportImport = (scope: string) => page.$$eval(`${scope} *`, (xs) => xs.filter((x) => (x as HTMLElement).offsetParent && !x.closest('details:not([open]) > .menu') && /Export \/ Import/.test(x.textContent || '')).length);
      await page.goto(`${w.url}/#knowledge/node/company/northwind`);
      await page.waitForSelector('[data-knode="org:northwind"] [data-knode-acts]');
      expect(await rowLabels(page, '[data-knode="org:northwind"]')).not.toContain('Export / Import');
      expect(await noExportImport('main')).toBe(0);
      expect(await page.textContent('[data-knode-more="org:northwind"] [data-kx-export]')).toMatch(/^Move knowledge to another profile or file…/);
      await page.goto(`${w.url}/#knowledge/tree/org%3Anorthwind`);
      await page.waitForSelector('[data-tree-pane] [data-knode="org:northwind"] [data-knode-acts]');
      expect(await rowLabels(page, '[data-tree-pane]')).not.toContain('Export / Import');
      expect(await noExportImport('[data-tree-pane]')).toBe(0);
      // the Knowledge head keeps its own Export / Import menu (the whole base), which now closes on Esc as well
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.click('.phd [data-kx-menu=""] summary');
      expect(await page.getAttribute('.phd [data-kx-menu=""]', 'open')).toBe('');
      await page.keyboard.press('Escape');
      expect(await page.getAttribute('.phd [data-kx-menu=""]', 'open')).toBeNull();

      // ---- the same row in the Tree's drawer; Esc on the open menu closes the menu, not the drawer
      await page.goto(`${w.url}/#knowledge/tree/service%3Abilling`);
      await page.waitForSelector('[data-tree-pane] [data-knode="service:billing"] [data-knode-acts]');
      expect((await rowLabels(page, '[data-tree-pane]')).filter((x) => x !== 'Ask about this')).toEqual(['+ Fact', 'Add a source', 'Confirm all (1)', 'Delete', '⋯']);
      await page.click(`[data-tree-pane] ${more} > summary`);
      expect(await inside(page, '[data-tree-pane]')).toBe(true);
      await page.keyboard.press('Escape');
      expect(await page.getAttribute(`[data-tree-pane] ${more}`, 'open')).toBeNull();
      expect(await page.isVisible('[data-tree-pane] [data-knode="service:billing"]')).toBe(true);
      // + Fact in the drawer still opens its form
      await page.click('[data-tree-pane] [data-knode-add]');
      await page.waitForSelector('[data-tree-pane] [data-fact-form]', { state: 'visible' });

      // ---- 390: the row wraps, nothing leaves the screen, the open menu neither (page and drawer)
      await page.setViewportSize({ width: 390, height: 844 });
      for (const [href, scope] of [[`#knowledge/node/service/billing`, '[data-knode="service:billing"]'], ['#knowledge/tree/service%3Abilling', '[data-tree-pane]']] as const) {
        await page.goto(`${w.url}/${href}`);
        await page.waitForSelector(`${scope} [data-knode-acts]`);
        expect(await fits(page), href).toBe(true);
        expect(await inside(page, scope), href).toBe(true);
        await page.click(`${scope} ${more} > summary`);
        expect(await page.isVisible(`${scope} ${more} .menu`)).toBe(true);
        // on a phone Delete folds into ⋯
        expect(await page.isVisible(`${scope} [data-knode-acts] > [data-knode-delete]`)).toBe(false);
        expect(await page.isVisible(`${scope} ${more} [data-knode-archive]`)).toBe(true);
        expect(await inside(page, scope), `${href} menu`).toBe(true);
        expect(await fits(page), `${href} menu`).toBe(true);
        await shot(page, `dop-kb-node-menu-390-${scope.includes('pane') ? 'drawer' : 'page'}`);
        await page.keyboard.press('Escape');
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);

  it('Archive on a fact: Undo in the toast restores it; Archived lists it with Restore; Delete with its dialog and Undo; a team with services is refused', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w);
      await haze(page);
      const api = (path: string) => page.evaluate(async (p) => (await fetch(p, { credentials: 'same-origin' })).json(), path);
      // ---- a fact: Archive, then Undo in the toast
      await page.goto(`${w.url}/#knowledge/tree/service%3Abilling`);
      const row = `[data-tree-pane] [data-knode-fact="${w.ids.deploy}"]`;
      await page.waitForSelector(`${row} [data-fact-retire]`);
      // a fact without a claim: its row has no stray "null" (DOM append of nothing)
      expect(await page.$$eval('[data-tree-pane] [data-knode-fact]', (xs) => xs.filter((x) => [...x.childNodes].some((n) => n.nodeType === 3 && /null/.test(n.textContent || ''))).length)).toBe(0);
      expect(await page.textContent(row)).not.toMatch(/null/);
      await page.click(`${row} [data-fact-retire]`);
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      expect(await page.textContent('#toast')).toContain(`F${w.ids.deploy} archived`);
      await page.waitForSelector(row, { state: 'detached' });
      await page.click('#toast.on button:has-text("Undo")');
      await page.waitForSelector(`${row} [data-fact-retire]`);
      expect((await api(`/api/knowledge/facts/${w.ids.deploy}/history`) as { status: string }[]).at(-1)!.status).toBe('confirmed');
      // ---- archived again, it waits under Archived with Restore
      await page.click(`${row} [data-fact-retire]`);
      await page.waitForSelector(row, { state: 'detached' });
      await page.click('[data-tree-pane] [data-knode-filter="archived"]');
      await page.waitForSelector(`${row}[data-status="retired"] [data-fact-restore]`);
      expect(await page.isVisible(`${row} [data-fact-edit]`)).toBe(false);
      await page.click(`${row} [data-fact-restore]`);
      await page.waitForSelector(row, { state: 'detached' });
      await page.click('[data-tree-pane] [data-knode-filter="all"]');
      await page.waitForSelector(`${row}[data-status="confirmed"]`);

      // ---- a team with services under it: the dialog says so and does not archive
      await page.goto(`${w.url}/#knowledge/node/team/storefront`);
      await page.click('[data-knode-delete="org:storefront"]');
      await page.waitForSelector('[data-knode-archive-dialog="org:storefront"]');
      expect(await page.textContent('[data-knode-archive-stop]')).toBe('A node hangs under it: Search. Delete it first.');
      expect(await page.isDisabled('[data-knode-archive-go]')).toBe(true);
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-knode-archive-dialog]', { state: 'detached' });

      // ---- the service Search: the dialog names its fact; Archive; gone from the tree; Undo brings it back with it
      await page.goto(`${w.url}/#knowledge/tree/service%3Asearch`);
      await page.waitForSelector('[data-tree-pane] [data-knode="service:search"]');
      await page.click('[data-tree-pane] [data-knode-delete="service:search"]');
      await page.waitForSelector('[data-knode-archive-dialog="service:search"]');
      expect(await page.textContent('[data-knode-archive-what]')).toBe('Its 1 fact goes with it. It leaves the Tree, search and what steps get; the history keeps it. You can restore it from Settings → Recently deleted.');
      await shot(page, 'dop-kb-node-menu-archive-dialog-1440-haze');
      await page.click('[data-knode-archive-go]');
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      expect(await page.textContent('#toast')).toContain('Search deleted with its 1 fact');
      await page.waitForSelector('[data-tree] [data-node="service:search"]', { state: 'detached' });
      expect((await api('/api/knowledge/nodes/archived') as { node: string }[]).map((x) => x.node)).toEqual(['service:search']);
      await page.click('#toast.on button:has-text("Undo")');
      await page.waitForSelector('[data-tree] [data-node="service:search"]');
      expect((await api(`/api/knowledge/facts/${w.ids.search}/history`) as { status: string }[]).at(-1)!.status).toBe('confirmed');

      // ---- archived again: Settings → Recently deleted restores the node with its fact
      await page.goto(`${w.url}/#knowledge/node/service/search`);
      await page.click('[data-knode-delete="service:search"]');
      await page.click('[data-knode-archive-go]');
      await page.waitForFunction(() => location.hash.startsWith('#knowledge/tree'));
      await page.goto(`${w.url}/#settings/workspace/deleted`);
      await page.waitForSelector('[data-deleted="Service/search"] [data-restore-node]');
      await page.click('[data-deleted="Service/search"] [data-restore-node]');
      await page.waitForSelector('[data-deleted="Service/search"]', { state: 'detached' });
      expect((await api(`/api/knowledge/facts/${w.ids.search}/history`) as { status: string }[]).at(-1)!.status).toBe('confirmed');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
