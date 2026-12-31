/**
 * The Appearance sheet is a clean grid (owner 2026-12-30),
 * in a real browser against a real serve with the sample resources, in Haze and Dusk, at 1440 and 390 px:
 * - wide: each row's label is centred on its control (centres ≤ 2 px apart), the notes start where the controls start;
 * - every option of a row has the same height (and the same width: one segmented control of equal cells);
 * - choosing an option changes no box: every option keeps its place and size when another one is chosen;
 * - the Done button is centred on the title; 390 px: the label sits above its control and nothing overflows.
 * The theme switch in the person's menu keeps its boxes the same way. DOP_SHOTS=<dir> (+ DOP_SHOT_PREFIX) writes the
 * sheet at each width and theme. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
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
const PRE = process.env.DOP_SHOT_PREFIX ?? '';
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-apgrid-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

interface Box { x: number; y: number; w: number; h: number }
interface RowGeo { id: string; label: Box; ctl: Box; note: Box; opts: Box[]; own: Box[] }
interface Geo { rows: RowGeo[]; title: Box; done: Box; sheet: Box; sheetScroll: number; sheetClient: number; docScroll: number; vw: number; clipped: string[] }

/** Where everything of the sheet is, in page pixels. */
const geo = (page: Page) => page.evaluate((): Geo => {
  const bx = (e: Element): Box => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const d = document.querySelector('dialog[data-appearance-sheet]')!;
  const rows = [...d.querySelectorAll('[data-ap-row]')].map((r) => ({
    id: r.getAttribute('data-ap-row')!, label: bx(r.querySelector('.ap-l')!), ctl: bx(r.querySelector('.ap-seg')!), note: bx(r.querySelector('.ap-note')!),
    opts: [...r.querySelectorAll('.ap-seg label')].map(bx),
    // the options and the control in the row's own frame: the sheet may scroll on a phone, a choice must not move them
    own: [r.querySelector('.ap-seg')!, ...r.querySelectorAll('.ap-seg label')].map((e) => { const b = bx(e), o = bx(r); return { x: b.x - o.x, y: b.y - o.y, w: b.w, h: b.h }; }),
  }));
  // an option whose text does not fit its cell
  const clipped = [...d.querySelectorAll('.ap-seg label span')].filter((s) => s.scrollWidth > s.clientWidth + 0.5).map((s) => s.textContent || '');
  return { rows, title: bx(d.querySelector('#apttl')!), done: bx(d.querySelector('[data-appearance-close]')!), sheet: bx(d), sheetScroll: d.scrollWidth, sheetClient: d.clientWidth,
    docScroll: document.documentElement.scrollWidth, vw: innerWidth, clipped };
});
const mid = (b: Box) => b.y + b.h / 2;
const same = (a: Box[], b: Box[]) => a.length === b.length && a.every((x, i) => ['x', 'y', 'w', 'h'].every((k) => Math.abs(x[k as keyof Box] - b[i]![k as keyof Box]) <= 0.5));

describe.skipIf(!PW)('the Appearance sheet is a clean grid', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  let ctx: import('playwright-core').BrowserContext;
  // one sign-in for every case (a TOTP code is good once)
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
    ctx = await b.newContext({ reducedMotion: 'reduce' });
    expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);
  afterAll(async () => { await ctx?.close(); await b?.close(); await w?.stop(); });

  for (const [theme, look] of [['haze', 'haze'], ['dark', 'dusk']] as const) {
    for (const width of [1440, 390]) {
      it(`${look} at ${width}: labels centred on their controls, equal options, a chosen option keeps its box, nothing overflows`, async () => {
        const page = await ctx.newPage();
        await page.setViewportSize({ width, height: width > 500 ? 900 : 844 });
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`${w.url}/#settings/workspace/appearance`);
        await page.waitForSelector('dialog[data-appearance-sheet][open] [data-theme-choice]', { timeout: 20_000 });
        await page.check(`[data-theme-choice=${theme}]`);
        await page.waitForTimeout(150);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `${PRE}appearance-${look}-${width}.png`) });
        const g = await geo(page);
        if (SHOTS) writeFileSync(join(SHOTS, `${PRE}appearance-${look}-${width}.json`), JSON.stringify(g, null, 1));
        expect(g.rows.map((r) => r.id)).toEqual(['theme', 'bg', 'anim', 'chat', 'updates']);
        // the title and Done on one line, centred on each other
        expect.soft(Math.abs(mid(g.title) - mid(g.done))).toBeLessThanOrEqual(2);
        for (const r of g.rows) {
          const hs = r.opts.map((o) => o.h), ws = r.opts.map((o) => o.w);
          expect.soft(Math.max(...hs) - Math.min(...hs), `${r.id}: option heights ${hs}`).toBeLessThanOrEqual(0.5);
          expect.soft(Math.max(...ws) - Math.min(...ws), `${r.id}: option widths ${ws}`).toBeLessThanOrEqual(1);
          // the options sit inside the control, the same distance from its top and bottom edge
          const top = Math.min(...r.opts.map((o) => o.y)) - r.ctl.y, bottom = r.ctl.y + r.ctl.h - Math.max(...r.opts.map((o) => o.y + o.h));
          expect.soft(Math.abs(top - bottom), `${r.id}: inset top ${top} bottom ${bottom}`).toBeLessThanOrEqual(0.5);
          if (width > 500) {
            expect.soft(Math.abs(mid(r.label) - mid(r.ctl)), `${r.id}: label vs control centre`).toBeLessThanOrEqual(2);
            expect.soft(Math.abs(r.note.x - r.ctl.x), `${r.id}: note starts with the control`).toBeLessThanOrEqual(1);
          } else {
            // the label above its control, the note under it, all from one left edge
            expect.soft(r.label.y + r.label.h).toBeLessThanOrEqual(r.ctl.y + 0.5);
            expect.soft(Math.abs(r.label.x - r.ctl.x)).toBeLessThanOrEqual(1);
            expect.soft(Math.abs(r.note.x - r.ctl.x)).toBeLessThanOrEqual(1);
          }
          for (const o of [...r.opts, r.ctl, r.note]) {
            expect.soft(o.x).toBeGreaterThanOrEqual(g.sheet.x - 0.5);
            expect.soft(o.x + o.w).toBeLessThanOrEqual(g.sheet.x + g.sheet.w + 0.5);
          }
        }
        // the rows are spaced evenly: the same gap from a row's top to its control
        const pads = g.rows.map((r, i) => Math.round(r.ctl.y - (i ? g.rows[i - 1]!.note.y + g.rows[i - 1]!.note.h : r.ctl.y)));
        expect.soft(new Set(pads.slice(1)).size, `row gaps ${pads}`).toBe(1);
        expect.soft(g.clipped).toEqual([]);
        expect.soft(g.sheetScroll).toBeLessThanOrEqual(g.sheetClient + 1);
        expect.soft(g.docScroll).toBeLessThanOrEqual(g.vw + 1);
        // a chosen option keeps its box: choose each option of each row, every box stays where it was
        for (const id of ['bg', 'anim', 'chat', 'updates', 'theme']) {
          const before = (await geo(page)).rows.find((r) => r.id === id)!.own;
          const n = await page.locator(`[data-ap-row=${id}] .ap-seg input`).count();
          const was = await page.locator(`[data-ap-row=${id}] .ap-seg input:checked`).getAttribute('value');
          for (let i = 0; i < n; i++) {
            if (id === 'theme' && i > 4) break; // the skins repaint the page; five are enough
            await page.locator(`[data-ap-row=${id}] .ap-seg label`).nth(i).click();
            const now = (await geo(page)).rows.find((r) => r.id === id)!;
            expect.soft(same(before, now.own), `${id}: option ${i} chosen moved a box`).toBe(true);
          }
          await page.check(`[data-ap-row=${id}] .ap-seg input[value="${was}"]`);
        }
        await page.check(`[data-theme-choice=${theme}]`);
        // the person's menu: its theme switch keeps its boxes too
        await page.click('[data-appearance-close]');
        await page.waitForSelector('[data-appearance-sheet]', { state: 'detached' });
        const um = page.locator('[data-user-menu] .um-btn');
        if (await um.count()) {
          await um.click();
          await page.waitForSelector('[data-um-theme]');
          // each button marked chosen in turn (what a click does to it): no box changes (a real click also repaints the
          // page in the new theme, which is not what this measures)
          const moved = await page.$$eval('[data-um-theme]', (xs) => {
            const boxes = () => xs.map((x) => { const r = x.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
            const was = xs.map((x) => x.getAttribute('aria-checked'));
            const b0 = boxes();
            const out: string[] = [];
            const hs = b0.map((b) => b[3]!);
            if (Math.max(...hs) - Math.min(...hs) > 0.5) out.push(`heights ${hs}`);
            xs.forEach((x, i) => {
              xs.forEach((y, j) => y.setAttribute('aria-checked', String(i === j)));
              const b1 = boxes();
              if (b1.some((b, k) => b.some((v, n) => Math.abs(v - b0[k]![n]!) > 0.5))) out.push(`${x.getAttribute('data-um-theme')} chosen moved a box`);
            });
            xs.forEach((x, i) => x.setAttribute('aria-checked', was[i]!));
            return out;
          });
          expect(moved).toEqual([]);
        }
        expect(errors).toEqual([]);
        await page.close();
      }, 90_000);
    }
  }
});
