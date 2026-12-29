/**
 * Every list on the dashboard is the page's own dropdown (owner 2026-12-27): no
 * native <select> or <datalist> on the pages, one dd() for all of them (a select made with h() becomes one), ticks,
 * rounds, numbers, dates and colours drawn by the page. Opened by mouse and by keyboard at 1440 and 390 px in Haze,
 * Dusk and Day, with reduced motion too: WAI-ARIA combobox/listbox, arrows, Home/End, typeahead, Enter, Escape, Tab,
 * search over 8 options, groups, several values as chips, flips up near the bottom, a sheet on a phone, text contrast
 * 4.5:1 or more in every state and theme.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes screenshots (dop-select/).
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { ddPick, ddValue } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS ? join(process.env.DOP_SHOTS, 'dop-select') : undefined;
type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-select-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}

const THEMES = [['haze', 'Haze'], ['dark', 'Dusk'], ['light', 'Day']] as const;

/**
 * A lab on top of the page, made with the page's own helpers: a long grouped list (search), a short one (typeahead),
 * several values (chips), a select made with h() (with an optgroup), a field with suggestions (a datalist), the ticks
 * and inputs, and a list at the bottom of the screen (it must open upwards).
 */
async function lab(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as Record<string, (...a: unknown[]) => HTMLElement>;
    const h = w.h!, dd = w.dd!;
    document.getElementById('ddlab')?.remove();
    const teams = ['payments', 'platform', 'search', 'data'];
    const long = dd({ ariaLabel: 'Repository', attrs: { 'data-lab': 'long' }, value: 'acme/billing',
      options: ['billing', 'ledger', 'invoices', 'checkout', 'infra', 'terraform', 'gateway', 'search-api', 'indexer', 'warehouse', 'etl', 'dashboards'].map((r, i) => ({ value: `acme/${r}`, label: `acme/${r}`, hint: i % 3 ? undefined : 'its service', group: teams[Math.floor(i / 3)] })) });
    const short = dd({ ariaLabel: 'Autonomy', attrs: { 'data-lab': 'short' }, value: 'dry-run',
      options: [{ value: 'dry-run', label: 'dry-run', hint: 'plans only' }, { value: 'read-only', label: 'read-only', hint: 'reads, changes nothing' }, { value: 'auto', label: 'auto', hint: 'small changes by itself' }, { value: 'off', label: 'off', disabled: true }] });
    const multi = dd({ ariaLabel: 'Tools that come with it', multiple: true, attrs: { 'data-lab': 'multi' }, value: ['kubectl', 'aws-cli'], placeholder: 'None',
      options: ['kubectl', 'aws-cli', 'terraform-cli', 'helm', 'gcloud'].map((x) => ({ value: x, label: x })) });
    const sel = h('select', { 'aria-label': 'Window', 'data-lab': 'native' },
      h('option', { value: '7' }, 'last 7 days'), h('optgroup', { label: 'longer' }, h('option', { value: '30', selected: '' }, 'last 30 days'), h('option', { value: '90' }, 'last 90 days')));
    const sug = [h('input', { type: 'text', 'aria-label': 'Model', 'data-lab': 'suggest', list: 'lab-models', autocomplete: 'off' }),
      h('datalist', { id: 'lab-models' }, ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'].map((x) => h('option', { value: x })))];
    const row = (label: string, el: unknown) => h('label', { class: 'lab-row', style: 'display:flex;flex-direction:column;gap:4px;margin:0 0 12px;font-size:13px' }, h('span', { class: 'muted' }, label), el);
    const ticks = h('div', { style: 'display:flex;gap:14px;flex-wrap:wrap;align-items:center;margin:0 0 12px' },
      h('label', {}, h('input', { type: 'checkbox', 'data-lab': 'cb', checked: '' }), ' ticked'), h('label', {}, h('input', { type: 'checkbox' }), ' not'),
      h('label', {}, h('input', { type: 'radio', name: 'lab-r', 'data-lab': 'radio', checked: '' }), ' one'), h('label', {}, h('input', { type: 'radio', name: 'lab-r' }), ' two'),
      h('input', { type: 'number', value: '3', 'aria-label': 'Per day', style: 'width:80px', 'data-lab': 'num' }), h('input', { type: 'date', value: '2026-12-27', 'aria-label': 'Day', 'data-lab': 'date' }),
      h('input', { type: 'color', value: '#0c8599', 'aria-label': 'Colour', 'data-lab': 'color' }));
    const bottom = dd({ ariaLabel: 'Near the bottom', attrs: { 'data-lab': 'bottom' }, options: ['one', 'two', 'three', 'four', 'five', 'six'] });
    const box = h('div', { id: 'ddlab', style: 'position:fixed;inset:0;z-index:50;overflow:auto;background:var(--bg);color:var(--ink);padding:20px' },
      h('section', { class: 'card', style: 'max-width:560px;margin:0 auto' }, h('h2', {}, 'Lists, ticks and fields'),
        row('Repository (12, grouped, search)', long), row('Autonomy (hints, one disabled)', short), row('Tools (several values)', multi), row('Window (a select made with h())', sel), row('Model (suggestions)', sug), ticks),
      h('div', { style: 'position:fixed;left:20px;bottom:12px' }, bottom));
    document.body.append(box);
  });
  await page.waitForSelector('#ddlab [data-lab=long] .dd-btn');
}

/** Contrast of each text against what is drawn under it (WCAG 2), for the open list's options in every state. */
const contrasts = (page: Page, sel: string) => page.evaluate((sel) => {
  const cv = document.createElement('canvas').getContext('2d')!;
  const rgba = (c: string) => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = '#000'; cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); const d = cv.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!]; };
  function parseAlpha(c: string) { const m = /rgba?\([^)]*,\s*([\d.]+)\)$/.exec(c) || /\/\s*([\d.]+)\)$/.exec(c); return m ? Number(m[1]) : 1; }
  const bgOf = (e: Element | null): number[] => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; if (parseAlpha(b) > 0.5) return rgba(b); } return rgba(getComputedStyle(document.documentElement).backgroundColor); };
  const lum = ([r, g, b]: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!); };
  const ratio = (a: number[], b: number[]) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const out: { what: string; r: number }[] = [];
  const add = (what: string, e: Element | null) => { if (e) out.push({ what, r: Math.round(ratio(rgba(getComputedStyle(e).color), bgOf(e)) * 100) / 100 }); };
  const host = document.querySelector(sel)!;
  add('button', host.querySelector('.dd-v'));
  const pop = document.querySelector('.dd-pop')!;
  add('option', pop.querySelector('.dd-o:not(.act):not([aria-selected=true]) .dd-l'));
  add('active option', pop.querySelector('.dd-o.act .dd-l'));
  add('selected option', pop.querySelector('.dd-o[aria-selected=true] .dd-l'));
  add('hint', pop.querySelector('.dd-o:not(.act) .dd-h'));
  add('group', pop.querySelector('.dd-g'));
  add('search', pop.querySelector('.dd-s input'));
  return out;
}, sel);

describe.runIf(!!PW)('the page\'s own lists, ticks and fields (dd) in a browser', () => {
  it('ui files: no native select or datalist on the pages; dd by mouse and keyboard at 1440 and 390 in Haze, Dusk and Day, reduced motion; contrast', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      for (const [width, height] of [[1440, 960], [390, 844]] as const) {
        for (const [theme, name] of THEMES) {
          const reduce = theme === 'light'; // one theme with reduced motion at each width; the others animate
          const page = await b.newPage({ viewport: { width, height }, reducedMotion: reduce ? 'reduce' : 'no-preference' });
          page.on('pageerror', (e) => errors.push(e.message));
          await signIn(page, w);
          // the theme of this round (set on the page itself: the person's saved look would win over localStorage)
          const look = () => page.evaluate((t) => { document.documentElement.dataset.theme = t; return document.documentElement.dataset.theme; }, theme);
          // the opening animation ends before a measure or a picture
          const settled = () => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
          const shot = async (what: string) => { await settled(); if (SHOTS) await page.screenshot({ path: join(SHOTS, `${what}-${name.toLowerCase()}-${width}${reduce ? '-reduced' : ''}.png`) }); };

          // real pages: not one native list (a select or a datalist field) is left
          if (width === 1440 && theme === 'haze') {
            for (const hash of ['#settings/knowledge', '#settings/ai/agents', '#inbox', '#settings/ai', '#settings/access']) {
              await page.goto(`${w.url}/${hash}`);
              await page.waitForFunction(() => (document.querySelector('main')?.querySelectorAll('*').length ?? 0) > 5, null, { timeout: 15_000 });
              await page.waitForTimeout(600);
              expect(await page.evaluate(() => document.querySelectorAll('select, input[list]').length), hash).toBe(0);
            }
          }

          // a real one: Settings → Knowledge, the wait before applying, by mouse
          await page.goto(`${w.url}/#settings/knowledge`);
          await page.waitForSelector('[data-pol=delayMinutes] .dd-btn');
          expect(await page.getAttribute('[data-pol=delayMinutes] .dd-btn', 'aria-label')).toBe('Wait before applying');
          await ddPick(page, '[data-pol=delayMinutes]', '120');
          expect(await ddValue(page, '[data-pol=delayMinutes]')).toBe('120');
          expect(await page.$eval('[data-pol=delayMinutes] input[type=hidden]', (e) => (e as HTMLInputElement).name)).toBe('delayMinutes');

          await lab(page);
          expect(await look()).toBe(theme);
          await shot('closed');

          // ---- mouse: the long list opens with its search box, groups, the value ticked; a pick closes it
          const long = '#ddlab [data-lab=long]';
          await page.click(`${long} .dd-btn`);
          await page.waitForSelector('.dd-pop [role=listbox]');
          const aria = await page.evaluate((s) => {
            const btn = document.querySelector(`${s} .dd-btn`)!;
            const list = document.getElementById(btn.getAttribute('aria-controls')!)!;
            return { role: btn.getAttribute('role'), popup: btn.getAttribute('aria-haspopup'), expanded: btn.getAttribute('aria-expanded'), list: list.getAttribute('role'), label: list.getAttribute('aria-label'),
              groups: list.querySelectorAll('[role=group]').length, options: list.querySelectorAll('[role=option]').length, selected: [...list.querySelectorAll('[aria-selected=true]')].map((e) => e.getAttribute('data-value')),
              search: !!document.querySelector('.dd-pop [data-dd-search]') };
          }, long);
          expect(aria).toMatchObject({ role: 'combobox', popup: 'listbox', expanded: 'true', list: 'listbox', label: 'Repository', groups: 4, options: 12, selected: ['acme/billing'], search: true });
          const sheet = await page.$eval('.dd-pop', (e) => e.classList.contains('sheet'));
          expect(sheet).toBe(width <= 600);
          const anim = await page.$eval('.dd-pop', (e) => getComputedStyle(e).animationName);
          expect(anim).toBe(reduce ? 'none' : sheet ? 'ddSheet' : 'ddIn');
          // the chevron turns while it is open (no turning animation with reduced motion)
          const chev = await page.$eval(`${long} .dd-btn > svg`, (e) => ({ t: getComputedStyle(e).transform, d: getComputedStyle(e).transitionDuration }));
          expect(chev.t).not.toBe('none');
          if (reduce) expect(chev.d).toBe('0s');
          for (const c of await contrasts(page, long)) expect(c.r, `${name} ${width}: ${c.what}`).toBeGreaterThanOrEqual(4.5);
          await page.hover('.dd-pop [role=option][data-value="acme/ledger"]');
          await shot('open-long');
          if (width > 600) {
            await page.fill('.dd-pop [data-dd-search]', 'search');
            expect(await page.$$eval('.dd-pop [role=option]', (els) => els.map((e) => e.getAttribute('data-value')))).toEqual(['acme/search-api']);
            await page.fill('.dd-pop [data-dd-search]', 'zz-nothing');
            await page.waitForSelector('.dd-pop [data-dd-none]');
            await page.fill('.dd-pop [data-dd-search]', '');
          }
          await page.click('.dd-pop [role=option][data-value="acme/gateway"]');
          await page.waitForSelector('.dd-pop', { state: 'detached' });
          expect(await ddValue(page, long)).toBe('acme/gateway');
          expect(await page.getAttribute(`${long} .dd-btn`, 'aria-expanded')).toBe('false');

          // ---- keyboard on the long list: Down opens on the value, type to filter, Down, Enter; Home/End; Escape; Tab
          await page.focus(`${long} .dd-btn`);
          await page.keyboard.press('ArrowDown');
          await page.waitForSelector('.dd-pop');
          const act = () => page.evaluate(() => { const o = document.activeElement?.getAttribute('aria-activedescendant'); return o ? document.getElementById(o)?.getAttribute('data-value') ?? null : null; });
          expect(await act()).toBe('acme/gateway');
          await page.keyboard.press('End');
          expect(await act()).toBe('acme/dashboards');
          await page.keyboard.press('Home');
          expect(await act()).toBe('acme/billing');
          if (width > 600) {
            await page.keyboard.type('ware');
            expect(await act()).toBe('acme/warehouse');
            await page.keyboard.press('Enter');
            expect(await ddValue(page, long)).toBe('acme/warehouse');
            expect(await page.evaluate(() => document.activeElement?.classList.contains('dd-btn'))).toBe(true);
          } else {
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('Enter');
            expect(await ddValue(page, long)).toBe('acme/ledger');
          }
          await page.keyboard.press('Enter');
          await page.waitForSelector('.dd-pop');
          await page.keyboard.press('Escape');
          await page.waitForSelector('.dd-pop', { state: 'detached' });
          expect(await page.evaluate(() => document.activeElement?.classList.contains('dd-btn'))).toBe(true);
          await page.keyboard.press('ArrowUp');
          await page.waitForSelector('.dd-pop');
          await page.keyboard.press('Tab');
          await page.waitForSelector('.dd-pop', { state: 'detached' });

          // ---- the short list: no search; typeahead jumps; a disabled one is skipped; the focus ring
          const short = '#ddlab [data-lab=short]';
          await page.focus(`${short} .dd-btn`);
          const ring = await page.$eval(`${short} .dd-btn`, (e) => getComputedStyle(e).outlineStyle);
          expect(ring).toBe('solid');
          await page.keyboard.press('Enter');
          await page.waitForSelector('.dd-pop');
          expect(await page.$('.dd-pop [data-dd-search]')).toBeNull();
          await page.keyboard.press('r');
          expect(await act()).toBe('read-only');
          await page.keyboard.press('End');
          expect(await act()).toBe('auto'); // "off" is disabled
          for (const c of await contrasts(page, short)) expect(c.r, `${name} ${width}: short ${c.what}`).toBeGreaterThanOrEqual(4.5);
          await shot('open-short');
          await page.keyboard.press('Enter');
          expect(await ddValue(page, short)).toBe('auto');

          // ---- several values: chips; a click turns one on or off and the list stays open; Enter too; Backspace drops the last
          const multi = '#ddlab [data-lab=multi]';
          expect(await page.$$eval(`${multi} [data-dd-chip]`, (els) => els.map((e) => e.textContent))).toEqual(['kubectl', 'aws-cli']);
          await page.click(`${multi} .dd-btn`);
          await page.waitForSelector('.dd-pop [role=listbox][aria-multiselectable=true]');
          await page.click('.dd-pop [role=option][data-value=helm]');
          expect(await page.$('.dd-pop')).not.toBeNull();
          await page.click('.dd-pop [role=option][data-value=kubectl]');
          expect(await ddValue(page, multi)).toBe('aws-cli,helm');
          await shot('open-multi');
          await page.keyboard.press('Home');
          await page.keyboard.press('Enter');
          expect(await ddValue(page, multi)).toBe('kubectl,aws-cli,helm');
          await page.keyboard.press('Escape');
          await page.waitForSelector('.dd-pop', { state: 'detached' });
          await page.keyboard.press('Backspace');
          expect(await page.$$eval(`${multi} [data-dd-chip]`, (els) => els.map((e) => e.textContent))).toEqual(['kubectl', 'aws-cli']);

          // ---- a select made with h() is a dd: its optgroup a group, its selected option the value, change heard
          const native = '#ddlab [data-lab=native]';
          expect(await page.evaluate((s) => { const e = document.querySelector(s)!; return { tag: e.tagName, v: (e as HTMLElement & { value: string }).value, label: e.querySelector('.dd-btn')!.getAttribute('aria-label') }; }, native)).toEqual({ tag: 'SPAN', v: '30', label: 'Window' });
          await page.evaluate((s) => { document.querySelector(s)!.addEventListener('change', (e) => { (window as unknown as { labChanged: string }).labChanged = (e.target as HTMLElement & { value: string }).value; }); }, native);
          await page.click(`${native} .dd-btn`);
          expect(await page.$$eval('.dd-pop .dd-g', (els) => els.map((e) => e.textContent))).toEqual(['longer']);
          await page.click('.dd-pop [role=option][data-value="90"]');
          expect(await page.evaluate(() => (window as unknown as { labChanged: string }).labChanged)).toBe('90');

          // ---- a field with suggestions (was a datalist): typing shows what matches, Down + Enter takes one; free text stays possible
          const sug = '#ddlab [data-lab=suggest]';
          expect(await page.getAttribute(sug, 'list')).toBeNull();
          await page.click(sug);
          await page.keyboard.type('son');
          await page.waitForSelector('.dd-pop[data-dd-suggest] [role=option]');
          expect(await page.getAttribute(sug, 'role')).toBe('combobox');
          expect(await page.getAttribute(sug, 'aria-expanded')).toBe('true');
          expect(await page.$$eval('.dd-pop[data-dd-suggest] [role=option]', (els) => els.map((e) => e.getAttribute('data-value')))).toEqual(['claude-sonnet-5-5']);
          await shot('open-suggest');
          await page.keyboard.press('ArrowDown');
          await page.keyboard.press('Enter');
          expect(await page.inputValue(sug)).toBe('claude-sonnet-5-5');
          expect(await page.$('.dd-pop[data-dd-suggest]')).toBeNull();
          await page.fill(sug, 'local/qwen');
          await page.keyboard.press('Escape');
          expect(await page.inputValue(sug)).toBe('local/qwen');

          // ---- ticks, rounds and fields are the page's: no browser look, the accent when on
          const own = await page.evaluate(() => {
            const g = (s: string) => getComputedStyle(document.querySelector(s)!);
            return { cb: g('[data-lab=cb]').appearance, radio: g('[data-lab=radio]').appearance, num: g('[data-lab=num]').borderTopStyle, color: g('[data-lab=color]').appearance };
          });
          expect(own).toEqual({ cb: 'none', radio: 'none', num: 'solid', color: 'none' });

          // ---- near the bottom of the screen it opens upwards (a sheet on a phone)
          await page.click('#ddlab [data-lab=bottom] .dd-btn');
          await page.waitForSelector('.dd-pop');
          await settled();
          const pos = await page.evaluate(() => { const p = document.querySelector('.dd-pop')!; const r = p.getBoundingClientRect(); return { up: p.classList.contains('up'), sheet: p.classList.contains('sheet'), top: r.top, bottom: r.bottom, h: innerHeight }; });
          if (width > 600) expect(pos.up).toBe(true); else expect(pos.sheet).toBe(true);
          expect(pos.top).toBeGreaterThanOrEqual(0);
          expect(pos.bottom).toBeLessThanOrEqual(pos.h);
          await shot('open-bottom');
          await page.keyboard.press('Escape');
          await page.close();
        }
      }
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 240_000);
});
