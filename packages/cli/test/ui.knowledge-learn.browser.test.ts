/**
 * Learned knowledge in a real browser (SPEC §5.6.5): the map rings what was learned in the last day and draws learned
 * links, the card says where a node was learned, "Recently learned" lists it beside the map with its task, and "Review
 * learned knowledge" accepts, edits and rejects; a learned fact carries its badge on the review tab. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { mkdtempSync } from 'node:fs';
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

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-learn-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { Authorization: `Bearer ${anna}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return await r.json() as any;
  };
  // a person signed in (a cookie): only a person archives, rejects or edits facts; an API token gets 403
  const cookie = (await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: anna }) })).headers.get('set-cookie')!.split(';')[0]!;
  const person = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { Cookie: cookie, 'X-DOP': '1', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return await r.json() as any;
  };
  return { url, anna, call, person, data: join(dir, 'data'), stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };

/** Sample learned knowledge, as the learn step writes it after a finished task. */
function seed(data: string) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const now = Date.now();
  st.upsertTask({ key: 'globex/billing#12', workspace: 'acme', title: 'Renew the billing certificate', state: 'Done' });
  st.upsertTask({ key: 'globex/billing#14', workspace: 'acme', title: 'Billing deploy failed on edge-2', state: 'Failed' });
  const t12 = { kind: 'task' as const, ref: 'globex/billing#12', title: 'Renew the billing certificate', at: now - 3_600_000 };
  const t14 = { kind: 'task' as const, ref: 'globex/billing#14', title: 'Billing deploy failed on edge-2', at: now - 600_000 };
  know.upsertLearned({ kind: 'node', type: 'host', name: 'edge-1', title: 'Edge server 1', node: 'host:edge-1', status: 'accepted', confidence: 0.92, evidence: ['task globex/billing#12 · run (audit 41)'], source: t12, by: 'learn' });
  know.upsertLearned({ kind: 'node', type: 'runner', name: 'ci-small', title: 'CI runner ci-small', node: 'runner:ci-small', status: 'accepted', confidence: 0.88, evidence: ['task globex/billing#12 · report (audit 50)'], source: t12, by: 'learn' });
  know.upsertLearned({ kind: 'edge', type: 'edge', name: 'cert-on', title: 'service billing cert-on host edge-1', node: 'service:billing', target: 'host:edge-1', rel: 'cert-on', status: 'accepted', confidence: 0.9, evidence: ['task globex/billing#12 · report (audit 50)'], source: t12, by: 'learn' });
  know.upsertLearned({ kind: 'edge', type: 'edge', name: 'ci-runner', title: 'service billing ci-runner runner ci-small', node: 'service:billing', target: 'runner:ci-small', rel: 'ci-runner', status: 'accepted', confidence: 0.85, evidence: [], source: t12, by: 'learn' });
  know.upsertLearned({ kind: 'node', type: 'host', name: 'edge-2', title: 'Edge server 2', node: 'host:edge-2', status: 'review', confidence: 0.6, why: 'confidence 0.60 is below 0.8', evidence: ['task globex/billing#14 · step.blocked (audit 77)'], source: t14, by: 'learn' });
  know.addFact({ node: 'service:billing', text: 'The billing certificate is renewed with `certbot renew --cert-name billing.example.com` on edge-1, then nginx is reloaded.', status: 'confirmed',
    source: { kind: 'learned', by: 'learn', task: t12.ref, confidence: 0.9, evidence: ['task globex/billing#12 · run (audit 41)'], origin: t12, learnedKind: 'howto' } });
  st.audit({ task: t12.ref, actor: 'core', kind: 'knowledge.learn', data: { workspace: 'acme', source: t12, model: 'small', costUsd: 0.0021, nodes: { accepted: 2, review: 0 }, edges: { accepted: 2, review: 0 }, facts: { accepted: 1, review: 0 }, items: [], dropped: ['known already: billing runs on two replicas'] } });
  const old = know.addFact({ node: 'service:billing', text: 'Billing deploys run on Fridays only.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  know.addFact({ node: 'service:billing', text: 'Billing deploys run on Mondays only since the freeze.', status: 'proposed', replaces: old.id,
    source: { kind: 'learned', by: 'learn', task: t14.ref, confidence: 0.85, evidence: ['task globex/billing#14 · ticket (audit 70)'], origin: t14, learnedKind: 'rule', why: `contradicts F${old.id}: Billing deploys run on Fridays only.` } });
  st.close();
}

describe.runIf(!!PW)('learned knowledge in the browser', () => {
  it('the map rings new nodes and draws learned links; Recently learned one line away; the card names the task; review accepts, edits, rejects; dark; a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const made = await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', repo1: 'globex/billing', service2: 'shop', repo2: 'acme/shop', facts: true } });
      for (const f of made.facts.filter((x: { status: string }) => x.status === 'proposed')) await w.person('POST', `/api/knowledge/facts/${f.id}`, { action: 'reject' });
      seed(w.data);
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas');
      // the learned nodes are on the map, marked new; the legend explains the ring and the dashed links
      await page.waitForSelector('[data-kmap-node="host:edge-1"][data-kmap-fresh]');
      expect(await page.$$eval('[data-kmap-fresh]', (xs) => xs.map((x) => x.getAttribute('data-kmap-node')).sort())).toEqual(['host:edge-1', 'runner:ci-small']);
      expect(await page.textContent('[data-kmap-legend]')).toMatch(/learned link.*learned in the last day/);
      // the map takes the full width; Recently learned is one line on the Overview that opens its own page
      expect(await page.$('[data-blk=recently-learned]')).toBeNull();
      const mw = await page.$eval('[data-blk=map]', (e) => e.getBoundingClientRect().width);
      expect(mw).toBeGreaterThan(page.viewportSize()!.width * 0.8);
      expect(await page.textContent('[data-learned-link]')).toMatch(/Recently learned · 5 →/);
      await page.click('[data-learned-link]');
      await page.waitForSelector('[data-learned-recent]');
      expect(page.url()).toContain('#knowledge/learned');
      // nodes, links and the fact, newest first, each with its task
      const recent = await page.$$eval('[data-learned-recent] [data-learned]', (xs) => xs.map((x) => x.textContent));
      expect(recent).toHaveLength(5);
      expect(recent.join('\n')).toMatch(/certbot renew/);
      expect(await page.$$eval('[data-learned-recent] [data-learned-origin]', (xs) => [...new Set(xs.map((x) => x.getAttribute('href')))])).toEqual(['#task/globex%2Fbilling%2312']);
      // the learn step's state is chips at the top (owner 2026-12-30), no sentence: model, today's spend, the at-once line
      if (await page.locator('[data-learn-state]').count()) {
        expect(await page.locator('[data-learn-state] [data-learn-model]').count()).toBe(1);
        expect(await page.getAttribute('[data-learn-state] [data-learn-spend]', 'href')).toBe('#settings/finance/spend');
      }
      expect(await page.textContent('[data-blk=recently-learned]')).not.toContain('Learns from finished tasks');
      await shot(page, 'knowledge-learned-page');
      // Back: the Overview again; an old anchor of the side panel lands on the page
      await page.goBack();
      await page.waitForSelector('[data-knowledge-map] canvas');
      await page.goto(`${w.url}/#knowledge/recently-learned`);
      await page.waitForURL(/#knowledge\/learned$/);
      await page.waitForSelector('[data-learned-recent]');
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas');
      await shot(page, 'knowledge-overview-1440-dusk');
      // the card of a learned node: where it was learned, and its links
      await page.click('[data-kmap-node="host:edge-1"]');
      await page.waitForSelector('[data-kmap-card] [data-kmap-learned]');
      expect(await page.textContent('[data-kmap-card] [data-kmap-learned]')).toMatch(/learned.*globex\/billing#12.*confidence 92%/);
      expect(await page.textContent('[data-kmap-card] [data-kmap-links]')).toMatch(/billing cert-on this/i);
      await shot(page, 'knowledge-learned-map');
      // the Overview is the map and one row of tiles: what waits is reviewed under To review
      expect(await page.locator('[data-blk=review-learned], [data-blk=vacuum], [data-knowledge-charts], [data-cpanel=knowledge-review]').count()).toBe(0);
      // one number for what waits, the same on the tab and the tile, and what it counts in their titles
      const tabN = await page.getAttribute('[data-knowledge-tab=review] [data-review-n]', 'data-review-n');
      expect(await page.textContent('[data-kpi=k-review] .kv')).toBe(tabN);
      expect(await page.getAttribute('[data-knowledge-tab=review] [data-review-n]', 'title')).toMatch(/learned nodes and links, possible duplicates/);
      expect(tabN).toBe('2'); // the node and the fact with its conflict (one item, a pair): what To review lists
      // a typed address: no "← Back to …"
      expect(await page.locator('[data-nav-back]').count()).toBe(0);
      // the unsure node and the contradicting fact on the review desk, with why they wait
      const l0 = await w.call('GET', '/api/knowledge/learned');
      const review: string[] = l0.review.map((x: { ref: string }) => x.ref);
      expect(review).toHaveLength(2);
      const node = review.find((r) => r.startsWith('L'))!;
      const fact = review.find((r) => r.startsWith('F'))!;
      await page.goto(`${w.url}/#knowledge/review/details/${fact}`);
      await page.waitForSelector(`[data-rv-item="${fact}"]`);
      // Details, the editor, has a row for the fact and one for its conflict pair (the list asks the pair once)
      expect(await page.getAttribute('[data-rv-all]', 'data-rv-all')).toBe('3');
      expect(await page.textContent(`[data-rv-item="${fact}"]`)).toMatch(/contradicts F\d+: Billing deploys run on Fridays only/);
      await shot(page, 'knowledge-learned-review');
      // rename the node and accept it
      await page.goto(`${w.url}/#knowledge/review/details/${node}`);
      await page.click(`[data-rv-item="${node}"] [data-rv-fix]`);
      await page.fill(`[data-rv-item="${node}"] [data-rv-text]`, 'Edge server 2 (new)');
      await page.click(`[data-rv-item="${node}"] [data-rv-save]`);
      await page.waitForSelector(`[data-rv-row="${node}"]`, { state: 'detached' });
      const l = await w.call('GET', '/api/knowledge/learned');
      expect(l.recent.find((x: { ref: string }) => x.ref === node)).toMatchObject({ status: 'accepted', title: 'Edge server 2 (new)' });
      // reject the contradicting fact: kept in the history, the old one stays
      await page.goto(`${w.url}/#knowledge/review/details/${fact}`);
      await page.click(`[data-rv-item="${fact}"] [data-rv-drop]`);
      await page.waitForSelector(`[data-rv-row="${fact}"]`, { state: 'detached' });
      // nothing left: the desk says so, and what was decided last
      await page.waitForSelector('[data-rv-item] [data-review-empty]');
      expect(await page.textContent('[data-rv-item] [data-review-empty]')).toMatch(/Nothing to review/);
      expect(await page.textContent('[data-rv-last]')).toMatch(new RegExp(`Last reviewed: ${fact} dropped`));
      await shot(page, 'knowledge-review-empty');
      // the learned fact keeps its badge and source wherever facts are listed
      await page.goto(`${w.url}/#knowledge/service/billing`);
      await page.waitForSelector('[data-fact-learned]');
      expect(await page.$eval('[data-fact-learned]', (e) => e.closest('[data-fact]')!.textContent)).toMatch(/learned \(90% sure\) from globex\/billing#12/);

      // the task page: "Learned from this task", its run and every item as it stands now
      await page.goto(`${w.url}/#task/${encodeURIComponent('globex/billing#12')}?tab=knowledge`);
      // on the task's Knowledge tab, folded under what it taught dop
      await page.click('[data-learned-fold] > summary');
      await page.waitForSelector('[data-learned-list]');
      expect(await page.getAttribute('[data-learned-runs]', 'data-learned-runs')).toBe('1');
      const items = await page.$$eval('[data-learned-list] [data-learned]', (xs) => xs.map((x) => x.textContent));
      expect(items).toHaveLength(5);
      expect(items.join('\n')).toMatch(/certbot renew/);
      expect(items.join('\n')).toMatch(/link.*cert-on/);
      expect(await page.textContent('[data-learned-dropped]')).toContain('known already');
      // into view for the screenshot; a live redraw may replace the block during the scroll: once more then
      await expect.poll(() => page.locator('[data-sec=learned]').scrollIntoViewIfNeeded().then(() => true, () => false), { timeout: 10_000 }).toBe(true);
      await shot(page, 'task-learned');
      // the other task's item waited and was accepted above: no Review link; a task with nothing learned has no block
      await page.goto(`${w.url}/#task/${encodeURIComponent('globex/billing#14')}?tab=knowledge`);
      await page.waitForSelector('[data-task-knowledge="globex/billing#14"]');
      if (!(await page.$('[data-learned-fold][open]'))) await page.click('[data-learned-fold] > summary');
      // a hash change: the list of #12 may still be on the page for a moment; wait for this task's own
      await page.waitForSelector(`[data-learned-list] [data-learned="${node}"]`);
      expect(await page.$$eval('[data-learned-list] [data-learned]', (xs) => xs.map((x) => x.getAttribute('data-learned')))).toEqual(expect.arrayContaining([node, fact]));

      // dark theme and a phone
      await page.goto(`${w.url}/#knowledge/learned`);
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await page.waitForSelector('[data-learned-recent]');
      await shot(page, 'knowledge-learned-dark');
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.goto(`${w.url}/`);
      await phone.fill('input[aria-label="API token"]', w.anna);
      await phone.click('button:has-text("Sign in")');
      await phone.waitForSelector('[data-profile-switcher] .psw-btn');
      await phone.goto(`${w.url}/#knowledge/learned`);
      await phone.waitForSelector('[data-learned-recent]');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await shot(phone, 'knowledge-learned-phone');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it('one add screen: + Add on Knowledge filters the catalogue to Knowledge, a fact first (the Overview\'s form), Open and Undo, All clears the filter, the starter trees under More with their plan; a back link only after a click', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', repo1: 'globex/billing', service2: 'shop', repo2: 'acme/shop', facts: true } });
      seed(w.data);
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas');
      await shot(page, 'knowledge-overview-1440-dusk');
      // + Add on Knowledge: the one catalogue, filtered to Knowledge; its chip pressed; a fact is the first and biggest card
      await page.click('.phd [data-add]');
      await page.waitForSelector('[data-add-fact] [data-fact-form]');
      expect(page.url()).toMatch(/#config\/new\/for\/knowledge$/);
      expect(await page.textContent('main h1')).toBe('Add to Knowledge');
      expect(await page.getAttribute('[data-area-chip=knowledge]', 'aria-pressed')).toBe('true');
      expect(await page.getAttribute('[data-area-chip=all]', 'aria-pressed')).toBe('false');
      const order = await page.$$eval('[data-add-fact], [data-add-docs], [data-add-place], [data-add-more]', (xs) => xs.map((x) => [...x.attributes].map((a) => a.name).find((n) => n.startsWith('data-add-'))));
      expect(order).toEqual(['data-add-fact', 'data-add-docs', 'data-add-place', 'data-add-more']);
      // the starter trees: hidden under More on a tree that has nodes, each says what it makes; its page shows the plan first
      expect(await page.isVisible('[data-add-starter]')).toBe(false);
      await page.click('[data-add-more] > summary');
      expect(await page.textContent('[data-add-starter]')).toMatch(/departments, teams and services/);
      await shot(page, 'config-new-for-knowledge-1440-dusk');
      // a fact from here: added at once, Open and Undo beside it
      await page.fill('[data-add-fact] [data-fact-text]', 'Billing alerts go to the on-call channel first.');
      await page.click('[data-add-fact] [data-fact-add]');
      await page.waitForSelector('[data-add-fact] [data-fact-just] [data-fact-undo]');
      const fid = await page.getAttribute('[data-fact-just] [data-fact-undo]', 'data-fact-undo');
      expect(await page.getAttribute('[data-fact-just] [data-fact-open]', 'href')).toMatch(/^#knowledge\/node\//);
      expect((await w.call('GET', `/api/knowledge/facts/${fid}/history`)).at(-1)).toMatchObject({ status: 'confirmed' });
      await page.click('[data-fact-just] [data-fact-undo]');
      await page.waitForSelector('[data-fact-just] [data-fact-undo]', { state: 'detached' });
      expect((await w.call('GET', `/api/knowledge/facts/${fid}/history`)).at(-1)).toMatchObject({ status: 'retired' });
      // no Add a fact panel at the bottom of the Overview (owner 2026-12-22): + Add (A fact first) and a node's + Fact do it
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-kpi=k-review]');
      // a redraw of the add screen still on its way may land once more before the Overview is drawn again
      await expect.poll(() => page.locator('[data-blk=add-fact], main [data-fact-form], main [data-fact-just]').count()).toBe(0);
      expect(await page.locator('a[href="#config/new/for/knowledge"]').count()).toBeGreaterThan(0);
      const dusk = await b.newPage({ viewport: { width: 1440, height: 900 } });
      await dusk.addInitScript(() => localStorage.setItem('dop-theme', 'dark'));
      await dusk.goto(`${w.url}/`);
      await dusk.fill('input[aria-label="API token"]', w.anna);
      await dusk.click('button:has-text("Sign in")');
      await dusk.waitForSelector('[data-profile-switcher] .psw-btn');
      await dusk.goto(`${w.url}/#knowledge`);
      await dusk.waitForSelector('[data-kpi=k-review]');
      // the stats row first under the tabs, above the map (as on Fleet → Overview); a tile turns to its extra values
      expect(await dusk.$eval('[data-stats-row=knowledge]', (e) => !!(e.compareDocumentPosition(document.querySelector('[data-blk=map]')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
      // the map's words are in its info box: nothing between the row and the map but the learned link
      await dusk.waitForSelector('[data-kmap-about]');
      expect(await dusk.textContent('[data-kmap-about]')).toMatch(/^The same tree as a picture/);
      expect(await dusk.locator('main > p.sub').count()).toBe(0);
      await shot(dusk, 'knowledge-overview-1440-dusk');
      await dusk.click('[data-kpi=k-services] .kl');
      await dusk.waitForSelector('[data-kpi=k-services][data-flipped=true] [data-fb-list=k-services]');
      await dusk.waitForTimeout(800); // the turn has ended
      await shot(dusk, 'knowledge-overview-flipped-1440-dusk');
      await dusk.keyboard.press('Escape');
      await dusk.waitForSelector('[data-kpi=k-services][data-flipped=false]');
      await dusk.setViewportSize({ width: 390, height: 844 });
      await dusk.reload();
      await dusk.waitForSelector('[data-stats-row=knowledge] [data-kpi=k-review]');
      expect(await dusk.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await shot(dusk, 'knowledge-overview-390-dusk');
      await dusk.close();
      // All clears the filter: the same screen, every area
      await page.goto(`${w.url}/#config/new/for/knowledge`);
      await page.waitForSelector('[data-area-chip=all]');
      await page.click('[data-area-chip=all]');
      await page.waitForSelector('[data-purpose=knowledge]');
      expect(page.url()).toMatch(/#config\/new$/);
      expect(await page.textContent('main h1')).toBe('What do you want to add?');
      expect(await page.getAttribute('[data-area-chip=all]', 'aria-pressed')).toBe('true');
      await shot(page, 'config-new-1440-dusk');
      // a click on a card: the area again, same layout; "← What do you want to add?" clears it
      await page.click('[data-purpose=knowledge]');
      await page.waitForSelector('[data-add-fact]');
      await page.click('[data-add-all]');
      await page.waitForSelector('[data-purpose]');
      // a starter tree: its plan before Apply
      await page.goto(`${w.url}/#config/new/for/knowledge`);
      await page.click('[data-add-more] > summary');
      await page.click('[data-add-starter] [data-knowledge-template=knowledge-small-company]');
      await page.waitForSelector('[data-summary] h3');
      // no "← Back to …" line, after a click or a typed address (owner 2026-12-22)
      expect(await page.locator('[data-nav-back]').count()).toBe(0);
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-node]');
      expect(await page.locator('[data-nav-back]').count()).toBe(0);
      // a phone: nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#config/new/for/knowledge`);
      await page.waitForSelector('[data-add-fact]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
