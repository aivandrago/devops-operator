/**
 * The folded chat's control (owner 2026-12-30): on the Inbox
 * and a job's page, with the chat folded, the one control that opens it again sits inside the viewport, clear of the
 * page header and of the main content's scrollbar, does not cover the page, and its icon is centred in it (bounding
 * boxes). Haze and dusk, 1440 and a 390 phone. A real serve with a scripted model, sample data only. Runs only with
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-chatctl-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: ['Which node group should grow, and to what size?'], tags: [] } }));
  const base = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k')];
  const common = [...base, '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const errs: string[] = [];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...base], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  await run(['task', 'new', 'PLAT-7', 'Resize the billing node group', ...common], quiet);
  for (let i = 1; i <= 14; i++) await run(['task', 'new', `PLAT-${10 + i}`, `Rotate the staging certificate number ${i}`, ...common], quiet);
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', ...common], { out: () => undefined, err: (x) => errs.push(x) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { url: `http://127.0.0.1:${port}`, code, errs, stop: async () => { ac.abort(); await done; } };
}

type Box = { x: number; y: number; w: number; h: number; r: number; b: number };
type Geo = { vw: number; vh: number; cw: number; toph: number; header: Box | null; content: Box | null; ctl: { kind: string; label: string | null; box: Box; icon: Box | null; glyph: Box | null; pos: string }[] };
/** The geometry of the folded chat's controls on screen: their boxes, their icons, the header, the page's content column. */
const probe = (page: Page) => page.evaluate((): Geo => {
  const vis = (e: Element | null): e is HTMLElement => !!e && !!(e as HTMLElement).offsetWidth && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none';
  const r = (e: Element): Box => { const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, r: b.right, b: b.bottom }; };
  const top = document.querySelector('header');
  const content = document.querySelector('.desk > .items, .taskdesk > .tmain');
  return {
    vw: window.innerWidth, vh: window.innerHeight, cw: document.scrollingElement!.clientWidth,
    toph: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--toph')) || 0,
    header: top && vis(top) ? r(top) : null,
    content: content && vis(content) ? r(content) : null,
    ctl: [...document.querySelectorAll('[data-chatrail],[data-chattoggle],[data-chat-sheet]')].filter(vis).map((e) => {
      const svg = e.querySelector('svg');
      return { kind: e.hasAttribute('data-chatrail') ? 'rail' : e.hasAttribute('data-chattoggle') ? 'toggle' : 'sheet', label: e.getAttribute('aria-label'), box: r(e), icon: svg ? r(svg) : null, glyph: svg?.firstElementChild ? r(svg.firstElementChild) : null, pos: getComputedStyle(e).position };
    }),
  };
});
const mid = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const overlaps = (a: Box, b: Box) => a.x < b.r && b.x < a.r && a.y < b.b && b.y < a.b;

/** What every folded control must be: on screen, under the header, clear of the page's scrollbar, its icon centred. */
function common(g: Geo, c: Geo['ctl'][number], what: string) {
  expect(c.box.x, `${what}: inside the viewport (left)`).toBeGreaterThanOrEqual(0);
  expect(c.box.r, `${what}: clear of the page's scrollbar`).toBeLessThanOrEqual(g.cw);
  expect(c.box.b, `${what}: inside the viewport (bottom)`).toBeLessThanOrEqual(g.vh);
  expect(c.box.y, `${what}: under the header`).toBeGreaterThanOrEqual(Math.max(g.toph, g.header ? g.header.b : 0) - 0.5);
  if (g.header) expect(overlaps(c.box, g.header), `${what}: not over the header`).toBe(false);
  expect(c.icon, `${what}: an icon`).not.toBeNull();
  expect(Math.abs(mid(c.icon!).y - mid(c.box).y), `${what}: the icon centred vertically`).toBeLessThanOrEqual(1);
  expect(Math.abs(mid(c.glyph!).y - mid(c.box).y), `${what}: the glyph centred vertically`).toBeLessThanOrEqual(1);
  expect(c.icon!.w, `${what}: the nav's glyph size`).toBe(c.kind === 'sheet' ? 15 : 16);
}

describe.skipIf(!PW)('the folded chat control', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  let state: Awaited<ReturnType<import('playwright-core').BrowserContext['storageState']>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
    // one sign-in (a code a step), its session reused by every viewport below
    const c = await b.newContext();
    const r = await c.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } });
    expect(r.status(), await r.text()).toBe(200);
    state = await c.storageState();
    await c.close();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  for (const theme of ['haze', 'dark'] as const) for (const vw of [1440, 390]) {
    const look = theme === 'dark' ? 'dusk' : 'haze';
    it(`${look} at ${vw}: one control, on screen, clear of the header, the content and the scrollbar, its icon centred`, async () => {
      const phone = vw < 500;
      const ctx = await b.newContext({ viewport: { width: vw, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, storageState: state });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      // the look and the fold are the person's, on the server (the page lays them over this browser's at load)
      const put = await ctx.request.put(`${w.url}/api/me/prefs`, { data: { global: { theme, chatFolded: true } }, headers: { 'X-DOP': '1' } });
      expect(put.status(), await put.text()).toBe(200);
      const tops: number[] = [];
      for (const hash of ['#inbox', '#task/PLAT-7']) {
        await page.goto(`${w.url}/${hash}`);
        const want = phone ? (hash === '#inbox' ? '[data-chat-sheet]' : '[data-chattoggle]') : '[data-chatrail]';
        await page.waitForSelector(want, { state: 'visible', timeout: 20_000 });
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 5000 }).toBe(theme);
        await page.waitForTimeout(400);
        const g = await probe(page);
        const what = `${look} ${vw} ${hash}`;
        expect(g.ctl.map((c) => c.kind), `${what}: one control`).toHaveLength(1);
        const c = g.ctl[0]!;
        common(g, c, what);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `${hash.replace(/[#/]/g, '')}-${vw}-${look}.png`) });
        if (!phone) {
          // the rail: a 32 px square docked to the page's right edge, beside (never over) the content, its glyph centred both ways
          expect(c.kind).toBe('rail');
          expect(c.label).toBe('Show chat');
          expect([Math.round(c.box.w), Math.round(c.box.h)], `${what}: a square button`).toEqual([32, 32]);
          expect(Math.abs(mid(c.icon!).x - mid(c.box).x), `${what}: the icon centred across`).toBeLessThanOrEqual(1);
          expect(Math.abs(mid(c.glyph!).x - mid(c.box).x), `${what}: the glyph centred across`).toBeLessThanOrEqual(1);
          expect(g.content, `${what}: the page's column`).not.toBeNull();
          expect(c.box.x, `${what}: right of the page's column (and its scrollbar)`).toBeGreaterThanOrEqual(g.content!.r);
          expect(g.cw - c.box.r, `${what}: on the page's right edge`).toBeLessThanOrEqual(40);
          expect(c.box.y, `${what}: on the page's first row`).toBeCloseTo(g.toph + 22, 0);
          tops.push(c.box.y);
          // the same spot when the page scrolls
          await page.mouse.wheel(0, 600);
          await page.waitForTimeout(300);
          const s = (await probe(page)).ctl[0]!;
          expect(Math.round(s.box.y), `${what}: the same spot after a scroll`).toBe(Math.round(c.box.y));
          await page.evaluate(() => window.scrollTo(0, 0));
          // hover: the tip to its left says what it does; keyboard focus: a ring
          await page.hover('[data-chatrail]');
          await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('[data-chatrail] [data-rail-tip]')!).opacity), { timeout: 3000 }).toBe('1');
          const tip = await page.evaluate(() => { const t = document.querySelector('[data-chatrail] [data-rail-tip]')!; const b = t.getBoundingClientRect(); return { text: t.textContent, x: b.left, r: b.right }; });
          expect(tip.text).toContain('Show chat');
          expect(tip.x, `${what}: the tip on screen`).toBeGreaterThanOrEqual(0);
          expect(tip.r, `${what}: the tip left of the button`).toBeLessThanOrEqual(c.box.x);
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `${hash.replace(/[#/]/g, '')}-${vw}-${look}-hover.png`), clip: { x: vw - 420, y: 0, width: 420, height: 260 } });
          await page.mouse.move(10, 400);
          await page.keyboard.press('Shift');
          await page.focus('[data-chatrail]');
          const ring = await page.evaluate(() => { const e = document.querySelector('[data-chatrail]')!; return { fv: e.matches(':focus-visible'), o: getComputedStyle(e).outlineStyle }; });
          if (ring.fv) expect(ring.o, `${what}: a focus ring`).not.toBe('none');
        } else if (c.kind === 'toggle') {
          // a job's page on a phone: the floating "Chat" at the standard inset from the corner, never under the last line
          expect(c.pos).toBe('fixed');
          expect(g.cw - c.box.r, `${what}: inset from the right`).toBeGreaterThanOrEqual(16 - 0.5);
          expect(g.vh - c.box.b, `${what}: inset from the bottom`).toBeGreaterThanOrEqual(16 - 0.5);
          await page.evaluate(() => window.scrollTo(0, document.scrollingElement!.scrollHeight));
          await page.waitForTimeout(300);
          const end = await probe(page);
          expect(end.content!.b, `${what}: the page's last line scrolls clear of the button`).toBeLessThanOrEqual(end.ctl[0]!.box.y);
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `${hash.replace(/[#/]/g, '')}-${vw}-${look}-end.png`) });
        } else {
          // the Inbox on a phone: the "Chat" button in the header row, in the flow, above the list
          expect(c.kind).toBe('sheet');
          expect(c.box.r, `${what}: inset from the right`).toBeLessThanOrEqual(g.cw - 12);
        }
      }
      if (!phone) expect(Math.round(tops[0]!), 'the same spot on the Inbox and a job page').toBe(Math.round(tops[1]!));
      // pages without the chat beside them show no folded control
      for (const hash of ['#knowledge', '#connections']) {
        await page.goto(`${w.url}/${hash}`);
        await page.waitForTimeout(800);
        expect((await probe(page)).ctl.filter((c) => c.kind === 'rail'), `${hash}: no rail`).toHaveLength(0);
      }
      expect(errors).toEqual([]);
      await ctx.close();
    }, 120_000);
  }
});
