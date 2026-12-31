/**
 * The review desk in a real browser (SPEC §5.6.6, owner 2026-12-22): the queue grouped by node, source or kind, with
 * filters, search, counts, keys and bulk per group; the item with its text edited in place, the diff, the node path,
 * the evidence with links (the task at its step, an imported memory file, the vacuum run), the facts beside it and the
 * tasks that would get it; Accept, Reject with a reason, Move, Merge with; duplicates side by side; the vacuum's "Check
 * now" (a report only) and "Clean up now". Back and Forward between the desk and a task bring back the open item, the
 * filters and the queue's scroll; old addresses still land; a phone shows the queue, then the item. Sample data only.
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
import { ddPick, ddValue } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-review-'));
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

const shot = async (page: Page, name: string, full = true) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full }); };

/** Sample review items, as the learn step, an agent, an import and a Fill all leave them. */
function seed(data: string) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const now = Date.now();
  st.upsertTask({ key: 'globex/billing#21', workspace: 'acme', title: 'Resize the billing workers', state: 'Done' });
  const t21 = { kind: 'task' as const, ref: 'globex/billing#21', title: 'Resize the billing workers', at: now - 3_600_000 };
  const L = (text: string, confidence: number, status: 'proposed' | 'confirmed' = 'proposed') => know.addFact({ node: 'service:billing', text, status, source: { kind: 'learned', by: 'learn', task: t21.ref, step: 's2', confidence, evidence: ['task globex/billing#21 · run (audit 12)'], origin: t21, learnedKind: 'pitfall' } });
  const fri = know.addFact({ node: 'service:billing', text: 'Billing deploys run on Fridays.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const fri2 = L('billing deploys run on fridays', 0.7);
  const a = L('Changing instance_size may replace the node pool.', 0.85, 'confirmed');
  const b = L('Changing the worker size or node_count can force the provider to replace instances; plan first.', 0.7);
  know.setDraft(`G:F${a.id},F${b.id}`, { kind: 'duplicate', ids: [`F${a.id}`, `F${b.id}`], keep: `F${a.id}`, merged: 'Changing instance_size or node_count may replace the node pool or its instances; plan first.', why: 'both say a size change replaces nodes', confidence: 0.9, at: now });
  const p1 = L('queue workers restart on deploy', 0.6);
  know.setDraft(`F${p1.id}`, { item: `F${p1.id}`, verdict: 'accept', why: 'a lasting rule shown by the run', fields: [
    { name: 'text', value: 'Billing queue workers restart on every deploy; drain the queue first.', status: 'filled', sources: ['task globex/billing#21 · run (audit 12)'] },
    { name: 'where', value: 'service:billing', status: 'filled', sources: [] }], sources: [{ ref: 'E1', label: 'task globex/billing#21 · run (audit 12)', link: '#task/globex%2Fbilling%2321' }], model: 'small', costUsd: 0.0012, at: now });
  const p2 = know.addFact({ node: 'org:globex', text: 'Incidents are announced in [to fill: the channel].', status: 'proposed', source: { kind: 'import', by: 'template' } });
  const p3 = L('billing uses redis for sessions', 0.55);
  const loki = know.addFact({ node: 'service:billing', text: 'Billing logs go to Loki.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const loki2 = L('billing logs go to loki', 0.8);
  const ag = know.addFact({ node: 'service:billing', text: 'Billing workers need 2 GiB of memory each.', status: 'proposed', source: { kind: 'agent', by: 'triage', task: t21.ref, step: 's3' } });
  const mem = know.addFact({ node: 'org:globex', text: 'Deploy windows are Tuesday and Thursday, 10:00 to 12:00 UTC.', status: 'proposed', source: { kind: 'import', by: 'anna', note: 'laptop memory file ~/notes/memory/deploy-windows.md' } });
  know.upsertLearned({ kind: 'node', type: 'host', name: 'edge-2', title: 'Edge server 2', node: 'host:edge-2', status: 'review', confidence: 0.6, why: 'confidence 0.60 is below 0.8', evidence: [], source: t21, by: 'learn' });
  // filler, so the queue scrolls
  for (let i = 0; i < 14; i++) know.addFact({ node: 'org:globex', text: `Sample rule ${i + 1}: the team writes it down before it changes.`, status: 'proposed', source: { kind: 'agent', by: 'triage', task: t21.ref } });
  st.close();
  return { loki: loki.id, loki2: loki2.id, fri: fri.id, fri2: fri2.id, a: a.id, b: b.id, p1: p1.id, p2: p2.id, p3: p3.id, ag: ag.id, mem: mem.id };
}

const signIn = async (page: Page, w: Awaited<ReturnType<typeof world>>) => {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
};
const hash = (page: Page) => page.evaluate(() => decodeURIComponent(location.hash));
/** WCAG contrast of an element's text on the first solid background behind it. */
const contrast = (page: Page, sel: string) => page.$eval(sel, (e) => {
  const rgb = (s: string) => (s.match(/[\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]: number[]) => { const f = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!); };
  const fg = rgb(getComputedStyle(e).color);
  let x: Element | null = e, bg = [255, 255, 255];
  while (x) { const c = rgb(getComputedStyle(x).backgroundColor); if (c.length >= 3 && (c.length < 4 || c[3]! > 0.9)) { bg = c; break; } x = x.parentElement; }
  const [l1, l2] = [lum(fg), lum(bg)].sort((p, q) => q - p);
  return (l1! + 0.05) / (l2! + 0.05);
});

describe.runIf(!!PW)('the review desk in the browser', () => {
  it('queue grouping, filters, keys, bulk; the item with evidence; Back/Forward to a task and back; old addresses; vacuum; contrast; a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const made = await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', repo1: 'globex/billing', service2: 'shop', repo2: 'acme/shop', facts: true } });
      for (const f of made.facts.filter((x: { status: string }) => x.status === 'proposed')) await w.person('POST', `/api/knowledge/facts/${f.id}`, { action: 'reject' });
      const id = seed(w.data);
      // the viewer reads Amsterdam time: the desk says times in it
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'Europe/Amsterdam' });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w);

      // the list in its drawer: open it when closed, then the row
      const all = async (pg: Page) => { if (await pg.isHidden('[data-rv-drawer]')) { await pg.click('[data-rv-all]'); await pg.waitForSelector('[data-rv-drawer]:not([hidden])'); } };
      const pick = async (pg: Page, ref: string) => { await all(pg); await pg.click(`[data-rv-open="${ref}"]`); await pg.waitForSelector(`[data-rv-item="${ref}"]`); };

      // ---- calm: one item, big and plain; a slim counter; the list closed in its drawer; Details folded
      await page.goto(`${w.url}/#knowledge/review/details`);
      await page.waitForSelector('[data-review-desk] [data-rv-item] [data-rv-say]');
      expect(await page.textContent('[data-rv-pos]')).toMatch(/^1 of \d+$/);
      // Details counts its own rows (All N: a fact of a duplicate pair has its row, the pair too)
      const detailsN = (await page.getAttribute('[data-rv-all]', 'data-rv-all'))!;
      expect(await page.textContent('[data-rv-pos]')).toBe(`1 of ${detailsN}`);
      // one number for what waits: the list of To review = the tab badge = the menu badge = the Overview tile (a pair once)
      const allN = String((await w.call('GET', '/api/knowledge/desk')).total);
      expect(await page.getAttribute('[data-knowledge-tab=review] [data-review-n]', 'data-review-n')).toBe(allN);
      expect(await page.getAttribute('[data-knowledge-tab=review] [data-review-n]', 'title')).toMatch(/possible duplicates .* the vacuum would archive/);
      expect(await page.textContent('nav a[href="#knowledge"] .n')).toBe(allN);
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-kpi=k-review] .kv');
      expect(await page.textContent('[data-kpi=k-review] .kv')).toBe(allN);
      expect(await page.getAttribute('[data-knowledge-tab=review] [data-review-n]', 'data-review-n')).toBe(allN);
      await page.goto(`${w.url}/#knowledge/review/details`);
      await page.waitForSelector('[data-review-desk] [data-rv-item] [data-rv-say]');
      expect(await page.isHidden('[data-rv-drawer]')).toBe(true);
      expect(await page.$$eval('[data-rv-item] [data-rv-act]', (xs) => xs.filter((x) => (x as HTMLElement).offsetParent).map((x) => x.textContent))).toEqual(['Keep', 'Fix wording', 'Drop']);
      expect(await page.getAttribute('[data-rv-item] [data-rv-details]', 'open')).toBeNull();
      // nothing else on screen: no list, no toolbar, no scores outside Details
      for (const sel of ['[data-rv-queue]', '[data-rv-toolbar]', '[data-rv-item] .rv-hd', '[data-rv-item] [data-rv-side]', '[data-review-budget]']) expect(await page.isVisible(sel), sel).toBe(false);
      expect(await page.locator('a', { hasText: 'What a task gets' }).count()).toBe(0);
      // the list: grouped by node with counts, the vacuum line on top, the filters and the tools beside it
      await all(page);
      expect(await page.textContent('[data-review-budget]')).toMatch(/^AI today \$/);
      const groups = await page.$$eval('[data-rv-group]', (xs) => xs.map((x) => [x.getAttribute('data-rv-group'), x.querySelector('[data-rv-gn]')!.getAttribute('data-rv-gn')]));
      expect(groups).toContainEqual(['org:globex', '16']);
      expect(groups.map((g) => g[0])).toContain('service:billing');
      expect(await page.textContent('[data-rv-row="vacuum"]')).toMatch(/Nightly: report only/);
      // group by source, then by kind: the address follows, without a new history entry
      const len0 = await page.evaluate(() => history.length);
      await page.click('[data-rv-g="source"]');
      await page.waitForSelector('[data-rv-group="task"]');
      expect(await hash(page)).toMatch(/\?g=source$/);
      expect(await page.$$eval('[data-rv-group]', (xs) => xs.map((x) => x.getAttribute('data-rv-group')))).toEqual(expect.arrayContaining(['task', 'import', 'vacuum']));
      expect(await page.evaluate(() => history.length)).toBe(len0);
      // a kind chip with its count; search
      expect(await page.textContent('[data-rv-kind="duplicate"]')).toMatch(/Duplicate\s*3/);
      await page.click('[data-rv-kind="duplicate"]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-rv-row]')].filter((r) => r.getAttribute('data-rv-row') !== 'vacuum').every((r) => r.getAttribute('data-kind') === 'duplicate'));
      expect(await hash(page)).toMatch(/kind=duplicate/);
      expect(await page.textContent('[data-rv-pos]')).toBe('1 of 3');
      await page.click('[data-rv-reset]');
      await page.fill('[data-rv-search]', 'redis');
      await page.waitForFunction(() => document.querySelectorAll('[data-rv-row]:not([data-rv-row="vacuum"])').length === 1);
      expect(await page.getAttribute('[data-rv-row]:not([data-rv-row="vacuum"])', 'data-rv-row')).toBe(`F${id.p3}`);
      expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-rv-search'))).toBe(true);
      await page.fill('[data-rv-search]', '');
      await page.waitForFunction(() => document.querySelectorAll('[data-rv-row]').length > 10);
      // confidence and source filters
      await ddPick(page, '[data-rv-conf]', 'low');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-rv-row]:not([data-rv-row="vacuum"])')].length === 1);
      await ddPick(page, '[data-rv-conf]', '');
      await page.click('[data-rv-g="node"]');
      // the list's contrast: 7:1 for its text in dusk
      expect(await contrast(page, '.rvq-t')).toBeGreaterThanOrEqual(7);
      expect(await contrast(page, '.rvq-m')).toBeGreaterThanOrEqual(4.5);
      await shot(page, 'knowledge-review-1440-dusk-list', false);

      // ---- the item: the sentence, where, why (two lines, "more" for the rest); a pick from the list closes it
      await pick(page, `F${id.p1}`);
      expect(await page.isHidden('[data-rv-drawer]')).toBe(true);
      expect(await hash(page)).toBe(`#knowledge/review/details/F${id.p1}`);
      expect(await page.textContent(`[data-rv-say="F${id.p1}"]`)).toBe('queue workers restart on deploy');
      expect(await page.$$eval('[data-rv-crumb] [data-rv-node]', (xs) => xs.map((x) => x.getAttribute('data-rv-node')))).toEqual(expect.arrayContaining(['org:globex', 'service:billing']));
      expect(await page.getAttribute('[data-rv-item] [data-rv-ev="task"] a', 'href')).toBe('#task/globex%2Fbilling%2321?step=s2');
      expect(await page.$$eval('[data-rv-item] [data-rv-why-box] > ul > li', (xs) => xs.length)).toBeLessThanOrEqual(2);
      await shot(page, 'knowledge-review-1440-dusk-item', false);
      // Fix wording starts from dop's draft, with what changes
      await page.click(`[data-rv-fix="F${id.p1}"]`);
      expect(await page.inputValue(`[data-rv-text="F${id.p1}"]`)).toBe('Billing queue workers restart on every deploy; drain the queue first.');
      expect(await page.$$eval('[data-rv-fix-box] [data-rv-diff] ins', (xs) => xs.map((x) => x.textContent).join(''))).toMatch(/drain/);
      await page.keyboard.press('Escape');
      // Details: the scores, dop's draft and verdict, the node's facts and the tasks that read it
      await page.click('[data-rv-item] [data-rv-details] > summary');
      expect(await page.getAttribute('[data-rv-item] [data-draft-verdict]', 'data-draft-verdict')).toBe('accept');
      expect(await page.textContent('[data-rv-item] [data-rv-ev="draft"]')).toMatch(/task globex\/billing#21 · run \(audit 12\)/);
      await page.waitForSelector('[data-rv-related]');
      expect(await page.textContent('[data-rv-side]')).toMatch(/Billing logs go to Loki\./);
      expect(await page.$('[data-rv-tasks]')).not.toBeNull();
      await page.locator('[data-rv-item] [data-rv-details]').scrollIntoViewIfNeeded();
      await shot(page, 'knowledge-review-1440-dusk-details', false);
      // an item from a laptop memory file: the file is the evidence
      await page.goto(`${w.url}/#knowledge/review/details/F${id.mem}`);
      await page.waitForSelector(`[data-rv-item="F${id.mem}"] [data-rv-ev="file"]`);
      expect(await page.textContent('[data-rv-ev="file"]')).toMatch(/Memory file ~\/notes\/memory\/deploy-windows\.md · imported by anna/);
      await shot(page, 'knowledge-review-1440-dusk-memory', false);
      // contrast: the sentence 7:1, the small lines AA, in dusk (the default) and by day
      expect(await contrast(page, '[data-rv-say]')).toBeGreaterThanOrEqual(7);
      expect(await contrast(page, '.rv-evk')).toBeGreaterThanOrEqual(4.5);
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
      expect(await contrast(page, '[data-rv-say]')).toBeGreaterThanOrEqual(7);
      await shot(page, 'knowledge-review-1440-day-memory', false);
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });

      // ---- keys: → and ← move without history entries, x selects, the bulk bar counts
      const len1 = await page.evaluate(() => history.length);
      await page.click('h1');
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction((r) => !location.hash.includes(r), `F${id.mem}`);
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction((r) => location.hash.includes(r), `F${id.mem}`);
      expect(await page.evaluate(() => history.length)).toBe(len1);
      await page.keyboard.press('x');
      expect(await page.isChecked(`[data-review-select="F${id.mem}"]`)).toBe(true);
      expect(await page.textContent('[data-rv-bulk-n]')).toBe('1 selected');
      await page.keyboard.press('x');
      // bulk in a group: the group's box ticks its rows
      await all(page);
      await page.check('[data-rv-gsel="host:edge-2"], [data-rv-group] [data-rv-gsel]:not([disabled])');
      expect(Number((await page.textContent('[data-rv-bulk-n]'))!.split(' ')[0])).toBeGreaterThan(0);
      await page.click('[data-rv-bulk-clear]');
      await page.keyboard.press('Escape');
      expect(await page.isHidden('[data-rv-drawer]')).toBe(true);

      // ---- through to the task and back: the same item and filters come back; Forward too
      await all(page);
      await ddPick(page, '[data-rv-src]', 'task');
      await page.waitForFunction(() => /src=task/.test(location.hash));
      await pick(page, `F${id.ag}`);
      const before = await hash(page);
      expect(before).toBe(`#knowledge/review/details/F${id.ag}?src=task`);
      expect(await page.getAttribute('[data-rv-item] [data-rv-ev="task"] a', 'href')).toBe('#task/globex%2Fbilling%2321?step=s3');
      await page.click('[data-rv-item] [data-rv-ev="task"] a');
      await page.waitForSelector('[data-screen]');
      expect(await hash(page)).toBe('#task/globex/billing#21?step=s3');
      // no "← Back to …" line (owner 2026-12-22): the browser's Back brings the item back as it was
      expect(await page.locator('[data-nav-back]').count()).toBe(0);
      expect(await page.textContent('main')).not.toContain('Back to');
      await shot(page, 'knowledge-review-task-back-link', false);
      await page.goBack();
      await page.waitForSelector(`[data-rv-item="F${id.ag}"]`);
      expect(await hash(page)).toBe(before);
      await all(page);
      expect(await ddValue(page, '[data-rv-src]')).toBe('task');
      await page.keyboard.press('Escape');
      await page.goForward();
      await page.waitForSelector('[data-screen]');
      expect(await hash(page)).toBe('#task/globex/billing#21?step=s3');
      // Back again, the same way
      await page.goBack();
      await page.waitForSelector(`[data-rv-item="F${id.ag}"]`);
      expect(await hash(page)).toBe(before);
      // the node path leads to the node page, and Back returns to the item
      await page.click('[data-rv-crumb] [data-rv-node="service:billing"]');
      await page.waitForSelector('[data-knode-crumbs]');
      expect(await hash(page)).toMatch(/^#knowledge\/node\/service\//);
      await page.goBack();
      await page.waitForSelector(`[data-rv-item="F${id.ag}"]`);
      await all(page);
      await page.click('[data-rv-reset]');
      await page.keyboard.press('Escape');

      // ---- decisions: Fix wording and keep (the next item comes up); D drops; a reason in Details; K keeps
      await page.goto(`${w.url}/#knowledge/review/details/F${id.ag}`);
      await page.waitForSelector(`[data-rv-item="F${id.ag}"]`);
      await page.click('h1');
      await page.keyboard.press('f');
      await page.waitForSelector(`[data-rv-text="F${id.ag}"]:visible`);
      await page.fill(`[data-rv-text="F${id.ag}"]`, 'Billing workers need 2 GiB of memory each; 1 GiB runs out under load.');
      await page.click(`[data-rv-save="F${id.ag}"]`);
      await page.waitForSelector(`[data-rv-row="F${id.ag}"]`, { state: 'detached' });
      expect(await hash(page)).not.toContain(`F${id.ag}`);
      expect((await w.call('GET', `/api/knowledge/facts/${id.ag}/history`)).at(-1)).toMatchObject({ action: 'confirmed', text: 'Billing workers need 2 GiB of memory each; 1 GiB runs out under load.' });
      await page.goto(`${w.url}/#knowledge/review/details/F${id.p3}`);
      await page.waitForSelector(`[data-rv-item="F${id.p3}"]`);
      await page.click('h1');
      await page.keyboard.press('d');
      await page.waitForSelector(`[data-rv-row="F${id.p3}"]`, { state: 'detached' });
      expect((await w.call('GET', `/api/knowledge/facts/${id.p3}/history`)).at(-1)).toMatchObject({ action: 'rejected', status: 'retired' });
      await page.goto(`${w.url}/#knowledge/review/details/F${id.p1}`);
      await page.waitForSelector(`[data-rv-item="F${id.p1}"]`);
      await page.click('[data-rv-item] [data-rv-details] > summary');
      expect(await page.textContent('[data-rv-item] [data-rv-reject-go]')).toBe('Drop');
      await page.click('[data-rv-item] [data-rv-why="out of date"]');
      await page.press('[data-rv-item] [data-rv-reason]', 'Enter');
      await page.waitForSelector(`[data-rv-row="F${id.p1}"]`, { state: 'detached' });
      expect((await w.call('GET', `/api/knowledge/facts/${id.p1}/history`)).at(-1)).toMatchObject({ action: 'rejected' });
      await page.goto(`${w.url}/#knowledge/review/details/F${id.mem}`);
      await page.waitForSelector(`[data-rv-item="F${id.mem}"]`);
      await page.click('h1');
      await page.keyboard.press('k');
      await page.waitForSelector(`[data-rv-row="F${id.mem}"]`, { state: 'detached' });
      expect((await w.call('GET', `/api/knowledge/facts/${id.mem}/history`)).at(-1)).toMatchObject({ action: 'confirmed' });

      // ---- old addresses still land: an item, a group by its key
      await page.goto(`${w.url}/#knowledge/review/details/G:F${id.a},F${id.b}`);
      await page.waitForSelector(`[data-rv-item="G:F${id.a},F${id.b}"] [data-dup-group="F${id.a},F${id.b}"]`);
      expect(await page.$$eval('[data-rv-item] [data-dup-merged] ins', (xs) => xs.map((x) => x.textContent).join(''))).toMatch(/or node_count/);
      await shot(page, 'knowledge-review-1440-dusk-duplicate', false);
      await page.goto(`${w.url}/#knowledge/review/details/F${id.a},F${id.b}`);
      await page.waitForSelector(`[data-rv-item="G:F${id.a},F${id.b}"]`);
      await page.click(`[data-rv-item] [data-dup-merge]`);
      await page.waitForSelector(`[data-rv-row="G:F${id.a},F${id.b}"]`, { state: 'detached' });
      await all(page);
      await page.waitForSelector('[data-combine-undo]');
      await page.click('[data-combine-undo]');
      await page.waitForSelector(`[data-rv-row="G:F${id.a},F${id.b}"]`, { state: 'attached' });

      // ---- the vacuum: the nightly mode in words, Check now only reports, its report leads into the queue
      await pick(page, 'vacuum');
      await page.waitForSelector('[data-rv-item="vacuum"] [data-vacuum-mode="dry"]');
      expect(await page.textContent('[data-vacuum-mode]')).toBe('Nightly: report only');
      // the next run in the viewer's own time, the zone and UTC in its title
      const next = await page.textContent('[data-vacuum-next]');
      expect(next).toMatch(/^next (tonight|today|tomorrow|[A-Z][a-z]{2} \d+) \d\d:\d\d$/);
      expect(next).not.toContain('UTC');
      expect(await page.getAttribute('[data-vacuum-next]', 'title')).toMatch(/Europe\/Amsterdam .* UTC$/);
      expect(await page.textContent('[data-vacuum-check]')).toBe('Check now');
      expect(await page.getAttribute('[data-vacuum-check]', 'title')).toMatch(/Only reports/);
      expect(await page.textContent('[data-vacuum-clean]')).toBe('Clean up now (once)');
      await page.click('[data-vacuum-check]');
      await page.waitForFunction(() => /by anna/.test(document.querySelector('[data-vacuum-last]')?.textContent ?? ''));
      expect(await page.textContent('[data-vacuum-last]')).toMatch(/^Last check /);
      expect(await page.textContent('[data-vacuum-report]')).toMatch(new RegExp(`would merge.*F${id.loki2} → F${id.loki}.*the same text`));
      await shot(page, 'knowledge-review-1440-dusk-vacuum', false);
      const rev = await page.getAttribute('[data-vacuum-review]', 'href');
      await page.click('[data-vacuum-review]');
      await page.waitForFunction((h) => location.hash === h, rev);
      await page.waitForSelector('[data-rv-item]:not([data-rv-item="vacuum"])');
      await page.goBack();
      await page.waitForSelector('[data-rv-item="vacuum"]');
      // its settings: nightly at shows the viewer's own time; a Policy change waits for a second person here
      await page.click('[data-vacuum-settings] summary');
      expect(await page.textContent('[data-vacuum-settings]')).toMatch(/\d\d:\d\d your time \(Europe\/Amsterdam\)/);
      await page.uncheck('[data-vacuum-set="dryRun"]');
      await page.fill('[data-vacuum-set="quiet"]', '21:30-00:30');
      await page.click('[data-vacuum-save]');
      // the toast of Check now may still be up: wait for the one of the save
      await page.waitForFunction(() => /Vacuum settings saved/.test(document.querySelector('#toast.on')?.textContent ?? ''));
      expect(await page.textContent('#toast')).toMatch(/Vacuum settings saved as a change: it waits for an approval/);
      expect((await w.call('GET', '/api/config/proposals')).map((x: { why: string }) => x.why)).toContain('knowledge vacuum settings');
      // Clean up now (once): merges; Undo the run
      await page.click('[data-vacuum-clean]');
      await page.waitForSelector('[data-vacuum-undo-run]');
      expect(await page.textContent('[data-vacuum-last]')).toMatch(/Last clean-up .*merged [2-9]/);
      await page.click('[data-vacuum-undo-run]');
      await page.waitForSelector('[data-vacuum-action][data-undone]', { state: 'attached' });

      // ---- Back/Forward elsewhere: the chip of Servers & clusters comes back
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.waitForSelector('[data-infra-kind="cluster"]');
      await page.click('[data-infra-kind="cluster"]');
      await page.goto(`${w.url}/#knowledge/review/details`);
      await page.waitForSelector('[data-review-desk]');
      await page.goBack();
      await page.waitForSelector('[data-infra-kind="cluster"][aria-pressed="true"]');
      expect(errors).toEqual([]);

      // ---- a phone: the one item at once, the list in its drawer over the whole screen
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await signIn(phone, w);
      await phone.goto(`${w.url}/#knowledge/review/details`);
      await phone.waitForSelector('[data-rv-item] [data-rv-say]:visible');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await shot(phone, 'knowledge-review-390-dusk-item', false);
      await all(phone);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await shot(phone, 'knowledge-review-390-dusk-queue', false);
      await phone.click(`[data-rv-open="F${id.loki2}"], [data-rv-row]:not([data-rv-row="vacuum"]) [data-rv-open]`);
      await phone.waitForSelector('[data-rv-drawer]', { state: 'hidden' });
      await pick(phone, 'vacuum');
      await phone.waitForSelector('[data-rv-item="vacuum"]:visible');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await shot(phone, 'knowledge-review-390-dusk-vacuum', false);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
