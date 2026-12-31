/**
 * Archived conversations in the Inbox's chat list (owner 2026-12-31): a stopped task's
 * conversation leaves the list (here spec.chat.keepDoneDays: 0, so at once), the group counts only what is shown,
 * "N older · Show" lists them; Archive in a conversation's header with Undo in the toast, Unarchive on an archived one;
 * the full-width rail has the same toggle; a 390 phone fits. A real serve with a scripted model, sample data only. Runs
 * only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the previews (before: the same data with
 * nothing left out, as the list was until now).
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
type Ctx = import('playwright-core').BrowserContext;
type Request = import('playwright-core').APIRequestContext;

const DONE = ['PLAT-11', 'PLAT-12', 'PLAT-13'];
const TITLES: Record<string, string> = { 'PLAT-11': 'Rotate the staging certificate', 'PLAT-12': 'Clean up old CI runners', 'PLAT-13': 'Raise the log retention', 'PLAT-14': 'Resize the billing node group' };

async function world(keepDoneDays: number) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chatarch-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const ws = join(agents, 'workspaces.yaml');
  writeFileSync(ws, readFileSync(ws, 'utf8').replace('  policy: default\n', `  policy: default\n  chat: { keepDoneDays: ${keepDoneDays} }\n`));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({
    triage: { summary: 'x', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: ['Which size?'], tags: [] },
    agentText: 'Nothing is left to do on it: the change is in and the checks are green.',
  }));
  const base = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k')];
  const common = [...base, '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...base], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  for (const [k, t] of Object.entries(TITLES)) await run(['task', 'new', k, t, ...common], quiet);
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

const H = { 'X-DOP': '1' };
/** Asks in a context and waits for the answer; opening it marks it read. */
async function talk(rq: Request, url: string, text: string, context: string): Promise<string> {
  const r = await rq.post(`${url}/api/chat`, { data: { text, context }, headers: H });
  expect(r.status(), await r.text()).toBe(202);
  const id = (await r.json()).id as string;
  // waited by hand: this runs in beforeAll, where expect.poll is not allowed
  for (let i = 0; i < 200; i++) {
    const c = await (await rq.get(`${url}/api/chat/${id}`, { headers: H })).json();
    if (!c.running && c.messages.some((m: { role: string }) => m.role === 'agent')) return id;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no answer in ${context}`);
}
/** The sample data: four task conversations and a question; three of the tasks stopped (finished), each read. */
async function seed(b: Browser, w: Awaited<ReturnType<typeof world>>) {
  const c = await b.newContext();
  const r = await c.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } });
  expect(r.status(), await r.text()).toBe(200);
  const ids: Record<string, string> = {};
  for (const k of Object.keys(TITLES)) ids[k] = await talk(c.request, w.url, `What is left on ${k}?`, `task:${k}`);
  ids.q = await talk(c.request, w.url, 'Which pods restart in shop?', 'question');
  for (const k of DONE) {
    const s = await c.request.post(`${w.url}/api/tasks/${k}/stop`, { data: { reason: 'not needed any more' }, headers: H });
    expect(s.status(), await s.text()).toBe(200);
  }
  // read again: whatever the stop said in a conversation is not new for the person
  for (const id of Object.values(ids)) await c.request.get(`${w.url}/api/chat/${id}`, { headers: H });
  const state = await c.storageState();
  await c.close();
  return { ids, state };
}

describe.skipIf(!PW)('archived conversations in the chat list', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  let state: Awaited<ReturnType<Ctx['storageState']>>;
  const errors: string[] = [];
  const page = async (vw: number, st = state, url = w.url): Promise<{ ctx: Ctx; p: Page }> => {
    const phone = vw < 500;
    const ctx = await b.newContext({ viewport: { width: vw, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, storageState: st });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    const put = await ctx.request.put(`${url}/api/me/prefs`, { data: { global: { theme: 'haze', chatFolded: false } }, headers: H });
    expect(put.status(), await put.text()).toBe(200);
    return { ctx, p };
  };
  const group = (p: Page, g: string) => p.locator(`[data-chatlist] [data-chatgroup=${g}]`);
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      // before: the same conversations with nothing left out (as the list was until now)
      const old = await world(3650);
      try {
        const s = await seed(b, old);
        const { ctx, p } = await page(1440, s.state, old.url);
        await p.goto(`${old.url}/#inbox`);
        await p.waitForSelector('[data-chatlist] [data-chatgroup=tasks] a[data-chat]', { timeout: 20_000 });
        expect(await group(p, 'tasks').locator('a[data-chat]').count()).toBe(4);
        await p.waitForTimeout(300);
        await p.screenshot({ path: join(SHOTS, 'before-inbox-1440-haze.png') });
        await ctx.close();
      } finally { await old.stop(); }
    }
    w = await world(0);
    state = (await seed(b, w)).state;
  }, 180_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('finished ones out, the count of what is shown, N older · Show; Archive with Undo; Unarchive; the full-width rail', async () => {
    const { ctx, p } = await page(1440);
    await p.goto(`${w.url}/#inbox`);
    await p.waitForSelector('[data-chatlist] [data-chat-older=tasks]', { timeout: 20_000 });
    const tasks = group(p, 'tasks');
    expect(await tasks.locator('.lbl').textContent()).toBe('Tasks · 1');
    expect(await tasks.locator('a[data-chat]').count()).toBe(1);
    expect(await tasks.locator('a[data-chat]').textContent()).toContain('PLAT-14');
    expect(await tasks.locator('[data-chat-older=tasks]').textContent()).toBe('3 older · Show');
    expect(await group(p, 'questions').locator('[data-chat-older]').count()).toBe(0);
    await p.waitForTimeout(300);
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'after-inbox-1440-haze.png') });
    // Show: the three finished ones, faint, under the toggle; the count stays what is shown
    await p.click('[data-chat-older-show=tasks]');
    await expect.poll(() => tasks.locator('a[data-archived=done]').count(), { timeout: 10_000 }).toBe(3);
    expect(await tasks.locator('.lbl').textContent()).toBe('Tasks · 1');
    expect(await p.getAttribute('[data-chat-older-show=tasks]', 'aria-expanded')).toBe('true');
    expect(await p.textContent('[data-chat-older-show=tasks]')).toBe('Hide');
    expect(await tasks.locator('a[data-archived]').first().textContent()).toContain('finished');
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'after-inbox-1440-haze-older-shown.png') });
    await p.click('[data-chat-older-show=tasks]');
    await expect.poll(() => tasks.locator('a[data-archived]').count()).toBe(0);

    // Archive a question: out of the list, "1 older" under Questions; Undo in the toast brings it back
    const qs = group(p, 'questions');
    await qs.locator('a[data-chat]').first().click();
    await p.waitForSelector('[data-chat-archive]:not([hidden])', { timeout: 10_000 });
    expect(await p.textContent('[data-chat-archive]')).toBe('Archive');
    expect(await p.isVisible('[data-issue-new]')).toBe(true);
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'after-conversation-archive-button-1440-haze.png') });
    await p.click('[data-chat-archive]');
    await p.waitForSelector('#toast.on', { timeout: 5000 });
    expect(await p.textContent('#toast')).toContain('Archived: out of your list');
    await p.waitForSelector('[data-chatlist] [data-chat-older=questions]', { timeout: 10_000 });
    expect(await qs.locator('a[data-chat]').count()).toBe(0);
    expect(await qs.locator('[data-chat-older=questions]').textContent()).toBe('1 older · Show');
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'after-archived-toast-1440-haze.png') });
    await p.click('#toast button');
    await expect.poll(() => p.textContent('#toast'), { timeout: 5000 }).toContain('Back in your list');
    await expect.poll(() => qs.locator('a[data-chat]').count(), { timeout: 10_000 }).toBe(1);
    expect(await qs.locator('[data-chat-older]').count()).toBe(0);

    // an archived one opened from Show: Unarchive keeps it in the list
    await p.click('[data-chat-older-show=tasks]');
    await expect.poll(() => tasks.locator('a[data-archived]').count(), { timeout: 10_000 }).toBe(3);
    await tasks.locator('a[data-archived]').first().click();
    await p.waitForSelector('[data-chat-archive][data-archived=done]', { timeout: 10_000 });
    expect(await p.textContent('[data-chat-archive]')).toBe('Unarchive');
    await p.click('[data-chat-archive]');
    await expect.poll(() => p.textContent('#toast'), { timeout: 5000 }).toContain('Back in your list');
    await expect.poll(() => p.textContent('[data-chat-archive]'), { timeout: 5000 }).toBe('Archive');
    // back to the list (Chats ›): the one brought back is in it
    await p.click('[data-chatback]');
    await p.waitForSelector('[data-chatlist] [data-chat-older=tasks]', { timeout: 20_000 });
    // the list shows what it had until its new read comes in
    await expect.poll(() => group(p, 'tasks').locator('.lbl').textContent(), { timeout: 10_000 }).toBe('Tasks · 2');
    await expect.poll(() => group(p, 'tasks').locator('[data-chat-older=tasks]').textContent(), { timeout: 10_000 }).toBe('2 older · Hide'); // still open, as it was left

    // the full-width rail: the same count and toggle
    await p.click('[data-chatwide]');
    await p.waitForSelector('[data-chist-list] [data-chat-older=tasks]', { timeout: 10_000 });
    expect(await p.locator('[data-chist-list] a[data-chist-item]').count()).toBe(3);
    expect(await p.textContent('[data-chist-list] [data-chat-older=tasks]')).toBe('2 older · Show');
    await p.click('[data-chist-list] [data-chat-older-show=tasks]');
    await expect.poll(() => p.locator('[data-chist-list] a[data-archived]').count(), { timeout: 10_000 }).toBe(2);
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'after-full-width-rail-1440-haze.png') });
    await p.keyboard.press('Escape');
    expect(errors).toEqual([]);
    await ctx.close();
  }, 180_000);

  it('a 390 phone: the toggle and the rows fit, nothing wider than the screen', async () => {
    const { ctx, p } = await page(390);
    await p.goto(`${w.url}/#inbox`);
    await p.waitForSelector('[data-chat-sheet]', { state: 'visible', timeout: 20_000 });
    await p.click('[data-chat-sheet]');
    await p.waitForSelector('[data-chatlist] [data-chat-older=tasks]', { state: 'visible', timeout: 10_000 });
    await p.click('[data-chat-older-show=tasks]');
    await expect.poll(() => group(p, 'tasks').locator('a[data-archived]').count(), { timeout: 10_000 }).toBeGreaterThan(0);
    const fit = await p.evaluate(() => {
      const t = document.querySelector('[data-chat-older-show=tasks]')!.getBoundingClientRect();
      const rows = [...document.querySelectorAll('[data-chatlist] a[data-chat]')].map((a) => a.getBoundingClientRect().right);
      return { tr: t.right, th: t.height, rows: Math.max(...rows), sw: document.documentElement.scrollWidth };
    });
    expect(fit.tr).toBeLessThanOrEqual(390);
    expect(fit.th, 'a tap target').toBeGreaterThanOrEqual(24);
    expect(fit.rows).toBeLessThanOrEqual(390);
    expect(fit.sw).toBeLessThanOrEqual(390);
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'after-inbox-390-haze-sheet.png') });
    expect(errors).toEqual([]);
    await ctx.close();
  }, 120_000);
});
