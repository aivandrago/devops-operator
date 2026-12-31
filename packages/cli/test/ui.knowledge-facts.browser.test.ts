/**
 * Easier facts in a real browser: the Overview (the map) first, a starter fact filled in right in its sentence and
 * saved and confirmed with Enter, a chip from what dop knows, Fill all with Tab, Quick add from a map card and from a
 * tree node; dark theme and a 390 px phone.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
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

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-facts-'));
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
  return { url, anna, call, stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

describe.runIf(!!PW)('easier facts in the browser', () => {
  it('Overview first; fill blanks in place, Save and confirm with Enter; a chip; Fill all with Tab; quick add from a map card and a tree node; dark; a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // no tree yet: the Overview says so in one line (owner 2026-12-29); the Tree tab offers the templates
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-tree-none] [data-tree-start]');
      expect(await page.getAttribute('[data-knowledge-tab=map]', 'aria-selected')).toBe('true');
      expect(await page.locator('[data-tree-empty], [data-knowledge-template]').count()).toBe(0);
      await page.click('[data-tree-start]');
      await page.waitForSelector('[data-tree-empty] [data-knowledge-template]');
      expect(await page.getAttribute('[data-knowledge-tab=tree]', 'aria-selected')).toBe('true');
      const made = await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', repo1: 'globex/billing', service2: 'shop', repo2: 'acme/shop', facts: true } });
      expect(made.facts.filter((f: { status: string }) => f.status === 'proposed').length).toBe(6);

      // the Overview is the map, the first tab; #knowledge/map is the same page
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-tree] [data-node="org:globex"]');
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas');
      expect(await page.$$eval('[data-knowledge-tab]', (xs) => xs.map((x) => [x.getAttribute('data-knowledge-tab'), x.textContent!.replace(/\d+$/, '').trim()]))).toEqual([['map', 'Overview'], ['tree', 'Tree'], ['review', 'To review'], ['kb', 'From git']]);
      expect(await page.getAttribute('[data-knowledge-tab=map]', 'href')).toBe('#knowledge');
      expect(await page.getAttribute('[data-knowledge-tab=map]', 'aria-selected')).toBe('true');

      // + Fact on a map card: a quick add for that node, a topic chip, Enter adds it
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-add-fact="service:billing"]');
      await page.click('[data-kmap-add-fact="service:billing"]');
      await page.waitForSelector('[data-kmap-add="service:billing"] [data-fact-text]');
      await page.waitForFunction(() => !!document.activeElement?.closest('[data-kmap-add]') && document.activeElement!.hasAttribute('data-fact-text'));
      expect(await page.$eval('[data-kmap-add="service:billing"] [data-fact-node]', (e) => (e as HTMLElement & { value: string }).value)).toBe('service:billing');
      await page.fill('[data-kmap-add="service:billing"] [data-fact-text]', 'Billing deploys only through Argo CD.');
      await page.click('[data-kmap-add="service:billing"] [data-fact-topic=rule]');
      expect(await page.getAttribute('[data-kmap-add="service:billing"] [data-fact-topic=rule]', 'aria-pressed')).toBe('true');
      await shot(page, 'quick-add-map-card');
      await page.focus('[data-kmap-add="service:billing"] [data-fact-text]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.toast.on >> text=fact added');
      const svc = await w.call('GET', '/api/knowledge/services/billing');
      const added = svc.facts.find((f: { text: string }) => f.text === 'Billing deploys only through Argo CD.');
      expect(added).toMatchObject({ status: 'confirmed', node: 'service:billing', source: { kind: 'person', by: 'anna', topic: 'rule' } });
      await shot(page, 'knowledge-overview');

      // + Fact on a tree node: the quick add on top, set to that node, focused
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-node-add-fact="org:platform"]');
      await page.click('[data-node-add-fact="org:platform"]');
      await page.waitForFunction(() => (document.querySelector('[data-fact-form] [data-fact-node]') as HTMLElement & { value: string } | null)?.value === 'org:platform');
      await page.waitForFunction(() => document.activeElement?.hasAttribute('data-fact-text'));
      await page.keyboard.type('Platform is reached at #platform-help.');
      await page.click('[data-fact-form] [data-fact-topic=contact]');
      await shot(page, 'quick-add-tree');
      await page.click('[data-fact-add]');
      await page.waitForSelector('[data-node="org:platform"] [data-counts="1/1/0"]');

      // To review: blanks are inputs in the sentence, a visible hint, Save and confirm is on once all are filled; Enter in the last saves
      // (the desk: the queue lists them, the one open on the right has the blanks in its sentence)
      await page.goto(`${w.url}/#knowledge/review/details`);
      await page.waitForSelector('[data-fact] [data-fill-text]');
      expect(await page.locator('[data-rv-row][data-to-fill]').count()).toBe(6);
      expect(await page.locator('[data-fill-hint]').first().textContent()).toBe('Fill in the blanks, then Save and confirm.');
      const fid = (await page.locator('[data-rv-row]', { hasText: 'The on-call rotation lives in' }).first().getAttribute('data-rv-row'))!.slice(1);
      if (await page.isHidden('[data-rv-drawer]')) await page.click('[data-rv-all]'); // the list is in its drawer
      await page.click(`[data-rv-open="F${fid}"]`);
      await page.waitForSelector(`[data-fact="${fid}"] [data-fill-text]`);
      expect(await page.getAttribute(`[data-fact="${fid}"] input[data-blank="0"]`, 'placeholder')).toBe('the tool or page with the rotation');
      expect(await page.isDisabled(`[data-fact-fill="${fid}"]`)).toBe(true);
      expect(await page.textContent(`[data-fact-reject="${fid}"]`)).toBe('Not needed');
      await shot(page, 'review-fill-in-place');
      await page.fill(`[data-fact="${fid}"] input[data-blank="0"]`, 'the team calendar');
      expect(await page.isDisabled(`[data-fact-fill="${fid}"]`)).toBe(false);
      await shot(page, 'review-fill-in-place-filled');
      await page.press(`[data-fact="${fid}"] input[data-blank="0"]`, 'Enter');
      await page.waitForSelector(`[data-fact="${fid}"]`, { state: 'detached' });
      const h = await w.call('GET', `/api/knowledge/facts/${fid}/history`);
      expect(h.map((x: { action: string; by: string }) => [x.action, x.by])).toEqual([['proposed', expect.stringContaining('anna')], ['edited', 'anna'], ['confirmed', 'anna']]);
      expect(h[2].text).toBe('The on-call rotation lives in the team calendar.');
      // a chip from what dop knows (the Policy's approvers) fills the blank
      const aid = (await page.locator('[data-rv-row]', { hasText: 'Production changes need approval from' }).first().getAttribute('data-rv-row'))!.slice(1);
      if (await page.isHidden('[data-rv-drawer]')) await page.click('[data-rv-all]'); // the list is in its drawer
      await page.click(`[data-rv-open="F${aid}"]`);
      await page.waitForSelector(`[data-fact="${aid}"] [data-suggest-value="platform-lead"]`);
      await page.click(`[data-fact="${aid}"] [data-suggest-value="platform-lead"]`);
      expect(await page.inputValue(`[data-fact="${aid}"] input[data-blank="0"]`)).toBe('platform-lead');
      await shot(page, 'review-suggestion-chip');
      await page.fill(`[data-fact="${aid}"] input[data-blank="0"]`, '');

      // Fill all: the sentences in one list, Tab from blank to blank, the count, one button for the filled ones
      if (await page.isHidden('[data-rv-drawer]')) await page.click('[data-rv-all]'); // the list is in its drawer
      await page.click('[data-rv-ai] > summary');
      await page.click('[data-fill-all=on]');
      await page.waitForSelector('[data-fill-all-list]');
      expect(await page.locator('[data-fill-row]').count()).toBe(5);
      expect(await page.textContent('[data-fill-count]')).toBe('0 of 5 filled');
      expect(await page.isDisabled('[data-fill-save]')).toBe(true);
      await page.focus('[data-fill-row] input[data-blank="0"]');
      // newest first: the runbooks of shop and billing, then how the team is reached
      await page.keyboard.type('docs/runbooks of globex/shop');
      await page.keyboard.press('Tab');
      await page.keyboard.type('docs/runbooks of globex/billing');
      await page.keyboard.press('Tab');
      await page.keyboard.type('#platform-help');
      expect(await page.textContent('[data-fill-count]')).toBe('3 of 5 filled');
      await page.keyboard.press('Escape');   // the list of known channels of the last blank
      await shot(page, 'fill-all');
      await page.click('[data-fill-save]');
      await page.waitForSelector('.toast.on >> text=3 facts saved and confirmed');
      await page.waitForFunction(() => document.querySelector('[data-fill-count]')?.textContent === '0 of 2 filled');
      expect((await w.call('GET', '/api/knowledge/proposals')).length).toBe(2);

      // a phone: Fill all and a card with blanks fit
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await fits(page)).toBe(true);
      await shot(page, 'fill-all-390');
      await page.goto(`${w.url}/#knowledge/review/details`);
      await page.waitForSelector('[data-rv-all]');
      if (await page.isHidden('[data-rv-drawer]')) await page.click('[data-rv-all]'); // the list is in its drawer
      await page.waitForSelector('[data-rv-row][data-to-fill]');
      expect(await fits(page)).toBe(true);
      await page.click('[data-rv-row][data-to-fill] [data-rv-open]');
      await page.waitForSelector('[data-fact] [data-fill-text]');
      expect(await fits(page)).toBe(true);
      await shot(page, 'review-fill-in-place-390');
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas');
      expect(await fits(page)).toBe(true);
      await shot(page, 'knowledge-overview-390');
      // dark
      await page.setViewportSize({ width: 1360, height: 900 });
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.goto(`${w.url}/#knowledge/review/details`);
      await page.reload();
      await page.waitForSelector('[data-fact] [data-fill-text]');
      await page.fill('[data-fact] input[data-blank="0"]', 'a half-typed answer');
      await shot(page, 'review-fill-in-place-dark');
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
