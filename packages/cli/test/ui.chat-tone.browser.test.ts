/**
 * The Inbox chat list in quiet colours (owner 2026-12-31, variant A picked): topic chips
 * tinted from the theme's panel, the active filter a stronger fill + weight (no ring), muted level badges, soft edges
 * and dots. In Haze and Dusk every text of the list (chips idle/hover/active, badges, rows, the selected row of the
 * full-width rail, the issue row) is ≥ 4.5:1 on what is behind it, edges and dots ≥ 3:1, and the chips stay close to
 * the page (no white or dark pills). A real serve; the chat list and one conversation are sample answers given by
 * page.route. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the screenshots.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { CHAT_FIXTURE, CHAT_ONE, measure, type Measured } from './chat-tone-fixture.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Browser = import('playwright-core').Browser;
type Page = import('playwright-core').Page;

/** Every measured pair at or above its bound; the ones below are named in the failure. */
const within = (ms: Measured[]) => ms.filter((m) => m.ratio < m.need).map((m) => `${m.name}: ${m.fg} on ${m.bg} = ${m.ratio} < ${m.need}`);
/** A chip's lift from the page: the "(info)" fill pairs of the filter chips. */
const lift = (ms: Measured[], name: string) => ms.find((m) => m.name === name)!.ratio;

describe.skipIf(!PW)('chat list colours stay quiet and within WCAG AA', () => {
  let b: Browser;
  let url = '';
  let stop: () => Promise<void> = async () => undefined;
  let code: () => string = () => '';
  const errors: string[] = [];
  let state: Awaited<ReturnType<import('playwright-core').BrowserContext['storageState']>>;
  beforeAll(async () => {
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const dir = mkdtempSync(join(tmpdir(), 'dop-chatsoft-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const base = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k')];
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ agentText: 'The plan is ready.' }));
    const out: string[] = [];
    await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...base], { out: (s) => out.push(s), err: () => undefined });
    const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
    let last = -Infinity;
    code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
    const ac = new AbortController();
    let done!: Promise<number>;
    await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', ...base, '--model', `scripted:${script}`], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { url = `http://127.0.0.1:${p}`; r(); } }); });
    stop = async () => { ac.abort(); await done; };
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    // one sign-in for every page: a code is good once per 30 s step
    const c = await b.newContext();
    const r = await c.request.post(`${url}/api/session`, { data: { name: 'anna', code: code() } });
    expect(r.status(), await r.text()).toBe(200);
    state = await c.storageState();
    await c.close();
  }, 120_000);
  afterAll(async () => { await b?.close(); await stop(); });

  const open = async (vw: number, theme: string): Promise<{ p: Page; close: () => Promise<void> }> => {
    const phone = vw < 500;
    const ctx = await b.newContext({ viewport: { width: vw, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, storageState: state });
    const put = await ctx.request.put(`${url}/api/me/prefs`, { data: { global: { theme, chatFolded: false } }, headers: { 'X-DOP': '1' } });
    expect(put.status(), await put.text()).toBe(200);
    const p = await ctx.newPage();
    await p.route(/\/api\/chat(\?.*)?$/, async (rt) => {
      if (rt.request().method() !== 'GET') return rt.continue();
      const real = await (await rt.fetch()).json();
      const tag = new URL(rt.request().url()).searchParams.get('tag');
      const archived = new URL(rt.request().url()).searchParams.get('archived');
      const chats = archived ? [] : CHAT_FIXTURE.chats.filter((c) => !tag || c.tags.includes(tag));
      return rt.fulfill({ json: { ...real, ...CHAT_FIXTURE, chats } });
    });
    await p.route(/\/api\/chat\/c-[a-z0-9-]+$/, (rt) => rt.fulfill({ json: CHAT_ONE }));
    p.on('pageerror', (e) => errors.push(e.message));
    return { p, close: () => ctx.close() };
  };

  for (const [theme, tn] of [['haze', 'haze'], ['dark', 'dusk']] as const) {
    it(`${tn}: the list, the filter chips and the selected row within AA; chips close to the page`, async () => {
      const { p, close } = await open(1440, theme);
      await p.goto(`${url}/#inbox`);
      await p.waitForSelector('[data-chatlist] [data-chatgroup=tasks] a[data-chat]', { timeout: 20_000 });
      // every kind of row is on screen: the levels, both badges, unread marks, tags
      for (const s of ['a[data-level=critical]', 'a[data-level=high]', 'a[data-level=medium]', '.lvl.critical', '.lvl.wait', '.udot', '.tline .ttag']) expect(await p.locator(`[data-chatlist] ${s}`).count(), s).toBeGreaterThan(0);
      const rows = await measure(p, 'rows');
      if (SHOTS) await p.screenshot({ path: join(SHOTS, `chat-list-1440-${tn}.png`) });
      await p.click('[data-tagfilter-tag=k8s]');
      await p.waitForSelector('[data-tagfilter-tag=k8s][aria-pressed=true]');
      await p.hover('[data-tagfilter-tag=cloud]');
      await p.waitForTimeout(200);
      const chips = await measure(p, 'chips');
      // the active filter is a fill and a weight, no ring
      expect(await p.$eval('[data-tagfilter-tag=k8s]', (e) => [getComputedStyle(e).boxShadow, Number(getComputedStyle(e).fontWeight)])).toEqual(['none', 650]);
      await p.click('[data-tagfilter-tag=k8s]');
      await p.waitForSelector('[data-tagfilter-tag=k8s][aria-pressed=false]');
      await p.click('[data-chatwide]');
      await p.locator('[data-chatlist] a[data-chat="c-plat14"]').click();
      await p.waitForSelector('[data-chist-list] a[aria-current=true]', { timeout: 10_000 });
      await p.waitForSelector('[data-chatissues] a');
      await p.mouse.move(700, 600);
      await p.waitForTimeout(200);
      const rail = await measure(p, 'rail');
      if (SHOTS) await p.screenshot({ path: join(SHOTS, `chat-full-1440-${tn}.png`) });
      const all = [...rows, ...chips, ...rail];
      if (SHOTS) writeFileSync(join(SHOTS, `chat-contrast-${tn}.json`), JSON.stringify(all, null, 1));
      // what was measured: nothing skipped silently
      for (const n of ['filter chip idle: text', 'filter chip hover: text', 'filter chip active: text', 'filter chip active: edge', 'badge critical: text', 'badge wait: text', 'unread dot', 'row tag: text', 'rail selected: text', 'rail selected: edge', 'rail unread dot', 'issue link: text', 'group header: text'])
        expect(all.some((m) => m.name === n), n).toBe(true);
      expect(within(all)).toEqual([]);
      // quiet: a chip is no white or dark pill on the page (it was 1.5–1.6:1 against the page before)
      expect(lift(chips, 'filter chip idle: fill vs list (info)')).toBeLessThan(1.4);
      expect(lift(rows, 'row tag: fill vs row (info)')).toBeLessThan(1.4);
      expect(errors).toEqual([]);
      await close();
    }, 120_000);
  }

  it('a 390 phone: the chat sheet in quiet colours, within AA', async () => {
    const { p, close } = await open(390, 'haze');
    await p.goto(`${url}/#inbox`);
    await p.waitForSelector('[data-chat-sheet]', { state: 'visible', timeout: 20_000 });
    await p.click('[data-chat-sheet]');
    await p.waitForSelector('[data-chatlist] [data-chatgroup=tasks] a[data-chat]', { state: 'visible', timeout: 10_000 });
    expect(within(await measure(p, 'rows'))).toEqual([]);
    if (SHOTS) await p.screenshot({ path: join(SHOTS, 'chat-sheet-390-haze.png') });
    expect(errors).toEqual([]);
    await close();
  }, 120_000);
});
