/**
 * Help (owner 2026-12-26): the person's menu has Help, it opens #help; every section of help.json is
 * drawn; every address a section links to opens a page of the dashboard (it is not sent elsewhere); the search on the
 * left and in Settings; a deep link #help/<section>; "?" from another page; 1440 and 390 px (one column, nothing
 * sideways); text contrast in Haze, Dusk and Day.
 * The structure check runs everywhere; the browser part only with DOP_PLAYWRIGHT=<path to playwright-core>;
 * DOP_SHOTS=<dir> also writes help-1440-haze.png and help-390-haze.png.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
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

interface Section { id: string; title: string; group?: string; links: [string, string][]; body: string[] }
// the page's script (the Settings groups) and Help's text (help.json, read by the page at start)
const HTML = readFileSync(join(import.meta.dirname, '../ui/shell.js'), 'utf8');
const HELP = (JSON.parse(readFileSync(join(import.meta.dirname, '../ui/help.json'), 'utf8')) as { sections: Section[] }).sections;
/** Every address of the help: the links of each section and the ones in its text. */
const ADDRESSES = [...new Set(HELP.flatMap((x) => [...x.links.map((l) => l[1]), ...x.body.flatMap((b) => [...b.matchAll(/\]\((#[^)\s]+)\)/g)].map((m) => m[1]!))]))];
const pathOf = (hash: string) => hash.replace(/^#\/?/, '').split('?')[0]!;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-help-'));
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

describe('the help data block', () => {
  it('has the sections in the menu\'s order, each with text and links to pages of the dashboard', () => {
    expect(HELP.map((x) => x.id)).toEqual(['inbox', 'connections', 'knowledge', 'access', 'infrastructure', 'finance', 'ai', 'workspace', 'chat', 'cli', 'keys', 'data']);
    expect(HELP.filter((x) => x.group === 'Settings').map((x) => x.title)).toEqual(['Access', 'Infrastructure', 'Finance', 'AI', 'Workspace']);
    expect(new Set(HELP.map((x) => x.id)).size).toBe(HELP.length);
    for (const x of HELP) {
      expect(x.title, x.id).toBeTruthy();
      expect(x.body.length, x.id).toBeGreaterThan(0);
      expect(x.links.length, `${x.id}: a section links to its page`).toBeGreaterThan(0);
    }
    // only the dashboard's own views; a Settings address names a group and an item of the sidebar (SETTINGS)
    const VIEWS = ['inbox', 'tasks', 'connections', 'knowledge', 'settings', 'connection', 'connect', 'help'];
    for (const a of ADDRESSES) {
      expect(a, a).toMatch(/^#[a-z]/);
      const [view, g, it2] = pathOf(a).split('/');
      expect(VIEWS, a).toContain(view);
      if (view === 'settings' && g) {
        const group = new RegExp(`\\{ id: '${g}', label: '[^']+', intro: [\\s\\S]*?\\] \\},`).exec(HTML);
        expect(group, `${a}: no Settings group ${g}`).not.toBeNull();
        if (it2) expect(group![0], `${a}: no item ${it2} in ${g}`).toContain(`{ id: '${it2}',`);
      }
    }
    // no internal names in what is shown to every install
    expect(JSON.stringify(HELP)).not.toMatch(/hypersurgery\.dev\/dop/i);
  });
});

describe.runIf(!!PW)('Help in a browser', () => {
  it('the menu opens it, every section draws, every link opens its page, search, deep link, "?", 1440 and 390 px, three themes', async () => {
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

      // the person's menu: Help, with its icon, before Sign out; a click opens #help
      await page.click('[data-user-menu] .um-btn');
      expect(await page.$$eval('[data-user-panel] [role^=menuitem]', (xs) => xs.map((x) => x.textContent))).toEqual(['Haze', 'Dusk', 'Day', 'System', 'Appearance…', 'My sign-ins', 'Devices & sessions', 'Help', 'Sign out']);
      expect(await page.locator('[data-user-help] svg').count()).toBe(1);
      await page.hover('[data-user-help]');
      await shot(page, 'help-menu-1440-haze');
      await page.click('[data-user-help]');
      await page.waitForURL(/#help$/);
      await page.waitForSelector('[data-help] [data-help-section]');
      expect(await page.isVisible('[data-user-panel]')).toBe(false);
      expect(await page.textContent('main h1')).toBe('Help');

      // every section of the data block, in its order, with its text and its links; the contents list has each
      expect(await page.$$eval('[data-help-section]', (xs) => xs.map((x) => x.getAttribute('data-help-section')))).toEqual(HELP.map((x) => x.id));
      expect(await page.$$eval('[data-help-toc]', (xs) => xs.map((x) => x.getAttribute('data-help-toc')))).toEqual(HELP.map((x) => x.id));
      for (const x of HELP) {
        const sec = page.locator(`[data-help-section="${x.id}"]`);
        expect(await sec.locator('h2').textContent(), x.id).toContain(x.title);
        expect((await sec.locator('p, li').count()), x.id).toBeGreaterThanOrEqual(x.body.length);
        expect(await sec.locator('[data-help-go] a').count(), x.id).toBe(x.links.length);
      }
      // markup is drawn as nodes: no stars or back quotes left in the text
      expect(await page.$$eval('[data-help-section]', (xs) => xs.filter((x) => /\*\*|`/.test(x.textContent || '')).map((x) => x.getAttribute('data-help-section')))).toEqual([]);
      const drawn = await page.$$eval('[data-help] [data-help-link]', (xs) => [...new Set(xs.map((x) => x.getAttribute('href')))]);
      expect(drawn.sort()).toEqual([...ADDRESSES].sort());

      // the search on the left: only what matches; Escape shows all again; Enter opens the first
      await page.fill('[data-help-search]', 'podman');
      expect(await page.$$eval('[data-help-section]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-help-section')))).toEqual(['cli']);
      expect(await page.$$eval('[data-help-toc]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-help-toc')))).toEqual(['cli']);
      await page.fill('[data-help-search]', 'zzzz');
      expect(await page.isVisible('[data-help-none]')).toBe(true);
      await page.keyboard.press('Escape');
      expect(await page.locator('[data-help-section]:not([hidden])').count()).toBe(HELP.length);
      await page.fill('[data-help-search]', 'tiers');
      expect(await page.$$eval('[data-help-section]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-help-section')))).toEqual(['access']);
      await page.keyboard.press('Enter');
      await page.waitForURL(/#help\/access$/);
      await page.fill('[data-help-search]', '');

      // a deep link: that section at the top, marked in the contents
      // a click in the contents brings its section to the top
      await page.click('[data-help-toc=ai]');
      await page.waitForSelector('[data-help-toc=ai][aria-current=location]');
      // just under the top bar, not hidden behind it
      const under = async (p: Page, id: string) => { const bar = (await p.locator('.top').boundingBox())!; return Math.round((await p.locator(`#help-${id}`).boundingBox())!.y - (bar.y + bar.height)); };
      await expect.poll(() => under(page, 'ai')).toBeGreaterThanOrEqual(0);
      await expect.poll(() => under(page, 'ai')).toBeLessThan(40);
      // a deep link opened in a new tab: that section at the top, marked in the contents
      const tab = await ctx.newPage();
      tab.on('pageerror', (e) => errors.push(e.message));
      await tab.goto(`${w.url}/#help/workspace`);
      await tab.waitForSelector('[data-help-toc=workspace][aria-current=location]');
      await expect.poll(() => under(tab, 'workspace')).toBeGreaterThanOrEqual(0);
      await expect.poll(() => under(tab, 'workspace')).toBeLessThan(40);
      await tab.close();

      // "?" from another page (not while typing)
      await page.goto(`${w.url}/#settings/access`);
      await page.waitForSelector('[data-set-intro=access]');
      await page.focus('[data-settings-search]');
      await page.keyboard.type('?');
      expect(page.url()).toMatch(/#settings\/access$/);
      await page.fill('[data-settings-search]', '');
      // the Settings search also finds help
      await page.fill('[data-settings-search]', 'podman');
      await page.waitForSelector('[data-set-help-hit=cli]');
      await page.fill('[data-settings-search]', '');
      expect(await page.isVisible('[data-set-help]')).toBe(false);
      await page.locator('body').focus();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('?');
      await page.waitForURL(/#help$/);
      await page.waitForSelector('[data-help-section]');

      // every address a section links to opens its page: not sent to another one, no error on it
      for (const a of ADDRESSES) {
        await page.goto(`${w.url}/#help`);
        await page.waitForSelector('[data-help-section]');
        await page.evaluate((to) => { location.hash = to; }, a);
        await page.waitForSelector('[data-help]', { state: 'detached' });
        await page.waitForSelector('main > *');
        await page.waitForTimeout(400);
        const now = pathOf(await page.evaluate(() => location.hash));
        expect(now === pathOf(a) || now.startsWith(`${pathOf(a)}/`), `${a} landed on #${now}`).toBe(true);
        expect(await page.locator('main > .kill').count(), `${a}: an error on the page`).toBe(0);
      }

      // 1440 and 390 px, Haze, Dusk and Day: contrast, one column on the phone, nothing sideways
      const found: string[] = [];
      for (const theme of ['haze', 'dark', 'light']) {
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: width > 400 ? 900 : 844 });
          await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.dataset.theme = t; }, theme);
          await page.goto(`${w.url}/#help`);
          await page.waitForSelector('[data-help-section]');
          await page.evaluate(() => scrollTo(0, 0));
          await page.waitForTimeout(150);
          found.push(...(await contrastIssues(page)).map((x) => `${theme} ${width}: ${x}`));
          if (width === 390) {
            expect(await page.evaluate(() => document.documentElement.scrollWidth), theme).toBeLessThanOrEqual(390);
            const side = (await page.locator('[data-help-side]').boundingBox())!, main = (await page.locator('.hlp-main').boundingBox())!;
            expect(main.y, 'one column: the text under the contents').toBeGreaterThanOrEqual(side.y + side.height - 1);
          } else {
            const side = (await page.locator('[data-help-side]').boundingBox())!, main = (await page.locator('.hlp-main').boundingBox())!;
            expect(main.x, 'two columns: the contents on the left').toBeGreaterThan(side.x + side.width);
          }
          await page.mouse.move(width - 5, 5);
          if (theme === 'haze') await shot(page, `help-${width}-haze`);
          // the sections further down too
          for (const id of ['access', 'keys', 'data']) {
            await page.locator(`#help-${id}`).scrollIntoViewIfNeeded();
            found.push(...(await contrastIssues(page, `#help-${id}`)).map((x) => `${theme} ${width} ${id}: ${x}`));
          }
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.click('[data-user-menu] .um-btn');
        const mb = (await page.locator('[data-user-panel]').boundingBox())!;
        expect(mb.x + mb.width).toBeLessThanOrEqual(390);
        found.push(...(await contrastIssues(page, '[data-user-panel]')).map((x) => `${theme} menu: ${x}`));
        await page.keyboard.press('Escape');
      }
      expect([...new Set(found)]).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
