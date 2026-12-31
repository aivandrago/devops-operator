/**
 * Fleet tidy (owner 2026-12-25): no line of task counts under the Fleet tabs ("13 tasks failed · 2 tasks done · …" is
 * the Inbox's, not Fleet's), and the Dashboard button on each operator tile in the link colour of the design, with a
 * hover and a focus ring, 3:1 against the tile in both themes. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>;
 * DOP_SHOTS=<dir> also writes after-all.png and after-operators.png (1440x900).
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fleet-tidy-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

// the colours of every glass Dashboard button at the bottom of a tile: its border, its word, its fill, the tile under it, its
// operator's strong colour (--k)
const PAINT = `(() => {
  const rgb = (c) => c.match(/[\\d.]+/g).slice(0, 3).map((v) => (c.startsWith('color(srgb') ? Number(v) * 255 : Number(v)));
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; const m = rgb(c); return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };
  const probe = document.createElement('i'); probe.style.color = 'var(--pri)'; document.body.append(probe); const pri = getComputedStyle(probe).color; probe.remove();
  const kind = (el) => { const p = document.createElement('i'); p.style.color = 'var(--k)'; el.append(p); const c = getComputedStyle(p).color; p.remove(); return c; };
  return [...document.querySelectorAll('[data-op-dashctl]')].map((b) => { const s = getComputedStyle(b), t = getComputedStyle(b.closest('[data-op-tile]')), l = getComputedStyle(b.querySelector('.opt-bl'));
    return { key: b.dataset.opDashctl, pri, kind: kind(b), border: s.borderTopColor, word: l.color, fill: s.backgroundColor, tile: t.backgroundColor, borderOnTile: ratio(s.borderTopColor, t.backgroundColor), wordOnFill: ratio(l.color, s.backgroundColor), w: b.offsetWidth, h: b.offsetHeight }; });
})()`;

describe.runIf(!!PW)('Infrastructure tidy: no task counts on its pages; the Dashboard buttons in the accent colour', () => {
  it('Servers & clusters and the other Infrastructure pages have no task-count line; the Dashboard button is accent, with hover and focus, both themes', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      // tasks in every stage, as a busy workspace has them: none of it may show on Fleet
      await page.route('**/api/fleet', async (r) => { const res = await r.fetch(); const j = await res.json(); j.counts = { Failed: 13, Done: 2, Clarifying: 18, Executing: 3 }; await r.fulfill({ response: res, json: j }); });
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // ---- A: Settings → Infrastructure (Fleet until 2026-12-26): no line of task counts on its pages; Operators keeps its own line
      // the Clouds chip of Servers & clusters (Cloud accounts until 2026-12-26: its old address lands there)
      for (const [item, ready, at] of [['servers', '[data-infra-table=places]', 'servers'], ['workers', '[data-infra-pools]', 'workers'], ['servers', '[data-infra-table=clouds]', 'clouds'], ['operators', '[data-op-tile]', 'operators']] as const) {
        await page.goto(`${w.url}/#settings/infrastructure/${at}`);
        await page.waitForSelector(`[data-set-item="infrastructure/${item}"][aria-current=page]`);
        await page.waitForSelector(ready);
        expect(await page.textContent('.sg-main'), item).not.toMatch(/\d+ tasks? (failed|done|asking the requester|executing)|\bno tasks\b/);
        // no intro sentence on these pages (owner 2026-12-30); Operators keeps a quiet count of those on by its title
        expect(await page.locator('[data-infra-sub]').count(), item).toBe(0);
        expect(await page.textContent('.sg-main'), item).not.toMatch(/A tile opens its details|task slots in use|dop knows\. A name opens/);
        if (item === 'operators') expect(Number(await page.getAttribute('[data-set-n]', 'data-set-n'))).toBeGreaterThan(0);
        if (item === 'workers') expect(await page.textContent('[data-set-meta]')).toMatch(/\d+ running/);
        if (SHOTS && item === 'servers') await page.screenshot({ path: join(SHOTS, 'after-all.png') });
      }

      // ---- B: the glass Dashboard button at the bottom of each tile: border in its operator's own colour (owner 2026-12-25), glass
      // of it, 3:1 on the tile, AA word; every kind its own colour
      const sizes: Record<string, { w: number; h: number }[]> = {};
      for (const theme of ['light', 'dark']) {
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        await page.goto(`${w.url}/#settings/infrastructure/operators`);
        await page.reload();
        await page.waitForSelector('[data-op-tile] [data-op-dashbtn]');
        await page.mouse.move(0, 0);
        const paint = await page.evaluate(PAINT) as { key: string; pri: string; kind: string; border: string; word: string; fill: string; tile: string; borderOnTile: number; wordOnFill: number; w: number; h: number }[];
        expect(paint.length, theme).toBeGreaterThanOrEqual(5);
        for (const x of paint) {
          expect(x.border, `${theme} ${x.key} border`).toBe(x.kind);
          expect(x.fill, `${theme} ${x.key} fill`).not.toBe(x.tile);
          expect(x.borderOnTile, `${theme} ${x.key} border on tile`).toBeGreaterThanOrEqual(3);
          expect(x.wordOnFill, `${theme} ${x.key} word on fill`).toBeGreaterThanOrEqual(4.5);
        }
        expect(new Set(paint.map((x) => x.kind)).size, `${theme} one colour per kind`).toBe(paint.length);
        sizes[theme] = paint.map((x) => ({ w: x.w, h: x.h }));
        // hover: a stronger fill and border; the size stays
        const sel = '[data-op-tile=ward-security] [data-op-dashctl]';
        const before = await page.$eval(sel, (e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.borderTopColor, (e as HTMLElement).offsetWidth, (e as HTMLElement).offsetHeight]; });
        await page.hover(sel);
        await page.waitForTimeout(400);
        const hover = await page.$eval(sel, (e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.borderTopColor, (e as HTMLElement).offsetWidth, (e as HTMLElement).offsetHeight]; });
        expect(hover[0]).not.toBe(before[0]);
        expect(hover[1]).not.toBe(before[1]);
        expect(hover.slice(2)).toEqual(before.slice(2));
        if (SHOTS && theme === 'light') await page.screenshot({ path: join(SHOTS, 'after-operators-hover.png'), clip: { x: 0, y: 0, width: 1440, height: 900 } });
        await page.mouse.move(0, 0);
        // the keyboard: a 2 px focus ring in the focus colour
        await page.focus('[data-op-tile=ward-security] [data-op-dashbtn]');
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        const ring = await page.evaluate(() => { const e = document.activeElement as HTMLElement; const s = getComputedStyle(e); return [e.dataset.opDashbtn ?? e.dataset.opOpen ?? e.tagName, s.outlineStyle, s.outlineWidth]; });
        expect(ring).toEqual(['ward-security', 'solid', '2px']);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, theme === 'light' ? 'after-operators.png' : 'after-operators-dark.png') });
      }
      // the same size in both themes: only the colours changed
      expect(sizes.dark).toEqual(sizes.light);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
