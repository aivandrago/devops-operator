/**
 * The Settings start without the item boxes, a quiet memory animation behind it (owner 2026-12-30): the items are plain lines (no border, no fill) and still
 * links; one canvas behind the page that never takes a click; at most 30 frames a second, none in a hidden tab or on
 * another page; one still frame with prefers-reduced-motion; Appearance → Animation picks Graph, Recall, Settle or Off,
 * kept over a reload; the text keeps WCAG AA over the brightest pixels of every look in Haze and Dusk.
 * A real serve, sample data only. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the
 * previews (stills and frames for the motion clips); DOP_MBG_CPU=1 measures the browser's CPU per look.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
const CPU = process.env.DOP_MBG_CPU === '1';
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;
type State = Awaited<ReturnType<import('playwright-core').BrowserContext['storageState']>>;
const LOOKS = [['A', 'graph'], ['B', 'recall'], ['C', 'settle']] as const;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-mbg-'));
  const base = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k')];
  const out: string[] = [];
  const errs: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...base], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', ...base], { out: () => undefined, err: (x) => errs.push(x) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { url: `http://127.0.0.1:${port}`, code, errs, stop: async () => { ac.abort(); await done; } };
}

const frames = (page: Page) => page.evaluate(() => (typeof MBG === 'undefined' ? -1 : MBG.frames));
declare const MBG: { frames: number; running: boolean; variant: string; hold(): void; advance(ms: number): void; release(): void };

/**
 * The lowest contrast of the page's text colours (--ink, --ink2) over what the screen really shows behind the text:
 * screenshots of n frames (time moved by hand) with the page's content hidden, every distinct colour of them checked.
 */
async function worstContrast(page: Page, n: number) {
  const inks = await page.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    const rgb = (v: string) => { const p = document.createElement('i'); p.style.color = v; document.body.append(p); const m = /(\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(p).color)!; p.remove(); return [+m[1]!, +m[2]!, +m[3]!]; };
    return { bg: rgb(css.getPropertyValue('--bg')), inks: [rgb(css.getPropertyValue('--ink')), rgb(css.getPropertyValue('--ink2'))] };
  });
  const hide = await page.addStyleTag({ content: 'body>*:not(canvas){visibility:hidden!important}' });
  await page.evaluate(() => MBG.hold());
  let worst = Infinity, far = 0;
  for (let f = 0; f < n; f++) {
    await page.evaluate(() => MBG.advance(400));
    const png = [...(await page.screenshot())];
    const r = await page.evaluate(async ({ png, inks }) => {
      const img = await createImageBitmap(new Blob([new Uint8Array(png)], { type: 'image/png' }));
      const c = new OffscreenCanvas(img.width, img.height); const x = c.getContext('2d')!; x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, img.width, img.height).data;
      const seen = new Set<number>();
      for (let i = 0; i < d.length; i += 4) seen.add((d[i]! << 16) | (d[i + 1]! << 8) | d[i + 2]!);
      const lum = (c: number[]) => { const l = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0]! + 0.7152 * l[1]! + 0.0722 * l[2]!; };
      const cr = (a: number[], b: number[]) => { const p = lum(a), q = lum(b); return (Math.max(p, q) + 0.05) / (Math.min(p, q) + 0.05); };
      let worst = Infinity, far = 0;
      for (const k of seen) {
        const px = [k >> 16, (k >> 8) & 255, k & 255];
        far = Math.max(far, Math.max(...px.map((v, j) => Math.abs(v - inks.bg[j]!))));
        for (const ink of inks.inks) worst = Math.min(worst, cr(ink, px));
      }
      return { worst, far };
    }, { png, inks });
    worst = Math.min(worst, r.worst); far = Math.max(far, r.far);
  }
  await page.evaluate(() => MBG.release());
  await hide.evaluate((e) => e.remove());
  const lum = (c: number[]) => { const l = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0]! + 0.7152 * l[1]! + 0.0722 * l[2]!; };
  const base = Math.min(...inks.inks.map((i) => { const p = lum(i), q = lum(inks.bg); return (Math.max(p, q) + 0.05) / (Math.min(p, q) + 0.05); }));
  return { worst: Math.round(worst * 100) / 100, base: Math.round(base * 100) / 100, far };
}

describe.skipIf(!PW)('the Settings start: no boxes, a memory animation behind it', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  let state: State;
  const errors: string[] = [];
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

  const open = async (opts: { vw?: number; theme?: string; look?: string; reduce?: boolean; dpr?: number } = {}) => {
    const vw = opts.vw ?? 1440;
    const ctx = await b.newContext({ viewport: { width: vw, height: vw < 500 ? 844 : 900 }, deviceScaleFactor: opts.dpr ?? (vw < 500 ? 2 : 1), storageState: state, reducedMotion: opts.reduce ? 'reduce' : 'no-preference' });
    if (opts.look) await ctx.addInitScript((v) => { if (!sessionStorage.getItem('mbg-set')) { localStorage.setItem('dop-settings-anim', v); sessionStorage.setItem('mbg-set', '1'); } }, opts.look);
    if (opts.theme) { const put = await ctx.request.put(`${w.url}/api/me/prefs`, { data: { global: { theme: opts.theme } }, headers: { 'X-DOP': '1' } }); expect(put.status(), await put.text()).toBe(200); }
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${w.url}/#settings`);
    await page.waitForSelector('[data-settings-side]', { timeout: 20_000 });
    if (opts.theme) await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 5000 }).toBe(opts.theme);
    return { ctx, page };
  };

  it('the items are plain lines; the default look runs behind them at most 30 times a second, never in the way', async () => {
    const { ctx, page } = await open({ theme: 'haze' });
    await page.waitForSelector('canvas[data-mem-bg]', { state: 'attached', timeout: 10_000 });
    const cards = await page.$$eval('[data-set-over] [data-set-card]', (xs) => xs.map((x) => { const s = getComputedStyle(x); return { b: s.borderTopWidth, bg: s.backgroundColor, name: x.querySelector('b')?.textContent || '', note: x.querySelector('span')?.textContent || '', href: x.getAttribute('href') || x.tagName }; }));
    expect(cards.length).toBeGreaterThan(8);
    for (const c of cards) {
      expect(c.b, `${c.name}: no box`).toBe('0px');
      expect(c.bg, `${c.name}: no fill`).toBe('rgba(0, 0, 0, 0)');
      expect(c.name.length && c.note.length, `${c.name}: its name and what is in it`).toBeTruthy();
      expect(c.href, `${c.name}: still a link`).toMatch(/^#settings\/|BUTTON/);
    }
    const cv = await page.$eval('canvas[data-mem-bg]', (e) => { const s = getComputedStyle(e); return { op: +s.opacity, v: (e as HTMLElement).dataset.variant, pe: s.pointerEvents, z: s.zIndex, pos: s.position, w: (e as HTMLCanvasElement).width, h: (e as HTMLCanvasElement).height, still: (e as HTMLElement).dataset.still }; });
    // drawn at half the screen's pixels (soft shapes), shown at its low opacity
    expect(cv).toEqual({ op: 0.18, v: 'graph', pe: 'none', z: '-1', pos: 'fixed', w: 720, h: 450, still: '0' });
    // a click on an item reaches the item, not the canvas
    const hit = await page.evaluate(() => { const c = document.querySelector('[data-set-over] [data-set-card]')!; const r = c.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('[data-set-card]') === c; });
    expect(hit).toBe(true);
    // at most 24 frames a second (30 is the ceiling the owner set), measured in the page
    const fps = await page.evaluate(async () => { const f0 = MBG.frames, t0 = performance.now(); await new Promise((r) => setTimeout(r, 3000)); return ((MBG.frames - f0) * 1000) / (performance.now() - t0); });
    expect(fps, 'frames a second').toBeGreaterThan(10);
    expect(fps, 'frames a second').toBeLessThanOrEqual(25);
    // a hidden tab: no frames until it is seen again
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    const h0 = await frames(page); await page.waitForTimeout(600); expect(await frames(page), 'no frame in a hidden tab').toBe(h0);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(400); expect(await frames(page)).toBeGreaterThan(h0);
    // another page of Settings: no canvas, no frames; back at the start it is there again
    await page.goto(`${w.url}/#settings/ai/models`);
    await page.waitForSelector('[data-set-page="ai/models"]', { timeout: 15_000 });
    await expect.poll(() => page.locator('canvas[data-mem-bg]').count(), { timeout: 3000 }).toBe(0);
    expect(await page.evaluate(() => MBG.running)).toBe(false);
    await page.goto(`${w.url}/#settings`);
    await page.waitForSelector('canvas[data-mem-bg]', { state: 'attached', timeout: 10_000 });
    expect(errors).toEqual([]);
    await ctx.close();
  }, 90_000);

  it('prefers-reduced-motion: one still frame, drawn and not moving', async () => {
    const { ctx, page } = await open({ theme: 'dark', reduce: true, look: 'settle' });
    await page.waitForSelector('canvas[data-mem-bg][data-still="1"]', { state: 'attached', timeout: 10_000 });
    const pic = () => page.$eval('canvas[data-mem-bg]', (e) => (e as HTMLCanvasElement).toDataURL());
    const a = await pic(), f0 = await frames(page);
    await page.waitForTimeout(1200);
    expect(await pic()).toBe(a);
    expect(await frames(page)).toBe(f0);
    expect(await page.evaluate(() => MBG.running)).toBe(false);
    const inked = await page.$eval('canvas[data-mem-bg]', (e) => { const c = e as HTMLCanvasElement; const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; });
    expect(inked, 'the still frame shows the lattice').toBeGreaterThan(200);
    expect(errors).toEqual([]);
    await ctx.close();
  }, 60_000);

  it('Appearance → Animation: Off takes it away, a look comes back, the choice stays over a reload', async () => {
    const { ctx, page } = await open({ theme: 'haze' });
    await page.goto(`${w.url}/#settings/workspace/appearance`);
    await page.waitForSelector('dialog[data-appearance-sheet][open] [data-ap-row=anim]', { timeout: 15_000 });
    expect(await page.isChecked('[data-anim-choice=graph]')).toBe(true);
    expect(await page.$$eval('[data-ap-row=anim] label', (xs) => xs.map((x) => x.textContent))).toEqual(['Graph', 'Recall', 'Settle', 'Off']);
    await page.locator('[data-ap-row=anim] label', { hasText: 'Off' }).click();
    await expect.poll(() => page.locator('canvas[data-mem-bg]').count(), { timeout: 3000 }).toBe(0);
    await page.reload();
    await page.waitForSelector('[data-settings-side]', { timeout: 20_000 });
    await page.waitForTimeout(800);
    expect(await page.locator('canvas[data-mem-bg]').count(), 'Off over a reload').toBe(0);
    expect(await page.evaluate(() => localStorage.getItem('dop-settings-anim'))).toBe('off');
    await page.goto(`${w.url}/#settings/workspace/appearance`);
    await page.waitForSelector('dialog[data-appearance-sheet][open] [data-ap-row=anim]', { timeout: 15_000 });
    expect(await page.isChecked('[data-anim-choice=off]')).toBe(true);
    await page.locator('[data-ap-row=anim] label', { hasText: 'Recall' }).click();
    await page.waitForSelector('canvas[data-mem-bg][data-variant=recall]', { state: 'attached', timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.reload();
    await page.waitForSelector('canvas[data-mem-bg][data-variant=recall]', { state: 'attached', timeout: 15_000 });
    expect(errors).toEqual([]);
    await ctx.close();
  }, 90_000);

  for (const theme of ['haze', 'dark'] as const) {
    it(`${theme === 'dark' ? 'dusk' : 'haze'}: the text keeps 4.5:1 over the brightest pixel of every look`, async () => {
      const out: string[] = [];
      for (const [, look] of LOOKS) {
        const { ctx, page } = await open({ theme, look });
        await page.waitForSelector(`canvas[data-mem-bg][data-variant=${look}]`, { state: 'attached', timeout: 10_000 });
        const c = await worstContrast(page, 12);
        out.push(`${look}: worst ${c.worst}:1 (plain page ${c.base}:1), the farthest pixel ${c.far}/255 from the background`);
        expect(c.worst, `${theme} ${look}`).toBeGreaterThanOrEqual(4.5);
        await ctx.close();
      }
      console.log(`contrast ${theme}\n  ${out.join('\n  ')}`);
      if (SHOTS) writeFileSync(join(SHOTS, `contrast-${theme === 'dark' ? 'dusk' : 'haze'}.txt`), `${out.join('\n')}\n`);
      expect(errors).toEqual([]);
    }, 120_000);
  }

  it.skipIf(!SHOTS)('previews: each look in Haze and Dusk at 1440, Haze at 390, and 4 s of frames', async () => {
    for (const [k, look] of LOOKS) {
      for (const [theme, name, vw] of [['haze', 'haze', 1440], ['dark', 'dusk', 1440], ['haze', '390-haze', 390]] as const) {
        const { ctx, page } = await open({ theme, look, vw });
        await page.waitForSelector(`canvas[data-mem-bg][data-variant=${look}]`, { state: 'attached', timeout: 10_000 });
        await page.waitForTimeout(1500);
        await page.screenshot({ path: join(SHOTS!, `${k}-${look}-${name}.png`) });
        if (vw === 1440) {
          // the motion: 4 s at 10 frames a second, time moved by hand so every frame is 100 ms apart
          const dir = join(SHOTS!, `frames-${k}-${name}`);
          mkdirSync(dir, { recursive: true });
          await page.evaluate(() => MBG.hold());
          for (let i = 0; i < 40; i++) {
            await page.evaluate(() => MBG.advance(100));
            await page.screenshot({ path: join(dir, `${String(i).padStart(2, '0')}.png`) });
          }
          await page.evaluate(() => MBG.release());
        }
        await ctx.close();
      }
    }
    // the Settings start with Off: the plain page, for the comparison
    for (const [theme, name] of [['haze', 'haze'], ['dark', 'dusk']] as const) {
      const { ctx, page } = await open({ theme, look: 'off' });
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(SHOTS!, `after-off-${name}.png`) });
      await ctx.close();
    }
    expect(readdirSync(SHOTS!).filter((f) => f.endsWith('.png')).length).toBeGreaterThanOrEqual(11);
    expect(errors).toEqual([]);
  }, 300_000);

  it.skipIf(!CPU)('CPU: the browser\'s processes over 10 s per look, against Off', async () => {
    const hz = 100;
    /** CPU seconds of every browser process so far (/proc, utime + stime). */
    const cpu = () => {
      let t = 0;
      for (const p of readdirSync('/proc')) {
        if (!/^\d+$/.test(p)) continue;
        try {
          const st = readFileSync(`/proc/${p}/stat`, 'utf8');
          const comm = /\((.*)\)/.exec(st)![1]!;
          if (!/chrom|headless/i.test(comm)) continue;
          const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
          t += (+f[11]! + +f[12]!) / hz;
        } catch { /* gone */ }
      }
      return t;
    };
    const rows: string[] = [];
    for (const dpr of [1, 2]) {
      const res: Record<string, { all: number; main: number; js: number }> = {};
      for (const look of ['off', 'graph', 'recall', 'settle']) {
        const { ctx, page } = await open({ theme: 'haze', look, dpr });
        // the page's own looping CSS (a red bell's pulse in this sample) out of both sides: only the canvas is measured
        await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important}' });
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Performance.enable');
        await page.waitForTimeout(2500);
        const metric = async (n: string) => ((await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === n)!.value);
        const c0 = cpu(), m0 = await metric('TaskDuration'), j0 = await metric('ScriptDuration'), t0 = Date.now();
        await page.waitForTimeout(10_000);
        const c1 = cpu(), m1 = await metric('TaskDuration'), j1 = await metric('ScriptDuration'), s = (Date.now() - t0) / 1000;
        res[look] = { all: ((c1 - c0) / s) * 100, main: ((m1 - m0) / s) * 100, js: ((j1 - j0) / s) * 100 };
        await ctx.close();
      }
      for (const look of ['graph', 'recall', 'settle']) rows.push(`dpr ${dpr} ${look}: all browser processes ${res[look]!.all.toFixed(2)} % of a core (Off ${res.off!.all.toFixed(2)} %, so +${(res[look]!.all - res.off!.all).toFixed(2)} %); page main thread ${res[look]!.main.toFixed(2)} % (Off ${res.off!.main.toFixed(2)} %), of it script ${res[look]!.js.toFixed(2)} %`);
    }
    console.log(`CPU\n  ${rows.join('\n  ')}`);
    if (SHOTS) writeFileSync(join(SHOTS, 'cpu.txt'), `${rows.join('\n')}\n`);
  }, 300_000);
});
