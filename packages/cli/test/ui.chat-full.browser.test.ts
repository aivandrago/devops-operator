/**
 * The chat full width (owner 2026-12-30): the third open state
 * beside folded and docked. The Full width button, `f` in the chat, Shift+C from any page, Esc back to the column; kept
 * in this browser; #chat opens it; the history rail with its search; the context chip with its link back; a draft
 * survives every switch; the reading column of 860 px with code wider. Haze and dusk, 1440 and a 390 phone (the phone's
 * chat is its full-screen sheet: no Full width there, no second header). A real serve with a scripted model, sample
 * data only. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the previews.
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
type Ctx = import('playwright-core').BrowserContext;

const LONG = `kubectl -n billing get pods -o custom-columns=NAME:.metadata.name,NODE:.spec.nodeName,RESTARTS:.status.containerStatuses[0].restartCount,REASON:.status.containerStatuses[0].lastState.terminated.reason`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chatfull-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({
    triage: { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: ['Which node group should grow, and to what size?'], tags: [] },
    agentText: `**web-1** runs out of memory.\n\n- limit \`256Mi\`\n\n\`\`\`\n${LONG}\n\`\`\`\n\n| pod | node | restarts | reason |\n|---|---|---|---|\n| web-1 | pool-a-1 | 7 | OOMKilled |`,
  }));
  const base = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k')];
  const common = [...base, '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...base], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  await run(['task', 'new', 'PLAT-7', 'Resize the billing node group', ...common], quiet);
  for (let i = 1; i <= 4; i++) await run(['task', 'new', `PLAT-${10 + i}`, `Rotate the staging certificate number ${i}`, ...common], quiet);
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

type Box = { x: number; y: number; w: number; h: number; r: number; b: number };
/** Where the chat sits and what shows: its box, the header's, the page's column, the state on <html>, the button's words. */
const probe = (page: Page) => page.evaluate(() => {
  const r = (e: Element | null): Box | null => { if (!e) return null; const b = e.getBoundingClientRect(); return b.width ? { x: b.left, y: b.top, w: b.width, h: b.height, r: b.right, b: b.bottom } : null; };
  const vis = (e: Element | null) => !!e && !!(e as HTMLElement).offsetWidth && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none';
  const chat = document.querySelector('.desk > .sidechat, .taskdesk > .sidechat');
  const btn = document.querySelector('[data-chatwide]');
  const content = document.querySelector('.desk > .items, .taskdesk > .tmain');
  return {
    vw: innerWidth, vh: innerHeight, full: document.documentElement.hasAttribute('data-chatfull'), fold: document.documentElement.hasAttribute('data-chatfold'),
    stored: localStorage.getItem('dop-chat-full'), toph: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--toph')) || 0,
    chat: r(chat), chatVis: vis(chat), header: r(document.querySelector('.top')), contentVis: vis(content),
    btn: vis(btn) ? { label: btn!.getAttribute('aria-label'), pressed: btn!.getAttribute('aria-pressed') } : null,
    hist: vis(document.querySelector('[data-chat-history]')), chip: vis(document.querySelector('[data-chat-ctxchip]')) ? document.querySelector('[data-chat-ctxchip]')!.textContent : null,
  };
});

describe.skipIf(!PW)('the chat full width', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  let state: Awaited<ReturnType<Ctx['storageState']>>;
  const errors: string[] = [];
  const page = async (vw: number, theme: string): Promise<{ ctx: Ctx; p: Page }> => {
    const phone = vw < 500;
    const ctx = await b.newContext({ viewport: { width: vw, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, storageState: state });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    const put = await ctx.request.put(`${w.url}/api/me/prefs`, { data: { global: { theme, chatFolded: false } }, headers: { 'X-DOP': '1' } });
    expect(put.status(), await put.text()).toBe(200);
    return { ctx, p };
  };
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
    const c = await b.newContext();
    const r = await c.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } });
    expect(r.status(), await r.text()).toBe(200);
    state = await c.storageState();
    await c.close();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('the button, f, Shift+C and Esc; kept on reload; #chat; history with search; the context chip; the draft stays; c folds', async () => {
    const { ctx, p } = await page(1440, 'haze');
    await p.goto(`${w.url}/#inbox`);
    await p.waitForSelector('[data-chatwide]', { state: 'visible', timeout: 20_000 });
    let g = await probe(p);
    expect(g.full).toBe(false);
    expect(g.btn).toEqual({ label: 'Full width', pressed: 'false' });
    expect(await p.getAttribute('[data-chatwide]', 'aria-keyshortcuts')).toBe('f Shift+C');
    expect(g.hist, 'docked: no history rail').toBe(false);
    // the button: the whole content area under the header, the page under it hidden
    await p.click('[data-chatwide]');
    g = await probe(p);
    expect(g.full).toBe(true);
    expect(g.stored).toBe('1');
    expect(g.btn).toEqual({ label: 'Back to the column', pressed: 'true' });
    expect(g.chat!.x).toBe(0);
    expect(Math.round(g.chat!.r)).toBe(1440);
    expect(Math.abs(g.chat!.y - g.header!.b)).toBeLessThanOrEqual(1);
    expect(Math.round(g.chat!.b)).toBe(900);
    expect(g.contentVis, 'the page under it is hidden').toBe(false);
    expect(g.hist, 'the history rail').toBe(true);
    // a free question in full width: the reading column, code wider than it, the history lists it
    await p.fill('[data-chatpanel] #chatbox', 'why does web-1 restart?');
    await p.press('[data-chatpanel] #chatbox', 'Enter');
    await p.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 15_000 });
    const col = await p.evaluate(() => {
      const m = document.querySelector('[data-msg=agent]')!.getBoundingClientRect();
      const pre = document.querySelector('[data-msg=agent] pre')!;
      const log = document.querySelector('[data-chatlog]')!.getBoundingClientRect();
      const ask = document.querySelector('.sidechat .ask')!.getBoundingClientRect();
      return { mw: m.width, mx: m.left + m.width / 2, lx: log.left + log.width / 2, pw: pre.getBoundingClientRect().width, scroll: pre.scrollWidth > pre.clientWidth, askB: ask.bottom, askW: ask.width };
    });
    expect(col.mw, 'the reading column').toBeLessThanOrEqual(860.5);
    expect(Math.abs(col.mx - col.lx), 'centred').toBeLessThanOrEqual(2);
    expect(col.pw, 'code wider than the column').toBeGreaterThan(col.mw);
    expect(col.scroll, 'a long line scrolls inside').toBe(true);
    expect(col.askW).toBeLessThanOrEqual(860.5);
    expect(col.askB, 'the input at the bottom').toBeGreaterThan(900 - 40);
    await p.waitForSelector('[data-chist-item]', { timeout: 10_000 });
    expect(await p.textContent('[data-chist-item][aria-current=true]')).toContain('why does web-1 restart?');
    expect(await p.textContent('[data-chat-ctxchip]')).toBe('Questionfree');
    // the search over the history
    await p.fill('[data-chist-search]', 'zzz nothing');
    await p.waitForSelector('[data-chist-none]');
    expect(await p.locator('[data-chist-item]').count()).toBe(0);
    await p.fill('[data-chist-search]', 'web-1 restart');
    await p.waitForSelector('[data-chist-item]');
    expect(await p.locator('[data-chist-item]').count()).toBe(1);
    // Esc in the search clears it first, then leaves full width
    await p.press('[data-chist-search]', 'Escape');
    expect(await p.inputValue('[data-chist-search]')).toBe('');
    expect((await probe(p)).full).toBe(true);
    // the rail folds to icons and comes back, kept
    await p.click('[data-chist-fold]');
    expect(await p.evaluate(() => document.documentElement.hasAttribute('data-chisthide'))).toBe(true);
    expect(await p.isVisible('[data-chist-new]')).toBe(true);
    expect(await p.isVisible('[data-chist-search]')).toBe(false);
    await p.click('[data-chist-fold]');
    expect(await p.isVisible('[data-chist-search]')).toBe(true);
    // a draft stays through every switch; Enter sends, Shift+Enter is a new line
    await p.click('[data-chatpanel] #chatbox');
    await p.keyboard.type('first line');
    await p.keyboard.press('Shift+Enter');
    await p.keyboard.type('second');
    expect(await p.inputValue('#chatbox')).toBe('first line\nsecond');
    // full width and the draft are kept on reload
    await p.reload();
    await p.waitForSelector('[data-chatwide][aria-pressed=true]', { timeout: 20_000 });
    expect((await probe(p)).full).toBe(true);
    expect(await p.inputValue('#chatbox')).toBe('first line\nsecond');
    await p.fill('#chatbox', 'half a question');
    // Esc (the focus in the chat's input) back to the docked column; the draft and the focus stay
    await p.press('#chatbox', 'Escape');
    g = await probe(p);
    expect(g.full).toBe(false);
    expect(g.stored).toBe('0');
    expect(g.contentVis).toBe(true);
    expect(g.chat!.w).toBeLessThan(500);
    expect(await p.inputValue('#chatbox')).toBe('half a question');
    expect(await p.evaluate(() => document.activeElement?.id)).toBe('chatbox');
    // f with the focus in the chat (not typing): full; again: back
    await p.focus('[data-chatwide]');
    await p.keyboard.press('f');
    expect((await probe(p)).full).toBe(true);
    await p.keyboard.press('f');
    expect((await probe(p)).full).toBe(false);
    // f while typing is a letter
    await p.focus('#chatbox');
    await p.keyboard.press('End');
    await p.keyboard.press('f');
    expect((await probe(p)).full).toBe(false);
    expect(await p.inputValue('#chatbox')).toBe('half a questionf');
    // Shift+C from the page: full; again: the column; c folds; Shift+C from folded: full width (not folded)
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await p.keyboard.press('Shift+C');
    expect((await probe(p)).full).toBe(true);
    // full width puts the focus in the input, where Shift+C is a capital letter: off the field it toggles back
    expect(await p.evaluate(() => document.activeElement?.id)).toBe('chatbox');
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await p.keyboard.press('Shift+C');
    expect((await probe(p)).full).toBe(false);
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await p.keyboard.press('Shift+C');
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await p.keyboard.press('c');
    g = await probe(p);
    expect([g.full, g.fold], 'c from full width: folded').toEqual([false, true]);
    await p.keyboard.press('Shift+C');
    g = await probe(p);
    expect([g.full, g.fold], 'Shift+C from folded: full width').toEqual([true, false]);
    expect(await p.inputValue('#chatbox')).toBe('half a questionf');
    // Shift+C from a page without the chat: the Inbox's chat, full width
    await p.keyboard.press('Escape');
    await p.goto(`${w.url}/#knowledge`);
    await p.waitForTimeout(800);
    await p.keyboard.press('Shift+C');
    await p.waitForURL(/#inbox$/);
    await p.waitForSelector('[data-chatwide][aria-pressed=true]', { timeout: 20_000 });
    // a task's page full width: the chip names the task and leads back to it (the column again)
    await p.goto(`${w.url}/#task/PLAT-7`);
    await p.waitForSelector('[data-chat-ctxchip]:not([hidden])', { timeout: 20_000 });
    await expect.poll(async () => (await probe(p)).chip, { timeout: 5000 }).toBe('TaskPLAT-7');
    expect(await p.getAttribute('[data-chat-ctxchip]', 'href')).toBe('#task/PLAT-7');
    g = await probe(p);
    expect([g.full, g.contentVis, g.hist]).toEqual([true, false, true]);
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'task-1440-haze-full.png') });
    await p.click('[data-chat-ctxchip]');
    g = await probe(p);
    expect([g.full, g.contentVis]).toEqual([false, true]);
    expect(p.url()).toMatch(/#task\/PLAT-7$/);
    // #chat (a bookmark, the start page): the Inbox with the chat full width
    await p.goto(`${w.url}/#chat`);
    await p.waitForURL(/#inbox$/);
    await p.waitForSelector('[data-chatwide][aria-pressed=true]', { timeout: 20_000 });
    expect((await probe(p)).full).toBe(true);
    expect(errors).toEqual([]);
    await ctx.close();
  }, 180_000);

  for (const theme of ['haze', 'dark'] as const) for (const vw of [1440, 390]) {
    const look = theme === 'dark' ? 'dusk' : 'haze';
    it(`${look} at ${vw}: docked and full width${vw < 500 ? ' (the phone: its sheet, one header)' : ''}`, async () => {
      const { ctx, p } = await page(vw, theme);
      await p.goto(`${w.url}/#inbox`);
      await expect.poll(() => p.evaluate(() => document.documentElement.dataset.theme), { timeout: 20_000 }).toBe(theme);
      if (vw >= 500) {
        await p.waitForSelector('[data-chatwide]', { state: 'visible', timeout: 20_000 });
        await p.waitForTimeout(300);
        if (SHOTS) await p.screenshot({ path: join(SHOTS, `inbox-${vw}-${look}-docked.png`) });
        await p.click('[data-chatwide]');
        await p.waitForSelector('[data-chist-item], [data-chist-none]', { timeout: 10_000 });
        if (await p.locator('[data-chist-item]').count()) await p.click('[data-chist-item]');
        else { await p.fill('[data-chatpanel] #chatbox', `a question on ${look}`); await p.press('[data-chatpanel] #chatbox', 'Enter'); }
        await p.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 15_000 });
        await p.waitForSelector('[data-chist-item]', { timeout: 10_000 });
        await p.waitForTimeout(300);
        const g = await probe(p);
        expect([g.full, g.contentVis, g.hist]).toEqual([true, false, true]);
        expect(g.chat!.w).toBe(vw);
        // the chip, the button and the history readable on this theme: a colour of their own, not the page's
        const ink = await p.evaluate(() => {
          const c = (s: string) => getComputedStyle(document.querySelector(s)!).color;
          return { chip: c('[data-chat-ctxchip]'), item: c('[data-chist-item]'), bg: getComputedStyle(document.querySelector('.sidechat')!).backgroundColor };
        });
        expect(ink.chip).not.toBe(ink.bg);
        expect(ink.item).not.toBe(ink.bg);
        if (SHOTS) await p.screenshot({ path: join(SHOTS, `inbox-${vw}-${look}-full.png`) });
        await p.keyboard.press('Escape');
        expect((await probe(p)).full).toBe(false);
      } else {
        // the phone: no Full width; the chat is its full-screen sheet over the header (one header, the chat's own)
        await p.waitForSelector('[data-chat-sheet]', { state: 'visible', timeout: 20_000 });
        await p.evaluate(() => localStorage.setItem('dop-chat-full', '1'));
        await p.reload();
        await p.waitForSelector('[data-chat-sheet]', { state: 'visible', timeout: 20_000 });
        let g = await probe(p);
        expect(g.btn, 'no Full width on a phone').toBeNull();
        expect(g.contentVis, 'the Inbox shows: full width is for wide screens').toBe(true);
        expect(g.hist).toBe(false);
        if (SHOTS) await p.screenshot({ path: join(SHOTS, `inbox-${vw}-${look}-page.png`) });
        await p.click('[data-chat-sheet]');
        await p.waitForTimeout(400);
        g = await probe(p);
        expect(g.chatVis).toBe(true);
        expect(Math.round(g.chat!.y), 'the sheet from the top').toBe(0);
        expect(Math.round(g.chat!.w)).toBe(vw);
        const top = await p.evaluate(() => { const e = document.elementFromPoint(195, 20); return !!e && !!e.closest('.sidechat'); });
        expect(top, 'one header: the chat covers the app header').toBe(true);
        expect(await p.locator('.sidechat .chd').count()).toBe(1);
        if (SHOTS) await p.screenshot({ path: join(SHOTS, `inbox-${vw}-${look}-sheet.png`) });
        // #chat on a phone opens the sheet
        await p.goto(`${w.url}/#knowledge`);
        await p.waitForTimeout(500);
        await p.goto(`${w.url}/#chat`);
        await p.waitForURL(/#inbox$/);
        await expect.poll(async () => (await probe(p)).chatVis, { timeout: 10_000 }).toBe(true);
      }
      expect(errors).toEqual([]);
      await ctx.close();
    }, 120_000);
  }
});
