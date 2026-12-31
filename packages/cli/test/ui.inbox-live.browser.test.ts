/**
 * The Inbox stays live (owner 2026-12-29), in a real browser with a real
 * serve: a change made through the API shows in the Inbox within 5 s while the event stream is up; while a search is
 * typed in Jobs (that held every live redraw before); while the stream is gone for good (a proxy's 502 after a deploy:
 * the browser gives an EventSource up, the page reads the Inbox every 5 s and opens the stream again); not while the
 * tab is hidden, at once when it is shown again. The focus and the typed words stay where they were.
 * And a task the budget stopped between two steps (CHAT-1): its card offers Retry, off with the reason and the way to
 * Spend while the budget is still spent.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-live-ui-'));
  const script = join(dir, 'script.json');
  // no playbook fits: each new task stops before its plan, which is enough for a row in Jobs
  writeFileSync(script, JSON.stringify({ triage: { summary: 'x', playbook: 'nope', environment: 'staging', inputs: [], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  const url = `http://127.0.0.1:${port}`;
  const newTask = async (title: string) => {
    const r = await fetch(`${url}/api/tasks`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, body: JSON.stringify({ title }) });
    return ((await r.json()) as { task: string }).task;
  };
  return { url, token, newTask, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('inbox live', () => {
  let w: Awaited<ReturnType<typeof world>>;
  let b: Browser;
  let page: Page;
  const errors: string[] = [];
  beforeAll(async () => {
    w = await world();
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.fill('input[aria-label="API token"]', w.token);
    await page.click('button:has-text("Sign in")');
    await page.waitForSelector('[data-jobs-search]');
    await page.waitForSelector('#livedot.on');
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  /** Makes a task through the API and returns how long the Inbox took to show its row. */
  async function shows(title: string, ms = 5000): Promise<number> {
    const key = await w.newTask(title);
    const t0 = Date.now();
    await page.waitForSelector(`[data-jobs-list] [data-key="job:${key}"]`, { state: 'attached', timeout: ms + 1500 });
    return Date.now() - t0;
  }

  it('a change made elsewhere shows within 5 s while the stream is up', async () => {
    expect(await shows('Live one')).toBeLessThanOrEqual(5000);
  }, 30_000);

  it('a search typed in Jobs holds nothing: the change shows, the focus and the words stay', async () => {
    await page.click('[data-jobs-search]');
    await page.keyboard.type('live');
    expect(await shows('Live two')).toBeLessThanOrEqual(5000);
    expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-jobs-search'))).toBe(true);
    expect(await page.inputValue('[data-jobs-search]')).toBe('live');
  }, 30_000);

  it('the stream gone for good (a 502 on reconnect): the Inbox is read every 5 s, the stream opens again', async () => {
    await page.route('**/api/events', (r) => r.fulfill({ status: 502, body: 'bad gateway' }));
    // the old stream ends; the browser's own reconnect gets the 502 and gives up (readyState 2)
    // `es` is a top-level let of the page's script: reachable by a global expression, not as a property of window
    await page.evaluate('es.close(); es.dispatchEvent(new Event("error"))');
    await page.waitForSelector('#livedot:not(.on)');
    expect(await shows('Live three')).toBeLessThanOrEqual(6000); // one read every 5 s, plus the read itself
    await page.unroute('**/api/events');
    await page.waitForSelector('#livedot.on', { timeout: 40_000 });
    expect(await shows('Live four')).toBeLessThanOrEqual(5000);
  }, 90_000);

  it('hidden: nothing is read; shown again: drawn at once', async () => {
    let reads = 0;
    const count = (r: import('playwright-core').Request) => { if (r.url().includes('/api/inbox')) reads++; };
    page.on('request', count);
    const hide = (on: boolean) => page.evaluate((x) => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => x }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (x ? 'hidden' : 'visible') }); document.dispatchEvent(new Event('visibilitychange')); }, on);
    await hide(true);
    await page.waitForTimeout(500);
    reads = 0;
    const key = await w.newTask('Live five');
    await page.waitForTimeout(6000);
    expect(reads).toBe(0);
    expect(await page.locator(`[data-jobs-list] [data-key="job:${key}"]`).count()).toBe(0);
    await hide(false);
    const t0 = Date.now();
    await page.waitForSelector(`[data-jobs-list] [data-key="job:${key}"]`, { state: 'attached', timeout: 3000 });
    expect(Date.now() - t0).toBeLessThan(2500);
    page.off('request', count);
  }, 30_000);

  it('a task the budget stopped: Retry, off with the reason and Spend while it is still spent', async () => {
    const card = (spent: string | null) => ({ task: 'CHAT-1', title: 'Clean PR from fresh main', since: Date.now() - 3_600_000, step: 'change', reason: 'daily budget of $10 is spent', budget: { stops: spent, href: '#settings/finance/spend', usdPerTask: 3, inForce: 3, spent: 1.2, raiseUsd: 3 }, retry: true });
    // its own task budget spent: Raise this task's budget beside Retry
    const own = { task: 'CHAT-2', title: 'Own budget spent', since: Date.now() - 3_600_000, step: 'change', reason: 'task budget of $3 is spent', budget: { stops: 'task budget of $3 is spent', href: '#settings/finance/spend', usdPerTask: 3, inForce: 3, spent: 3.1, raiseUsd: 3 }, retry: true };
    let spent: string | null = 'daily budget of $10 is spent';
    await page.route('**/api/inbox', safeRoute(async (r) => { const res = await r.fetch(); const j = await res.json() as { blocked: unknown[] }; j.blocked = [card(spent), own, ...j.blocked]; await r.fulfill({ response: res, json: j }); }));
    let posted: unknown = null;
    await page.route('**/api/tasks/CHAT-1/retry', (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 202, json: { task: 'CHAT-1', accepted: 'retry' } }); });
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-itab=needs][aria-selected=true]');
    const row = page.locator('.nrow', { hasText: 'Clean PR from fresh main' });
    await row.waitFor();
    if (await row.locator('[data-budget-block]').count() === 0) await row.locator('.ntog').first().click();
    const line = row.locator('[data-budget-block=spent]');
    await line.waitFor({ state: 'attached' });
    expect(await page.isDisabled('[data-retry-step="CHAT-1"]')).toBe(true);
    expect(await line.textContent()).toContain('Daily budget of $10 is spent still, so Retry is off');
    expect(await line.locator('[data-budget-link]').getAttribute('href')).toBe('#settings/finance/spend');
    // the daily budget: no raise for one task; the task's own budget: Raise beside Retry, for this task only
    expect(await page.locator('[data-raise-budget="CHAT-1"]').count()).toBe(0);
    let raised: unknown = null;
    await page.route('**/api/tasks/CHAT-2/budget', (r) => { raised = r.request().postDataJSON(); return r.fulfill({ json: { task: 'CHAT-2', before: 3, after: 6, extra: 3, retry: true } }); });
    const own2 = page.locator('.nrow', { hasText: 'Own budget spent' });
    await own2.locator('[data-raise-budget="CHAT-2"]').waitFor({ state: 'attached' });
    expect(await page.isDisabled('[data-retry-step="CHAT-2"]')).toBe(true);
    await page.click('[data-raise-budget="CHAT-2"]');
    await expect.poll(() => raised).toEqual({ usd: 3, via: 'inbox' });
    // the budget raised (or the next day): Retry is on and goes on from the step that was cut
    spent = null;
    await page.evaluate(() => (globalThis as unknown as { refresh: (x: boolean) => Promise<void> }).refresh(true));
    await row.locator('[data-budget-block=free]').waitFor({ state: 'attached' });
    expect(await page.isDisabled('[data-retry-step="CHAT-1"]')).toBe(false);
    await page.click('[data-retry-step="CHAT-1"]');
    await page.waitForSelector('.toast.on >> text=CHAT-1: retrying change');
    expect(posted).toEqual({ step: 'change' });
    await page.unroute('**/api/inbox');
    expect(errors).toEqual([]);
  }, 60_000);
});
