/**
 * Settings in six groups (owner 2026-12-22) and the person's menu in a real browser, against a real serve with the sample
 * resources: every older #settings address lands on its item, the sidebar with its groups and its search, a group's page
 * and a one-item group, the theme switch and the Appearance sheet in the menu (kept for the person on the server, still
 * there after a reload), a 390 px phone (the groups as a list, an item with its back link), text contrast in day and dusk.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440 and 390, dusk).
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string, full = false) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full }); };

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-setgroups-'));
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

async function contrastIssues(page: Page, root = 'body'): Promise<string[]> {
  return page.evaluate((sel) => {
    type C = [number, number, number, number];
    const cvs = document.createElement('canvas'); cvs.width = cvs.height = 1;
    const cx = cvs.getContext('2d', { willReadFrequently: true })!;
    const rgba = (c: string): C => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const colours = (img: string) => (img.match(/(rgba?|color|oklab|oklch|lab|lch|hsla?)\([^()]*(\([^()]*\)[^()]*)*\)|#[0-9a-f]{3,8}/gi) || []).map(rgba);
    const over = (top: C, under: C): C => { const a = top[3] + under[3] * (1 - top[3]); if (!a) return [0, 0, 0, 0]; return [0, 1, 2].map((i) => (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a).concat(a) as C; };
    const lum = (c: C) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a: C, b: C) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    const ink = rgba(getComputedStyle(document.documentElement).getPropertyValue('--ink').trim());
    const out: string[] = [];
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(document.querySelector(sel)!, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent!.trim() || seen.has(el)) continue;
      seen.add(el);
      if (el.closest('.sr,.vh,[hidden],svg,:disabled,[aria-disabled=true],.scrw,script,style,.vtip:not(.on),.tip,.ctip:not(.on),.newver,option,.sky')) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      let faded = false;
      for (let e: Element | null = el; e; e = e.parentElement) { const st = getComputedStyle(e); if (Number(st.opacity) < 0.99 || st.visibility !== 'visible' || st.display === 'none') { faded = true; break; } }
      if (faded) continue;
      const st = getComputedStyle(el);
      const stack: C[][] = [];
      for (let e: Element | null = el; e; e = e.parentElement) {
        const s2 = getComputedStyle(e);
        const layer: C[] = [];
        const pattern = s2.backgroundSize && s2.backgroundSize !== 'auto' && s2.backgroundSize !== 'auto auto';
        if (s2.backgroundImage && s2.backgroundImage !== 'none' && !s2.backgroundImage.startsWith('url') && !pattern) layer.push(...colours(s2.backgroundImage).filter((c) => c[3] > 0));
        const bg = rgba(s2.backgroundColor);
        if (bg[3] > 0) layer.push(bg);
        if (layer.length) { stack.push(layer); if (layer.every((c) => c[3] >= 0.99)) break; }
      }
      const fg = rgba(st.color);
      let worst = Infinity;
      const tryAll = (i: number, under: C) => {
        if (i < 0) { const f = over(fg, under); worst = Math.min(worst, ratio(f, under)); return; }
        for (const c of stack[i]!) tryAll(i - 1, over(c, under));
      };
      tryAll(stack.length - 1, [255, 255, 255, 1]);
      const size = parseFloat(st.fontSize), bold = Number(st.fontWeight) >= 700;
      const body = fg[0] === ink[0] && fg[1] === ink[1] && fg[2] === ink[2];
      const need = body ? 7 : size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
      if (worst < need - 0.01) out.push(`${worst.toFixed(2)} < ${need}: "${n.textContent!.trim().slice(0, 40)}" (${el.className || el.tagName.toLowerCase()} in ${el.parentElement?.className || ''})`);
    }
    return out;
  }, root);
}

/** Every older address of a Settings page, and where it lands now. */
const OLD: [string, RegExp][] = [
  ['#settings/profiles', /#settings\/workspace\/profiles$/], ['#settings/components', /#settings\/ai\/agents$/], ['#settings/knowledge', /#settings\/ai\/knowledge$/],
  ['#settings/cloud', /#connections\/sign-ins\/cloud$/], ['#settings/pollers', /#connections\/reads\/pollers$/], ['#settings/infrastructure/pollers', /#connections\/reads\/pollers$/], ['#settings/deleted', /#settings\/workspace\/deleted$/], ['#settings/tokens', /#settings\/finance\/spend$/],
  ['#settings/devices', /#settings\/access\/people\?devices$/], ['#settings/access/devices', /#settings\/access\/people\?devices$/], ['#settings/permissions', /#settings\/access\/rules\/permissions$/], ['#settings/access/permissions', /#settings\/access\/rules\/permissions$/], ['#settings/health', /#settings\/infrastructure\/health$/],
  ['#settings/appearance', /#settings\/workspace\/appearance$/], ['#settings/services', /#connections$/],
  [`#settings/pollers/${encodeURIComponent('intake:jira:platform-jira')}`, /#connections\/reads\/pollers\/intake%3Ajira%3Aplatform-jira$/],
  [`#settings/infrastructure/pollers/${encodeURIComponent('intake:jira:platform-jira')}`, /#connections\/reads\/pollers\/intake%3Ajira%3Aplatform-jira$/],
  ['#usage', /#settings\/finance\/spend$/], ['#health', /#settings\/infrastructure\/health$/], ['#pollers', /#connections\/reads\/pollers$/],
  ['#mcp', /#settings\/access\/tokens\/mcp$/], ['#hyperhands', /#settings\/infrastructure\/hyperhands$/], ['#settings/finance', /#settings\/finance\/spend$/],
  ['#settings/security/rules', /#settings\/access\/rules$/], ['#settings/security', /#settings\/access\/rules$/],
  ['#settings/nothing-here', /#settings$/], ['#settings/access/nothing', /#settings\/access$/],
];

describe.runIf(!!PW)('Settings in groups and the person\'s menu', () => {
  it('old addresses land, the sidebar groups and searches, the menu keeps the look, a phone has a list and a back link', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(60_000);
      page.on('pageerror', (e) => errors.push(e.message));
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-set-over]');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('haze');

      // every older address lands on its item (or on Sources for the old Services tab)
      for (const [from, to] of OLD) {
        await page.goto(`${w.url}/${from}`);
        await expect.poll(() => page.url(), { message: from, timeout: 15_000 }).toMatch(to);
      }
      // the old Appearance address opens the sheet over the Settings start; closing it leaves the Settings start
      await page.goto(`${w.url}/#settings/appearance`);
      await page.waitForSelector('dialog[data-appearance-sheet][open]');
      await page.waitForSelector('[data-set-over]', { state: 'attached' });
      await page.click('[data-appearance-close]');
      await page.waitForURL(/#settings$/);
      expect(await page.locator('[data-appearance-sheet]').count()).toBe(0);

      // the sidebar: six groups with few items each, the item in view marked
      await page.goto(`${w.url}/#settings/access/tokens`);
      await page.waitForSelector('[data-set-item="access/tokens"][aria-current=page]');
      const groups = await page.$$eval('[data-settings-side] [data-set-group]', (xs) => xs.map((x) => [x.getAttribute('data-set-group'), x.querySelectorAll('[data-set-item]').length]));
      expect(groups.map((g) => g[0])).toEqual(['access', 'infrastructure', 'finance', 'ai', 'workspace']);
      // Infrastructure holds eight since Fleet moved in and Cloud accounts became a chip of Servers & clusters (owner 2026-12-26); the others stay at six or fewer
      for (const [g, n] of groups) expect(n, String(g)).toBeLessThanOrEqual(g === 'infrastructure' ? 8 : 6);
      expect(await page.textContent('[data-set-title]')).toBe('Tokens for dop');
      expect(await page.textContent('[data-set-crumb]')).toBe('Access');
      // a group's page: its items as compact cards (no intro line since 2026-12-26)
      await page.goto(`${w.url}/#settings/access`);
      await page.waitForSelector('[data-set-intro=access]');
      // Connections is in the top bar: no card here (owner 2026-12-29)
      expect(await page.locator('.sg-main [data-set-card]').count()).toBe(3);
      await shot(page, 'settings-access-1440-dusk');
      // the search: names and keywords; Enter opens the first; Escape shows all again
      await page.fill('[data-settings-search]', 'budget');
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['finance/spend']);
      expect(await page.locator('[data-settings-side] [data-set-group]:not([hidden])').count()).toBe(1);
      await page.fill('[data-settings-search]', 'alertmanager');
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['access/tokens', 'infrastructure/operators']);
      await page.fill('[data-settings-search]', 'zzzz');
      expect(await page.isVisible('[data-set-none]')).toBe(true);
      await page.keyboard.press('Escape');
      expect(await page.inputValue('[data-settings-search]')).toBe('');
      // Connections and Appearance have their places in the top bar and the person's menu: the search finds them, the list leaves them out
      expect(await page.locator('[data-settings-side] li:not([hidden])').count()).toBe(15);
      // Repositories is found by its words (SPEC §5.20.5)
      for (const q of ['repo', 'skills', 'memory']) {
        await page.fill('[data-settings-search]', q);
        expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item'))), q).toContain('infrastructure/repositories');
      }
      await page.keyboard.press('Escape');
      await page.fill('[data-settings-search]', 'theme');
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['workspace/appearance']);
      await page.fill('[data-settings-search]', 'polic');
      await page.keyboard.press('Enter');
      await page.waitForURL(/#settings\/access\/rules$/);
      await page.waitForSelector('[data-q=rules] [data-modes]');
      expect(await page.inputValue('[data-settings-search]')).toBe('');

      // the person's menu: name and mode, the theme as four, Appearance…, Devices, Help, Sign out; no theme button in the bar
      expect(await page.locator('.top button[title=theme]').count()).toBe(0);
      await page.click('[data-user-menu] .um-btn');
      expect(await page.$$eval('[data-user-panel] [role^=menuitem]', (xs) => xs.map((x) => x.textContent))).toEqual(['Haze', 'Dusk', 'Day', 'System', 'Appearance…', 'Devices & sessions', 'Help', 'Sign out']);
      expect(await page.getAttribute('[data-um-theme=haze]', 'aria-checked')).toBe('true');
      await shot(page, 'user-menu-1440-haze');
      // Day: at once, kept on the server for the person, still after a reload
      await page.click('[data-um-theme=light]');
      expect(await page.evaluate(() => [document.documentElement.dataset.theme, localStorage.getItem('dop-theme')])).toEqual(['light', 'light']);
      expect(await page.getAttribute('[data-um-theme=light]', 'aria-checked')).toBe('true');
      await expect.poll(async () => (await (await ctx.request.get(`${w.url}/api/me/prefs`)).json()).global.theme, { timeout: 10_000 }).toBe('light');
      await page.reload();
      await page.waitForSelector('[data-q=rules]');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
      await page.click('[data-user-menu] .um-btn');
      expect(await page.getAttribute('[data-um-theme=light]', 'aria-checked')).toBe('true');
      // a second browser of the same person gets it from the server
      const ctx2 = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const p2 = await ctx2.newPage();
      p2.on('pageerror', (e) => errors.push(e.message));
      expect((await ctx2.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await p2.goto(`${w.url}/#settings`);
      await p2.waitForSelector('[data-set-over]');
      expect(await p2.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
      await ctx2.close();
      // back to dusk, then Appearance…: a small sheet with the rest
      await page.click('[data-um-theme=dark]');
      await page.click('[data-user-appearance]');
      await page.waitForSelector('dialog[data-appearance-sheet][open]');
      expect(await page.isVisible('[data-user-panel]')).toBe(false);
      expect(await page.$$eval('[data-ap-row]', (xs) => xs.map((x) => x.getAttribute('data-ap-row')))).toEqual(['theme', 'bg', 'chat', 'updates']);
      expect(await page.isChecked('[data-theme-choice=dark]')).toBe(true);
      expect(await page.getAttribute('[data-prefs-where]', 'data-prefs-where')).toBe('server');
      await shot(page, 'appearance-sheet-1440-dusk');
      // the preview in Haze too (where the Canvas switch was until 2026-12-29); dusk again for what follows
      if (SHOTS) { await page.check('[data-theme-choice=haze]'); await shot(page, 'appearance-sheet-1440-haze'); await page.check('[data-theme-choice=dark]'); }
      await page.check('[data-chat-choice=drawer]');
      expect(await page.evaluate(() => document.documentElement.dataset.chatpos)).toBe('drawer');
      await expect.poll(async () => (await (await ctx.request.get(`${w.url}/api/me/prefs`)).json()).global.chatPanel, { timeout: 10_000 }).toBe('drawer');
      await page.check('[data-chat-choice=side]');
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-appearance-sheet]', { state: 'detached' });
      // the sidebar's Appearance (found by the search) opens the same sheet, the page stays
      await page.fill('[data-settings-search]', 'theme');
      await page.click('[data-set-item="workspace/appearance"]');
      await page.waitForSelector('dialog[data-appearance-sheet][open]');
      expect(page.url()).toMatch(/#settings\/access\/rules$/);
      // another page closes it
      await page.evaluate(() => { location.hash = '#settings/ai'; });
      await page.waitForSelector('[data-appearance-sheet]', { state: 'detached' });
      await page.waitForSelector('[data-set-intro=ai]');
      await page.fill('[data-settings-search]', '');

      // contrast: Settings, a group, an item, the menu and the sheet, haze, day and dusk
      const found: string[] = [];
      for (const theme of ['haze', 'light', 'dark']) {
        await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.dataset.theme = t; }, theme);
        for (const [hash, ready] of [['#settings', '[data-set-over]'], ['#settings/access', '[data-set-intro]'], ['#settings/access/rules', '[data-q=rules]'], ['#connections', '[data-cn-systems]']] as const) {
          await page.goto(`${w.url}/${hash}`);
          await page.waitForSelector(ready);
          await page.waitForTimeout(150);
          found.push(...(await contrastIssues(page)).map((x) => `${theme} ${hash}: ${x}`));
        }
        await page.click('[data-user-menu] .um-btn');
        found.push(...(await contrastIssues(page, '[data-user-panel]')).map((x) => `${theme} menu: ${x}`));
        await page.click('[data-user-appearance]');
        await page.waitForSelector('dialog[data-appearance-sheet][open]');
        found.push(...(await contrastIssues(page, '[data-appearance-sheet]')).map((x) => `${theme} sheet: ${x}`));
        await page.keyboard.press('Escape');
        await page.waitForSelector('[data-appearance-sheet]', { state: 'detached' });
      }
      expect([...new Set(found)]).toEqual([]);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); document.documentElement.dataset.theme = 'dark'; });

      // a 390 px phone: Settings is the list of groups; an item has a back link, no sidebar; nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-settings-side] [data-set-item]');
      expect(await page.isVisible('[data-settings-side]')).toBe(true);
      expect(await page.isVisible('[data-set-over]')).toBe(false);
      const wide = () => page.evaluate(() => document.documentElement.scrollWidth);
      expect(await wide()).toBeLessThanOrEqual(390);
      await shot(page, 'settings-home-390-dusk', true);
      await page.click('[data-set-item="access/tokens"]');
      await page.waitForURL(/#settings\/access\/tokens$/);
      await page.waitForSelector('[data-set-back]');
      expect(await page.isVisible('[data-settings-side]')).toBe(false);
      expect(await page.isVisible('[data-set-back]')).toBe(true);
      expect(await wide()).toBeLessThanOrEqual(390);
      await shot(page, 'settings-item-390-dusk');
      await page.goto(`${w.url}/#settings/access`);
      await page.waitForSelector('[data-set-intro=access]');
      expect(await page.isVisible('[data-settings-side]')).toBe(false);
      expect(await wide()).toBeLessThanOrEqual(390);
      await shot(page, 'settings-group-390-dusk');
      await page.evaluate(() => scrollTo(0, 0));
      await page.click('[data-set-back]');
      await page.waitForURL(/#settings$/);
      await page.waitForSelector('[data-settings-side] [data-set-item]');
      await page.click('[data-user-menu] .um-btn');
      const mb = (await page.locator('[data-user-panel]').boundingBox())!;
      expect(mb.x).toBeGreaterThanOrEqual(0);
      expect(mb.x + mb.width).toBeLessThanOrEqual(390);
      await shot(page, 'user-menu-390-dusk');
      await page.click('[data-user-appearance]');
      await page.waitForSelector('dialog[data-appearance-sheet][open]');
      const sb = (await page.locator('[data-appearance-sheet]').boundingBox())!;
      expect(sb.x).toBeGreaterThanOrEqual(0);
      expect(sb.x + sb.width).toBeLessThanOrEqual(390);
      await shot(page, 'appearance-sheet-390-dusk');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
