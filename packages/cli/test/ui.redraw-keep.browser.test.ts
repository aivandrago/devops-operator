/**
 * Live redraws keep what is in the person's hands, in a real browser: the page is drawn anew (new nodes), and ticks,
 * a fold opened by hand, the keyboard focus, an inner scroll position and the
 * knowledge map (the same canvas, new data drawn into it) move over to it, through 5 rapid live redraws. A click whose
 * button is pressed while live redraws come lands where it was pressed; the redraw follows when the button is up.
 * /api/inbox and /api/tasks are stubbed with page.route in the shape core sends (50 findings, 30 jobs); the rest is a
 * real serve. Sample data only. With DOP_MEASURE=1 it also prints the time of a redraw of that page (shell + layout).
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
const MEASURE = process.env.DOP_MEASURE;
type Page = import('playwright-core').Page;

async function world(knowledge = false) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-keep-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  if (knowledge) {
    const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
    writeFileSync(join(agents, 'knowledge.yaml'), [
      `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
      `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
      `${H('Service', 'billing')}spec: { title: Billing API, team: payments, dependsOn: [ledger] }`,
      `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
    ].join('\n---\n'));
  }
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
/** 50 security findings as GET /api/inbox carries them, and one muted. */
const SECURITY = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, key: `source:sec:sec:wl-${i + 1}`, title: `High: finding ${i + 1} · Deployment shop/api-${i + 1}`, level: i < 3 ? 'critical' : 'high', severity: 'high',
  rank: i + 1, priority: 90 - i, check: `WL-${String(i + 1).padStart(3, '0')}`, subject: `Deployment shop/api-${i + 1}`, cluster: null, source: 'sec', proposal: 'Drop privileged.', isNew: false,
  changedAt: now - (i + 1) * 60_000, task: null, canTask: true, ward: true }));
const MUTED = [{ id: 99, key: 'source:sec:sec:wl-99', kind: 'source', status: 'open', severity: 'high', ward: true, figure: 60, title: 'High: Host network · DaemonSet skt-system/skt-agent', proposal: 'Use the pod network.',
  workspace: 'acme', first: now - 5 * 86_400_000, last: now - 600_000, seen: 4, hours: null, data: { source: 'sec', level: 'high', severity: 'high' },
  muted: { workspace: 'acme', key: 'source:sec:sec:wl-99', reason: 'the tuning agent needs the host network', by: 'anna', at: now - 7_200_000, until: null, mode: 'forever', forText: 'for good' } }];
const STATES = ['Executing', 'AwaitingApproval', 'Planned', 'Verifying', 'Blocked', 'New'];
/** 30 running jobs as GET /api/tasks carries them. */
const JOBS = Array.from({ length: 30 }, (_, i) => ({ key: `OPS-${100 + i}`, workspace: 'acme', title: `Job ${i + 1}`, state: STATES[i % STATES.length], playbook: 'p6-terraform-change', env: i % 3 ? 'staging' : 'prod-eu',
  created: now - (i + 2) * 3_000_000, updated: now - i * 600_000, spent: 0.12 }));

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}
async function stubInbox(page: Page) {
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const real = await (await r.fetch()).json() as Record<string, unknown>;
    await r.fulfill({ json: { ...real, security: SECURITY, securityMore: 0, securityMuted: MUTED } });
  }));
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const real = await (await r.fetch()).json() as unknown[];
    await r.fulfill({ json: [...real, ...JOBS] });
  }));
}
/** Marks the page drawn now; `fresh` tells whether it was drawn anew since (new nodes, not the marked ones). */
const markPage = (page: Page) => page.evaluate(() => { (document.querySelector('main') as HTMLElement & { _old?: boolean })._old = true; });
const fresh = (page: Page) => page.evaluate(() => !(document.querySelector('main') as HTMLElement & { _old?: boolean })._old);
/** Five live redraws at once, as when events come in a burst; waits until every one has drawn (or given way). */
const burst = (page: Page) => page.evaluate(async () => {
  const w = window as unknown as { refresh(byItself?: boolean): Promise<void> };
  await Promise.all(Array.from({ length: 5 }, () => w.refresh(true)));
  // a refresh that ended after a newer one draws once more (a microtask): let it end
  await new Promise((r) => setTimeout(r, 300));
});

describe.runIf(!!PW)('live redraws keep what is in the hands', () => {
  it('ticks, a fold, the focus, typed text, an inner scroll and a pressed button survive 5 rapid live redraws', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      // the Security group folds from 4 findings on (owner 2026-12-29): open, as the person who works it would have it
      await page.addInitScript(() => { const f = JSON.parse(localStorage.getItem('dop-folds') || '{}'); f['sec:security'] = true; localStorage.setItem('dop-folds', JSON.stringify(f)); });
      page.on('pageerror', (e) => errors.push(e.message));
      await stubInbox(page);
      await signIn(page, w);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-secitem="50"] [data-fsel="50"]');

      // three findings ticked, the Muted fold opened, the keyboard on "All seen"
      for (const id of [2, 7, 31]) await page.check(`[data-fsel="${id}"]`);
      await expect.poll(() => page.textContent('[data-fbulk] b')).toBe('3 selected');
      await page.click('[data-muted-fold=security] > summary');
      await page.waitForSelector('[data-muted-fold=security][open]');
      await page.focus('[data-sec-seen-all]');
      await markPage(page);
      await burst(page);
      expect(await fresh(page)).toBe(true);
      expect(await page.$$eval('[data-fsel]:checked', (xs) => xs.map((x) => x.getAttribute('data-fsel')))).toEqual(['2', '7', '31']);
      expect(await page.textContent('[data-fbulk] b')).toBe('3 selected');
      expect(await page.isVisible('[data-fbulk]')).toBe(true);
      expect(await page.$eval('[data-muted-fold=security]', (d) => (d as HTMLDetailsElement).open)).toBe(true);
      expect(await page.evaluate(() => !!document.activeElement && document.activeElement.matches('[data-sec-seen-all]') && document.activeElement.isConnected)).toBe(true);

      // a tick taken off and the fold closed by hand stay so too
      await page.uncheck('[data-fsel="7"]');
      await page.click('[data-muted-fold=security] > summary');
      await page.waitForSelector('[data-muted-fold=security]:not([open])');
      await markPage(page);
      await burst(page);
      expect(await fresh(page)).toBe(true);
      expect(await page.$$eval('[data-fsel]:checked', (xs) => xs.map((x) => x.getAttribute('data-fsel')))).toEqual(['2', '31']);
      expect(await page.$eval('[data-muted-fold=security]', (d) => (d as HTMLDetailsElement).open)).toBe(false);

      // a click pressed while the redraws come lands where it was pressed; the page is drawn when the button is up
      const sum = (await page.$('[data-muted-fold=security] > summary'))!;
      const at = (await sum.boundingBox())!;
      await page.mouse.move(at.x + 10, at.y + at.height / 2);
      await page.mouse.down();
      await markPage(page);
      await burst(page);
      expect(await fresh(page)).toBe(false); // held while the button is down
      await page.mouse.up();
      await page.waitForSelector('[data-muted-fold=security][open]');
      await expect.poll(() => fresh(page), { timeout: 5000 }).toBe(true); // the redraw it owed
      expect(await page.$eval('[data-muted-fold=security]', (d) => (d as HTMLDetailsElement).open)).toBe(true);

      // typed text, not sent: the live redraws wait (the page keeps state beside its fields); text, selection and
      // focus stay, typing goes on, and the next event after it is sent draws the page
      await page.goto(`${w.url}/#inbox/decisions`);
      await page.waitForSelector('[data-dec-search]');
      await page.click('[data-dec-search]');
      await page.keyboard.type('restart the db');
      await page.evaluate(() => (document.querySelector('[data-dec-search]') as HTMLInputElement).setSelectionRange(3, 7));
      await markPage(page);
      await burst(page);
      // the search is in the Decided fold of Needs you now: the fold keeps its own nodes while typed in (the page around
      // it may be drawn again); what counts is that nothing typed, selected or focused is lost
      expect(await page.evaluate(() => { const a = document.activeElement as HTMLInputElement; return [a.matches('[data-dec-search]'), a.value, a.selectionStart, a.selectionEnd]; })).toEqual([true, 'restart the db', 3, 7]);
      await page.keyboard.press('End');
      await page.keyboard.type(' now');
      expect(await page.inputValue('[data-dec-search]')).toBe('restart the db now');

      // a form the new page would not have (it is opened by hand, not kept): with text typed in it the live redraw
      // gives way, nothing typed or ticked goes; the next event after it is sent draws the page
      await page.goto(`${w.url}/#settings/profiles`);
      await page.click('[data-new-profile-open]');
      await page.waitForSelector('[data-new-profile]');
      await page.fill('[data-f=name]', 'lab');
      await page.check('[data-start=copy]');
      await page.waitForSelector('[data-copy=Agent]:visible');
      await markPage(page);
      await burst(page);
      expect(await fresh(page)).toBe(false);
      expect(await page.inputValue('[data-f=name]')).toBe('lab');
      expect(await page.isChecked('[data-start=copy]')).toBe(true);
      expect(await page.isVisible('[data-copy=Agent]')).toBe(true);

      // a phone: the page scrolled down stays where it was through the live redraws
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-secitem="50"]');
      const top = await page.evaluate(() => { window.scrollTo(0, 300); return window.scrollY; });
      expect(top).toBeGreaterThan(0);
      await page.waitForTimeout(100); // the scroll event
      await markPage(page);
      await burst(page);
      expect(await fresh(page)).toBe(true);
      expect(Math.abs(await page.evaluate(() => window.scrollY) - top)).toBeLessThan(4);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it('the knowledge map keeps its canvas and the focus on it; new data is drawn into it', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world(true);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      let proposed = 0;
      await page.route(/\/api\/knowledge\/map(\?.*)?$/, safeRoute(async (r) => {
        const real = await (await r.fetch()).json() as { nodes: { id: string; total: { proposed: number } }[] };
        for (const n of real.nodes) if (n.id === 'service:ledger') n.total.proposed = proposed;
        await r.fulfill({ json: real });
      }));
      await signIn(page, w);
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas[data-drawn]');
      await page.waitForSelector('[data-kmap-node="service:ledger"]');
      await page.evaluate(() => { (document.querySelector('[data-knowledge-map] canvas') as HTMLCanvasElement & { _mark?: boolean })._mark = true; });
      await page.focus('[data-knowledge-map] canvas');
      const same = () => page.evaluate(() => !!(document.querySelector('[data-knowledge-map] canvas') as HTMLCanvasElement & { _mark?: boolean } | null)?._mark);
      const typed = () => page.evaluate(() => (document.activeElement as HTMLElement).matches('[data-knowledge-map] canvas'));
      await markPage(page);
      await burst(page);
      expect(await fresh(page)).toBe(true); // the rest of the page is drawn anew
      expect(await same()).toBe(true);
      expect(await typed()).toBe(true);
      // new data: the same canvas, the list shows it
      proposed = 2;
      await burst(page);
      expect(await same()).toBe(true);
      await expect.poll(() => page.textContent('[data-kmap-node="service:ledger"] .kq'), { timeout: 5000 }).toBe('2');
      expect(await typed()).toBe(true);
      // the canvas still draws (its loop runs on the kept canvas)
      await page.evaluate(() => { (document.querySelector('[data-knowledge-map] canvas') as HTMLCanvasElement).dataset.drawn = ''; });
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-knowledge-map] canvas[data-drawn]:not([data-drawn=""])');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it.runIf(!!MEASURE)('measures a redraw of an Inbox with 30 jobs and 50 findings', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      await stubInbox(page);
      await signIn(page, w);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-secitem="50"] [data-fsel="50"]');
      // a fold open and the focus on a button: something to keep (ticks held every live redraw before, so none here)
      await page.click('[data-muted-fold=security] > summary');
      await page.focus('[data-sec-seen-all]');
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Performance.enable');
      const metrics = async () => Object.fromEntries(((await cdp.send('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.map((m) => [m.name, m.value]));
      const N = 30;
      await page.evaluate(async () => { const g = window as unknown as { refresh(b?: boolean): Promise<void> }; for (let i = 0; i < 5; i++) await g.refresh(true); });
      const m0 = await metrics();
      const r = await page.evaluate(async (n) => {
        const g = window as unknown as { shell(c: unknown): void; refresh(b?: boolean): Promise<void> };
        const orig = g.shell;
        const t: number[] = [], lay: number[] = [];
        g.shell = function (c: unknown) { const a = performance.now(); orig(c); const m = performance.now(); void document.body.offsetHeight; t.push(m - a); lay.push(performance.now() - m); };
        for (let i = 0; i < n; i++) await g.refresh(true);
        g.shell = orig;
        const med = (xs: number[]) => xs.slice().sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
        return { shell: med(t), layout: med(lay), n: t.length, nodes: document.querySelectorAll('*').length };
      }, N);
      const m1 = await metrics();
      const per = (k: string) => ((m1[k]! - m0[k]!) / N).toFixed(2);
      console.log(`MEASURE redraw of #inbox/overview (${r.nodes} elements, ${r.n} redraws): shell median ${r.shell.toFixed(2)} ms, layout after it ${r.layout.toFixed(2)} ms; per redraw: layouts ${per('LayoutCount')}, style recalcs ${per('RecalcStyleCount')}, layout ${(Number(per('LayoutDuration')) * 1000).toFixed(2)} ms, script ${(Number(per('ScriptDuration')) * 1000).toFixed(2)} ms`);
      expect(r.n).toBe(N);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
