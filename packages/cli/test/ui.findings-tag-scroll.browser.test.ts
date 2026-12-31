/**
 * Inbox → Findings, a tag picked (owner 2026-12-29): a What link or a bar of Recipes and tags stays on Recipes and
 * tags with the tag in the address (?view=recipes&tag=…) and draws the open findings of that tag under the table, the
 * row marked; that list comes to the top of the window (under the sticky bar) with the focus, once per address: a live
 * redraw of the same address and Back/Forward leave the scroll alone, Back puts the old one back. An old Proposals
 * ?tag= link still filters, scrolled the same way. /api/improve and /api/findings are stubbed in the shape core sends;
 * the rest is a real serve. Sample data only. With DOP_SHOTS=<dir> it also writes a screenshot (Haze, 1440).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findingGroups } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fts-'));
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
const TAG = 'kubernetes workloads';
const KEY = `theme:${TAG}`;
// a long table (the list under it starts below the fold), the tag in its middle and first in the chart (most hours)
const ROWS = Array.from({ length: 30 }, (_, i) => (i === 14
  ? { what: TAG, kind: 'tag', tasks: 9, perMonth: 9, hoursPerMonth: 40, done: 0, failed: 0 }
  : i % 3 === 0 ? { what: `p${i}-change`, kind: 'playbook', tasks: 30 - i, perMonth: 30 - i, hoursPerMonth: 30 - i, done: 3, failed: 1 }
    : { what: `topic ${i}`, kind: 'tag', tasks: 30 - i, perMonth: 30 - i, hoursPerMonth: null, done: 0, failed: 0 }));
const CLOUD = ROWS.filter((x) => x.kind === 'tag').map((x) => ({ key: `theme:${x.what}`, label: x.what, group: 'theme', count: x.tasks, topic: 'k8s' }));
const base = { workspace: 'acme', first: now - 5 * 86_400_000, last: now - 600_000, seen: 4, hours: null, fixKind: 'pr', status: 'open', severity: 'medium', data: {} };
const OPEN = [
  { ...base, id: 11, key: KEY, kind: 'theme', figure: 9, title: `"${TAG}" comes back: 9 tickets in 30 days`, proposal: 'A playbook for it.' },
  ...Array.from({ length: 12 }, (_, i) => ({ ...base, id: 20 + i, key: `theme:topic ${i + 100}`, kind: 'theme', figure: 5, title: `Theme ${i + 100} comes back`, proposal: 'Look at it.' })),
];
const findingsBody = (u: URL) => {
  const st = u.searchParams.get('status') ?? 'open';
  return { findings: st === 'open' ? OPEN : [], muted: [], person: true, tracker: null, dryRun: true, mayFile: true,
    autoFile: { rule: null, on: false, next: [], interrupted: [], today: 0, perDay: 0 } };
};

type Page = import('playwright-core').Page;
const hash = (page: Page) => page.evaluate(() => location.hash);
/** Where an element is against the sticky bar: its top, the bar's height, the scroll, how far the page scrolls. */
const placeOf = (page: Page, sel: string) => page.$eval(sel, (e) => ({
  top: Math.round(e.getBoundingClientRect().top), bar: Math.round(document.querySelector('.top')!.getBoundingClientRect().height),
  y: Math.round(scrollY), max: Math.round(document.scrollingElement!.scrollHeight - innerHeight), focused: document.activeElement === e,
}));
/** At the top under the bar, or the page scrolled as far as it goes. */
const atTop = (p: { top: number; bar: number; y: number; max: number }) => (Math.abs(p.top - (p.bar + 8)) <= 4 || p.y >= p.max - 2) && p.top >= p.bar;

describe.runIf(!!PW)('Inbox → Findings: a tag picked', () => {
  it('Recipes and tags: the tag\'s open findings under the table, scrolled to once; Back restores; an old ?tag= link still filters', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => { errors.push(e.message); console.log('page error:', e.message); });
      await page.route(/\/api\/findings(\?.*)?$/, safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        await r.fulfill({ json: findingsBody(new URL(r.request().url())) });
      }));
      await page.route((u) => u.pathname === '/api/findings/groups', (r) => {
        const g = findingGroups(OPEN as unknown as Parameters<typeof findingGroups>[0], { now, hosts: 'all', envOf: () => 'production' });
        return r.fulfill({ json: { ...g, problems: g.rules.length } });
      });
      await page.route((u) => u.pathname === '/api/improve', (r) => r.fulfill({ json: { days: 30, rows: ROWS, cloud: CLOUD } }));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));

      // ---- Recipes and tags, scrolled a little: the row's link keeps the sub-tab
      await page.goto(`${w.url}/#inbox/findings?view=recipes`);
      await page.reload();
      const link = `[data-improve-tag="${KEY}"]`;
      await page.waitForSelector(link);
      expect(await page.getAttribute(link, 'href')).toBe('#inbox/findings?view=recipes&tag=theme%3Akubernetes+workloads');
      expect(await page.getAttribute(`[data-improve-bar="${TAG}"]`, 'href')).toBe('#inbox/findings?view=recipes&tag=theme%3Akubernetes+workloads');
      expect(await page.locator('[data-fd-tag-findings]').count()).toBe(0);
      await page.$eval(link, (e) => e.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(200);
      const before = await page.evaluate(() => Math.round(scrollY));
      expect(before).toBeGreaterThan(0);

      // ---- the click: same sub-tab, the tag in the address, its open findings under the table at the top, focused
      await page.click(link);
      await page.waitForSelector(`[data-fd-tag-findings="${KEY}"] [data-findings] [data-finding="${KEY}"]`);
      expect(await hash(page)).toBe('#inbox/findings?view=recipes&tag=theme%3Akubernetes+workloads');
      expect(await page.getAttribute('[data-fd-view=recipes]', 'aria-selected')).toBe('true');
      expect(await page.isVisible('[data-blk=recipes-and-tags] [data-improve]')).toBe(true);
      expect(await page.locator('[data-fd-tag-findings] [data-finding]').count()).toBe(1);
      expect(await page.textContent('[data-fd-tag-findings] h3')).toBe(`Open findings: ${TAG} (1)`);
      expect(await page.textContent('[data-fd-tag-findings] [data-cloud-filter]')).toContain(`Showing "${TAG}" only.`);
      expect(await page.$$eval('[data-improve] tr.sel', (xs) => xs.map((x) => x.getAttribute('data-what')))).toEqual([TAG]);
      // select + bulk on the list, as in Proposals
      expect(await page.locator('[data-fd-tag-findings] [data-fbulk]').count()).toBe(1);
      await page.waitForFunction(() => Math.round(scrollY) > 0);
      const at = await placeOf(page, '[data-fd-tag-findings]');
      expect(atTop(at), JSON.stringify(at)).toBe(true);
      expect(at.focused).toBe(true);
      expect(at.y).toBeGreaterThan(before);
      expect(await page.isVisible(`[data-fd-tag-findings] [data-finding="${KEY}"]`)).toBe(true);
      const card = await page.$eval(`[data-fd-tag-findings] [data-finding="${KEY}"]`, (e) => Math.round(e.getBoundingClientRect().top));
      expect(card).toBeLessThan(900);
      if (SHOTS) { await page.mouse.move(0, 0); await page.screenshot({ path: join(SHOTS, 'recipes-tag-list-haze-1440.png') }); }

      // ---- a live redraw of the same address does not scroll again
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
      await page.evaluate(() => document.querySelector('[data-fd-tag-findings]')!.setAttribute('data-old', ''));
      await page.evaluate('refresh(true)');
      await page.waitForSelector('[data-fd-tag-findings]:not([data-old])');
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => Math.round(scrollY))).toBe(0);
      // the same link again: scrolled to again (no address change)
      await page.click(link);
      await page.waitForFunction(() => Math.round(scrollY) > 0);
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
      await page.waitForTimeout(200);

      // ---- Back: Recipes and tags without the tag, at the scroll it had; Forward keeps its own scroll too
      await page.goBack();
      await page.waitForSelector('[data-fd-tag-findings]', { state: 'detached' });
      expect(await hash(page)).toBe('#inbox/findings?view=recipes');
      await page.waitForFunction((y) => Math.abs(scrollY - y) < 3, before);
      await page.waitForTimeout(400);
      expect(Math.abs((await page.evaluate(() => scrollY)) - before)).toBeLessThan(3);
      await page.goForward();
      await page.waitForSelector('[data-fd-tag-findings]');
      await page.waitForTimeout(600);
      expect(await page.evaluate(() => Math.round(scrollY))).toBe(0);

      // ---- Show all: the tag leaves the address in place, the list goes, the row unmarked
      await page.click('[data-fd-tag-findings] [data-cloud-clear]');
      await page.waitForSelector('[data-fd-tag-findings]', { state: 'detached' });
      expect(await hash(page)).toBe('#inbox/findings?view=recipes');
      expect(await page.locator('[data-improve] tr.sel').count()).toBe(0);

      // ---- an old Proposals ?tag= link (pasted): still filters, its note and card at the top
      await page.goto(`${w.url}/#inbox/tasks`);
      await page.waitForSelector('[data-itab=tasks][aria-selected=true]');
      await page.goto(`${w.url}/#inbox/findings?tag=theme%3Akubernetes+workloads`);
      await page.waitForSelector('[data-blk=proposals] [data-cloud-filter]:not([hidden])');
      expect(await page.getAttribute('[data-fd-view=proposals]', 'aria-selected')).toBe('true');
      expect(await page.textContent('[data-cloud-filter]:not([hidden])')).toContain(`Showing "${TAG}" only.`);
      await page.waitForSelector(`[data-findings] [data-finding="${KEY}"]`, { state: 'visible' });
      expect(await page.locator('[data-findings] [data-finding]:visible').count()).toBe(1);
      await page.waitForTimeout(300);
      const p = await placeOf(page, '[data-blk=proposals] [data-cloud-filter]');
      expect(atTop(p), JSON.stringify(p)).toBe(true);
      expect(p.focused).toBe(true);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
