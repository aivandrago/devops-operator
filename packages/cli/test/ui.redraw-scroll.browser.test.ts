/**
 * A live redraw keeps the window's scroll, in a real browser (owner 2026-12-27: Knowledge jumped back to the top a
 * moment after it opened). Each page is opened (by a link from another page, then by a reload), every read of it has ended, the person scrolls down, then something
 * changes elsewhere (a fact added through the API: an audit event on the stream) and the page is drawn again by itself:
 * the scroll stays where the person put it. The knowledge map, the Tree, To review, the Inbox and Sources. /api/inbox is
 * stubbed with 40 findings so that the Inbox is taller than the window; the rest is a real serve. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-scroll-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    ...Array.from({ length: 12 }, (_, i) => `${H('Service', `svc-${i}`)}spec: { title: Service ${i}, team: payments }`),
  ].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const SECURITY = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, key: `source:sec:sec:wl-${i + 1}`, title: `High: finding ${i + 1} · Deployment shop/api-${i + 1}`, level: 'high', severity: 'high',
  rank: i + 1, priority: 90 - i, check: `WL-${String(i + 1).padStart(3, '0')}`, subject: `Deployment shop/api-${i + 1}`, cluster: null, source: 'sec', proposal: 'Drop privileged.', isNew: false,
  changedAt: now - (i + 1) * 60_000, task: null, canTask: true, ward: true }));

/** Counts the page's reads (the event stream aside), so a test can wait until every one has ended. */
const COUNT_READS = () => {
  const w = window as unknown as { __reads: { started: number; open: number; at: number } };
  w.__reads = { started: 0, open: 0, at: 0 };
  const f0 = window.fetch;
  window.fetch = function (...a: Parameters<typeof fetch>) {
    w.__reads.started++; w.__reads.open++;
    return f0.apply(this, a).finally(() => { w.__reads.open--; w.__reads.at = performance.now(); });
  } as typeof fetch;
};
const reads = (page: Page) => page.evaluate(() => (window as unknown as { __reads: { started: number; open: number; at: number } }).__reads);
/** Every read of the page has ended and none started for 600 ms. */
async function settled(page: Page) {
  await expect.poll(() => page.evaluate(() => { const r = (window as unknown as { __reads: { open: number; at: number } }).__reads; return r.open === 0 && performance.now() - r.at > 600; }), { timeout: 15_000 }).toBe(true);
}

describe.runIf(!!PW)('a live redraw keeps the scroll', () => {
  it('the map, Tree, To review, Inbox and Sources stay where the person scrolled when a change elsewhere redraws them', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    let n = 0;
    // an audit event on the stream: a fact added through the API, not by this page
    const change = async () => {
      const r = await fetch(`${w.url}/api/knowledge/facts`, { method: 'POST', headers: { Authorization: `Bearer ${w.anna}`, 'X-DOP': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ node: 'service:svc-1', text: `Svc 1 note ${++n}.` }) });
      expect(r.status).toBe(200);
    };
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 320 }, reducedMotion: 'reduce' });
      // the Security group folds from 4 findings on (owner 2026-12-29): open, as the person who works it would have it
      await page.addInitScript(() => { const f = JSON.parse(localStorage.getItem('dop-folds') || '{}'); f['sec:security'] = true; localStorage.setItem('dop-folds', JSON.stringify(f)); });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(COUNT_READS);
      await page.route('**/api/inbox', safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        const real = await (await r.fetch()).json() as Record<string, unknown>;
        await r.fulfill({ json: { ...real, security: SECURITY, securityMore: 0 } });
      }));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      for (const [hash, ready, redrawn] of [
        ['#knowledge', '[data-knowledge-map] canvas', 'anew'],
        ['#knowledge/tree', '[data-blk=tree]', 'in place'], // knowledge-tree.js draws into the page it keeps
        ['#knowledge/review', '[data-knowledge-tab=review].on', 'maybe'], // the quick questions may hold the page
        ['#inbox/needs', '[data-secitem="40"]', 'anew'],
        ['#sources', '#systems', 'anew'],
      ] as const) for (const how of ['link', 'reload']) {
        const at = `${hash} (${how})`;
        if (how === 'link') {
          // from another page, as by a click in the menu: a new entry, drawn from the top
          await page.goto(`${w.url}/#settings`);
          await page.waitForSelector('main');
          await settled(page);
          await page.evaluate((x) => { location.hash = x; }, hash);
        } else await page.reload(); // the address loaded in the window again: nav puts back its last scroll for a moment
        await page.waitForSelector(ready);
        await settled(page);
        const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
        expect(max, `${at} is taller than the window`).toBeGreaterThan(120);
        const y = Math.min(300, max - 10);
        await page.evaluate((top) => window.scrollTo({ top, left: 0, behavior: 'instant' }), y);
        await page.waitForTimeout(200); // the scroll is seen by the page (its handlers keep it)
        await page.evaluate(() => { (document.querySelector('main') as HTMLElement & { _old?: boolean })._old = true; });
        const before = (await reads(page)).started;
        await change();
        // the page read its data again (the redraw), and every read ended
        if (redrawn === 'maybe') await page.waitForTimeout(1500);
        else await expect.poll(async () => (await reads(page)).started, { timeout: 10_000, message: `${at} redraws on the event` }).toBeGreaterThan(before);
        await settled(page);
        await page.waitForTimeout(300);
        if (redrawn === 'anew') expect(await page.evaluate(() => !(document.querySelector('main') as HTMLElement & { _old?: boolean })._old), `${at} was drawn anew`).toBe(true);
        expect.soft(Math.abs(await page.evaluate(() => scrollY) - y), `${at} keeps the scroll`).toBeLessThan(3);
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
