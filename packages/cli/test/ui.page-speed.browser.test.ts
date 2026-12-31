/**
 * Pages and their answers in a real browser, against a real serve with sample data: an answer cut on its way (a 200
 * whose body is not whole JSON, as a proxy that lost the connection sends) is tried again and never reaches a page as
 * null ("Cannot set properties of null" on Knowledge); when it stays cut the page says so in plain words. A page is
 * drawn without waiting for the menu's Knowledge count (read after it), and a GET asked twice at once is one request. UI files carry an
 * ETag and come back as 304; API answers carry Server-Timing.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-speed-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments }`,
  ].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  k.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD from the main branch.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  k.addFact({ node: 'service:billing', text: 'Billing keeps its secrets in Vault.', status: 'proposed', source: { kind: 'agent', by: 'terraform-specialist' } });
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

async function signedIn(w: Awaited<ReturnType<typeof world>>, b: import('playwright-core').Browser) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true }); // the test reads the page's own variables
  const page = await ctx.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript(() => { (window as unknown as { __dopRetryMs: number[] }).__dopRetryMs = [50, 50]; });
  await page.goto(`${w.url}/`);
  expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
  return { ctx, page };
}
/** A 200 with a JSON body cut in the middle, as a proxy sends when the upstream closed mid-answer. */
const cutBody = async (route: import('playwright-core').Route) => {
  const r = await route.fetch();
  const t = await r.text();
  await route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: t.slice(0, Math.max(1, Math.floor(t.length / 2))) });
};
const toastText = (page: Page) => page.evaluate(() => document.getElementById('toast')?.textContent ?? '');

describe.runIf(!!PW)('page speed and cut answers in the browser', () => {
  it('a cut answer of the Knowledge map is tried again: the map draws, no "Cannot set properties of null"', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const { page } = await signedIn(w, b);
      page.on('pageerror', (e) => errors.push(e.message));
      let tries = 0;
      await page.route('**/api/knowledge/map', async (r) => { tries++; if (tries === 1) await cutBody(r); else await r.continue(); });
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-kpi=k-services]');
      expect(tries).toBeGreaterThanOrEqual(2);
      expect(await toastText(page)).not.toMatch(/Cannot set properties/);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it('an answer that stays cut: a plain message on the page, never a TypeError', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const { page } = await signedIn(w, b);
      page.on('pageerror', (e) => errors.push(e.message));
      let tries = 0;
      await page.route('**/api/knowledge/map', async (r) => { tries++; await cutBody(r); });
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForFunction(() => /did not arrive whole/.test(document.querySelector('main')?.textContent ?? ''));
      expect(tries).toBe(3); // the first and two more
      expect(await page.evaluate(() => document.querySelector('main')!.textContent)).not.toMatch(/Cannot set properties/);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it('a page is drawn while the menu\'s Knowledge count is still on its way; the badge is painted when it comes; one request for a GET asked twice', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const { page } = await signedIn(w, b);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('main h1, main .phd');
      await page.waitForFunction('kcAt > 0'); // the count read after the page has come
      // the list of To review hangs: Sources and Settings are drawn anyway
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const gets: string[] = [];
      page.on('request', (r) => { const u = new URL(r.url()); if (r.method() === 'GET' && u.pathname.startsWith('/api/')) gets.push(u.pathname + u.search); });
      // the badge reads only the number (?count=1), not the whole list
      await page.route((u) => u.pathname === '/api/knowledge/desk', async (r) => { await held; await r.continue(); });
      const asked = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/knowledge/desk');
      await page.evaluate(() => { (window as unknown as { kcStale: () => void }).kcStale(); location.hash = '#sources'; });
      await page.waitForSelector('main [data-feed], main #systems', { timeout: 10_000 });
      await asked; // the count is read after the page, and still on its way
      release();
      await page.waitForFunction('kcAt > 0');
      // the badge says the count just read (none when nothing waits)
      const n = await page.evaluate('knowledgeCount') as number;
      if (n) expect(await page.textContent('.top nav a[href="#knowledge"] .n')).toBe(String(n));
      else expect(await page.locator('.top nav a[href="#knowledge"] .n').count()).toBe(0);
      // Sources asks for the resources and the connections in two places at once: one request each
      expect(gets.filter((x) => x === '/api/config/resources').length).toBe(1);
      expect(gets.filter((x) => x === '/api/connections').length).toBe(1);
      expect(gets.filter((x) => x.startsWith('/api/knowledge/desk'))).toEqual(['/api/knowledge/desk?count=1']);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it('Inbox: the numbers strip stays in the page column beside the chat, wrapping there, at every width in Haze, Dusk and Day', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const { page } = await signedIn(w, b);
      page.on('pageerror', (e) => errors.push(e.message));
      for (const theme of ['haze', 'dark', 'light']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        for (const [width, height] of [[1024, 800], [1280, 800], [1366, 768], [1440, 900], [1536, 864], [1680, 1050], [1920, 1243]] as const) {
          await page.setViewportSize({ width, height });
          await page.goto(`${w.url}/#inbox`);
          await page.waitForSelector('.istrip .ist[data-ist=jobs]');
          // real-length numbers, as a busy profile shows them
          await page.evaluate(() => {
            const set = (k: string, html: string) => { const e = document.querySelector(`.istrip [data-ist=${k}]`); if (e) e.innerHTML = html; };
            set('jobs', '<b>65</b> open jobs · 6 running'); set('spend', '<b>$3.74</b> of $10 today'); set('sources', '<b>11</b> of 11 sources flowing');
            const p = document.querySelector('.istrip [data-ist=pollers]') ?? document.querySelector('.istrip')!.appendChild(Object.assign(document.createElement('a'), { className: 'ist' }));
            p.innerHTML = '<b>10k</b> poller checks · $0';
          });
          for (const y of [0, 60, 200]) {
            await page.evaluate((yy) => window.scrollTo(0, yy), y);
            const r = await page.evaluate(() => {
              const box = (e: Element) => e.getBoundingClientRect();
              const chat = document.querySelector('.sidechat');
              const shown = !!chat && getComputedStyle(chat).visibility !== 'hidden' && getComputedStyle(chat).position !== 'fixed';
              const c = chat ? box(chat) : null;
              const strip = document.querySelector('.istrip')!;
              const items = [...strip.querySelectorAll('.ist, [data-istrip-toggle]')].map(box);
              const over = shown && c ? items.filter((i) => i.right > c.left + 0.5 && i.bottom > c.top && i.top < c.bottom).length : 0;
              return { shown, over, stripRight: box(strip).right, chatLeft: c ? c.left : null, clipped: strip.scrollWidth > strip.clientWidth + 1 };
            });
            expect({ theme, width, y, over: r.over, clipped: r.clipped }).toEqual({ theme, width, y, over: 0, clipped: false });
            if (width > 1100) { expect(r.shown).toBe(true); expect(r.stripRight).toBeLessThanOrEqual(r.chatLeft! + 0.5); }
          }
        }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);

  it('UI files carry an ETag and come back as 304; API answers say how long core took (Server-Timing)', async () => {
    const w = await world();
    try {
      const a = await fetch(`${w.url}/`);
      const tag = a.headers.get('etag');
      expect(a.status).toBe(200);
      expect(tag).toMatch(/^"[A-Za-z0-9_-]+"$/);
      await a.arrayBuffer();
      const again = await fetch(`${w.url}/`, { headers: { 'If-None-Match': tag! } });
      expect(again.status).toBe(304);
      expect((await again.arrayBuffer()).byteLength).toBe(0);
      const weak = await fetch(`${w.url}/`, { headers: { 'If-None-Match': `W/${tag}` } });
      expect(weak.status).toBe(304);
      const s = await fetch(`${w.url}/api/session`);
      expect(s.headers.get('server-timing')).toMatch(/^app;dur=\d+(\.\d)?$/);
    } finally { await w.stop(); }
  }, 60_000);
});
