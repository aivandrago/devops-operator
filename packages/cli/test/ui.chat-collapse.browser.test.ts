/**
 * The chat beside the page folds to a slim rail (owner 2026-12-29): the Hide chat button in its header (keyboard too),
 * the Inbox takes the width, the rail opens it again; `c` does the same, never while typing. The choice is kept per
 * person on the server and after a reload, the same on the Inbox and a job's page. Folded, a job whose questions wait
 * puts a dot on the rail (and the Inbox item still says so); on a phone the sheet's "Chat" button carries the dot.
 * Haze and dusk at 1440, a phone at 390. A real serve with a scripted model, sample data only. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the previews.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chatfold-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: ['Which node group should grow, and to what size?'], tags: [] } }));
  const base = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k')];
  const common = [...base, '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const errs: string[] = [];
  const out: string[] = [];
  // a person (a sign-in with a code): only a person's preferences are kept on the server
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...base], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  await run(['task', 'new', 'PLAT-7', 'Resize the billing node group', ...common], quiet);
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', ...common], { out: () => undefined, err: (x) => errs.push(x) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { url: `http://127.0.0.1:${port}`, code, errs, stop: async () => { ac.abort(); await done; } };
}

async function signIn(ctx: import('playwright-core').BrowserContext, url: string, code: string, errs: string[] = []) {
  const r = await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code } });
  expect(r.status(), `${await r.text()} | ${errs.join(' | ').slice(-1500)}`).toBe(200);
}

const box = (page: Page, sel: string) => page.evaluate((s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left) }; }, sel);
const shown = (page: Page, sel: string) => page.evaluate((s) => { const e = document.querySelector(s) as HTMLElement | null; return !!e && !!e.offsetWidth && getComputedStyle(e).visibility !== 'hidden'; }, sel);
/** The look is the person's, on the server: written there at once (a localStorage write alone would lose to the server's on a reload). */
const setTheme = (page: Page, t: string) => page.evaluate((x) => { localStorage.setItem('dop-theme', x); return (0, eval)('dopPrefs.flush()') as Promise<void>; }, t); // the page's own store (a top-level const of its script)
const folded = (page: Page) => page.evaluate(() => document.documentElement.hasAttribute('data-chatfold'));

describe.skipIf(!PW)('the chat beside the page folds to a rail', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: join(SHOTS, name) }); } };

  it('Hide chat, the rail, kept after a reload and on the server, the same on a job page, a dot while dop asks, c from the keyboard; dusk; a phone', async () => {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); localStorage.removeItem('dop-chat-fold'); });
    await signIn(ctx, w.url, w.code(), w.errs);
    const prefs = async () => (await (await ctx.request.get(`${w.url}/api/me/prefs`)).json()) as { global?: Record<string, unknown> };

    // the Inbox with the job that waits: the chat open beside it, its Hide chat button in the header
    await page.goto(`${w.url}/#inbox/tasks/PLAT-7`);
    await page.reload();
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]', { timeout: 20_000 });
    const fold = '.desk [data-chatpanel=side] [data-chatfold]';
    const rail = '.desk [data-chatpanel=side] [data-chatrail]';
    await page.waitForSelector(fold, { state: 'visible' });
    expect(await page.getAttribute(fold, 'aria-label')).toBe('Hide chat');
    expect(await page.getAttribute(fold, 'aria-expanded')).toBe('true');
    expect(await shown(page, rail)).toBe(false);
    const open = await box(page, '.desk [data-chatpanel=side]');
    const itemsOpen = await box(page, '.desk > .items');
    expect(open!.w, 'the chat column').toBeGreaterThanOrEqual(300);
    await shot(page, 'chat-open-1440-haze.png');

    // keyboard: the button is reachable and Enter folds; the focus goes to the rail
    await page.focus(fold);
    await page.keyboard.press('Enter');
    await page.waitForSelector(rail, { state: 'visible' });
    expect(await folded(page)).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-chatrail'))).toBe(true);
    expect(await page.getAttribute(rail, 'aria-label')).toBe('Show chat');
    expect(await page.getAttribute(rail, 'aria-expanded')).toBe('false');
    expect(await shown(page, '.desk [data-chatpanel=side] #chatbox'), 'folded: the conversation is out of the way').toBe(false);
    const rl = await box(page, '.desk [data-chatpanel=side]');
    const itemsFolded = await box(page, '.desk > .items');
    expect(rl!.w, 'a slim rail').toBeLessThanOrEqual(50);
    expect(itemsFolded!.w - itemsOpen!.w, 'the Inbox takes the width').toBeGreaterThanOrEqual(250);
    // the job waits for an answer: a dot on the rail, and the Inbox item still says so
    await page.waitForSelector(`${rail} [data-rail-dot=wait]:not([hidden])`, { timeout: 10_000 });
    expect(await shown(page, '[data-job-detail="PLAT-7"] [data-job-asked]')).toBe(true);
    expect(await page.getAttribute(rail, 'aria-description')).toContain('dop asked');
    await shot(page, 'chat-folded-1440-haze.png');
    await expect.poll(async () => (await prefs()).global?.chatFolded, { timeout: 10_000 }).toBe(true);

    // a reload keeps it; the job's own page is folded too, with the dot
    await page.reload();
    await page.waitForSelector(rail, { state: 'visible', timeout: 20_000 });
    await page.goto(`${w.url}/#task/PLAT-7`);
    const trail = '.taskdesk [data-chatpanel=side] [data-chatrail]';
    await page.waitForSelector(trail, { state: 'visible', timeout: 20_000 });
    expect((await box(page, '.taskdesk [data-chatpanel=side]'))!.w).toBeLessThanOrEqual(50);
    await page.waitForSelector(`${trail} [data-rail-dot=wait]:not([hidden])`, { timeout: 10_000 });
    await shot(page, 'chat-folded-task-1440-haze.png');
    // another browser of the same person: folded too (the server's choice)
    const two = await b.newContext({ viewport: { width: 1440, height: 900 } });
    await signIn(two, w.url, w.code(), w.errs);
    const p2 = await two.newPage();
    p2.on('pageerror', (e) => errors.push(e.message));
    await p2.goto(`${w.url}/#inbox`);
    await p2.waitForSelector(rail, { state: 'visible', timeout: 20_000 });
    await two.close();

    // c opens and folds it (the page has the focus), never while typing
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('c');
    await page.waitForSelector('.taskdesk [data-chatpanel=side] #chatbox', { state: 'visible' });
    expect(await folded(page)).toBe(false);
    await page.focus('.taskdesk [data-chatpanel=side] #chatbox');
    await page.keyboard.type('c');
    expect(await folded(page), 'typing a c in the chat does not fold it').toBe(false);
    expect(await page.inputValue('.taskdesk [data-chatpanel=side] #chatbox')).toBe('c');
    await page.fill('.taskdesk [data-chatpanel=side] #chatbox', '');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('c');
    await page.waitForSelector(trail, { state: 'visible' });
    // a click on the rail opens it again, its question box gets the focus; kept on the server
    await page.click(trail);
    await page.waitForSelector('.taskdesk [data-chatpanel=side] #chatbox', { state: 'visible' });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('chatbox');
    expect((await box(page, '.taskdesk [data-chatpanel=side]'))!.w).toBeGreaterThanOrEqual(300);
    await expect.poll(async () => (await prefs()).global?.chatFolded, { timeout: 10_000 }).toBe(false);

    // dusk, folded on the Inbox
    await setTheme(page, 'dark');
    await page.goto(`${w.url}/#inbox/tasks/PLAT-7`);
    await page.reload();
    await page.waitForSelector(fold, { state: 'visible', timeout: 20_000 });
    await shot(page, 'chat-open-1440-dusk.png');
    await page.click(fold);
    await page.waitForSelector(`${rail} [data-rail-dot=wait]:not([hidden])`, { timeout: 10_000 });
    await shot(page, 'chat-folded-1440-dusk.png');
    // "Job chat" is an explicit ask: it opens the folded chat
    const jc = await page.$('[data-job-chat]');
    if (jc && await jc.isVisible()) {
      await jc.click();
      await page.waitForSelector('.desk [data-chatpanel=side] #chatbox', { state: 'visible' });
      expect(await folded(page)).toBe(false);
      await page.click(fold);
      await page.waitForSelector(rail, { state: 'visible' });
    }
    // folded and reloaded at once: kept (written to the server without the usual pause)
    await page.reload();
    await page.waitForSelector(rail, { state: 'visible', timeout: 20_000 });

    // a phone: the sheet behind "Chat" as before (no rail, no fold button); its button carries the dot
    await setTheme(page, 'haze');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]', { timeout: 20_000 });
    expect(await folded(page)).toBe(true);
    expect(await shown(page, rail)).toBe(false);
    await page.waitForSelector('[data-chat-sheet] [data-rail-dot=wait]:not([hidden])', { timeout: 10_000 });
    await shot(page, 'chat-folded-390-haze.png');
    await page.click('[data-chat-sheet]');
    await page.waitForSelector('.desk [data-chatpanel=side].open #chatbox', { state: 'visible' });
    expect(await shown(page, fold), 'a phone: nothing to fold').toBe(false);
    await shot(page, 'chat-open-390-haze.png');
    expect(errors).toEqual([]);
    await ctx.close();
  }, 180_000);
});
