/**
 * The profile switcher in the top bar: a dropdown with this profile, every profile with what needs you there, a search
 * from six profiles on, Manage profiles… at the bottom; keyboard (Enter, arrows, Home/End, Esc) and a 390 px phone.
 * Switching keeps the page (the hash). The person is a small circle with a menu: name, modes, Devices, Sign out. The profile list is stubbed with page.route; the rest is a real serve.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;
interface P { name: string; title: string; colour?: string; need?: number }

const FOUR = (here: string): P[] => [
  { name: here, title: 'Hypersurgery', colour: '#2f9e44', need: 2 },
  { name: 'acme-x', title: 'ACME', colour: '#1c7ed6', need: 0 },
  { name: 'shop', title: 'Shop', colour: '#e8590c', need: 5 },
  { name: 'labs', title: 'Labs', colour: '#9c36b5', need: 0 },
];
const MORE = (here: string): P[] => [...FOUR(here), { name: 'north', title: 'North region', colour: '#0c8599' }, { name: 'south', title: 'South region', colour: '#f08c00', need: 1 }, { name: 'data', title: 'Data platform' }];

async function world(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-psw-'));
  const token = 's'.repeat(40);
  Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead', ...env });
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--store-key', join(dir, 'k')], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
  for (const k of Object.keys(env)) delete process.env[k];
  return { url: `http://127.0.0.1:${port}`, token, stop: async () => { ac.abort(); await done; delete process.env.DOP_TOKEN; } };
}

async function open(page: Page, url: string, token: string, list: (here: string) => P[], hash = '') {
  let here = '';
  await page.route('**/api/profiles', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    if (!here) here = ((await (await r.fetch()).json()) as P[])[0]!.name;
    await r.fulfill({ json: list(here) });
  }));
  await page.route('**/w/*/', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>other profile</title><p>other profile</p>' }));
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] [data-profile=shop]', { state: 'attached' });
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };

describe.runIf(!!PW)('profile switcher', () => {
  it('four profiles: the button, the open list with counts, the mouse switch keeps the page, Manage profiles…', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 860 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await open(page, w.url, w.token, FOUR, '#settings/infrastructure/servers');
      const btn = page.locator('[data-profile-switcher] .psw-btn');
      expect(await btn.getAttribute('aria-expanded')).toBe('false');
      expect(await btn.textContent()).toContain('Hypersurgery');
      expect(await page.getAttribute('[data-others-need]', 'data-others-need')).toBe('5');
      expect(await page.isVisible('[data-profile-menu]')).toBe(false);
      await btn.click();
      expect(await btn.getAttribute('aria-expanded')).toBe('true');
      expect(await page.locator('[data-profile-menu] [role=option]').count()).toBe(4);
      // this profile first, then by title
      expect(await page.locator('[data-profile-menu] [role=option] .pt b').allTextContents()).toEqual(['Hypersurgery', 'ACME', 'Labs', 'Shop']);
      expect(await page.textContent('[data-profile=shop] [data-need]')).toBe('5');
      expect(await page.locator('[data-profile=labs] [data-need]').count()).toBe(0);
      expect(await page.locator('[role=option][aria-current=true]').count()).toBe(1);
      expect(await page.locator('[data-profile-search]').count()).toBe(0);
      expect(await page.isVisible('[data-profile-menu] [data-manage-profiles]')).toBe(true);
      await shot(page, 'switcher-open');
      // click outside closes
      // (an empty spot of the page head: the table below would take the click)
      await page.mouse.click(720, 100);
      expect(await page.isVisible('[data-profile-menu]')).toBe(false);
      await btn.click();
      await page.click('[data-profile=shop]');
      await page.waitForURL(/\/w\/shop\/#settings\/infrastructure\/servers$/);
      await page.goBack();
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.click('[data-profile-switcher] .psw-btn');
      await page.click('[data-profile-switcher] [data-manage-profiles]');
      await page.waitForSelector('[data-settings-tab=profiles][aria-current=page]');
      expect(await page.isVisible('[data-profile-menu]')).toBe(false);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 90_000);

  it('keyboard: Enter opens, arrows and Home/End move, Esc closes back to the button, Enter switches', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 860 } });
      await open(page, w.url, w.token, FOUR, '#connections?f=reads');
      const btn = page.locator('[data-profile-switcher] .psw-btn');
      await btn.focus();
      await page.keyboard.press('Enter');
      expect(await btn.getAttribute('aria-expanded')).toBe('true');
      const active = () => page.getAttribute('[role=option].act', 'data-profile');
      expect(await active()).not.toBe('shop');
      await page.keyboard.press('End');
      expect(await active()).toBe('shop');
      await page.keyboard.press('Home');
      expect(await page.textContent('[role=option].act .pt b')).toBe('Hypersurgery');
      await page.keyboard.press('ArrowUp');
      expect(await active()).toBe('shop');
      await page.keyboard.press('Escape');
      expect(await btn.getAttribute('aria-expanded')).toBe('false');
      await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains('psw-btn'))).toBe(true);
      await page.keyboard.press('ArrowDown');
      expect(await btn.getAttribute('aria-expanded')).toBe('true');
      await page.keyboard.press('ArrowDown');
      expect(await active()).toBe('acme-x');
      await page.keyboard.press('Enter');
      await page.waitForURL(/\/w\/acme-x\/#connections\?f=reads$/);
    } finally { await b.close(); await w.stop(); }
  }, 90_000);

  it('seven profiles: a search field filters by title or name; Enter picks the first match', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 860 } });
      await open(page, w.url, w.token, MORE, '#knowledge');
      await page.click('[data-profile-switcher] .psw-btn');
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-profile-search'))).toBe(true);
      expect(await page.locator('[data-profile-menu] [role=option]').count()).toBe(7);
      await page.keyboard.type('region');
      expect(await page.locator('[data-profile-menu] [role=option]').count()).toBe(2);
      await page.keyboard.press('ArrowDown');
      expect(await page.getAttribute('[role=option].act', 'data-profile')).toBe('south');
      await page.fill('[data-profile-search]', 'zzz');
      expect(await page.textContent('[data-profile-menu]')).toContain('No profile matches');
      await page.fill('[data-profile-search]', 'shop');
      await page.keyboard.press('Enter');
      await page.waitForURL(/\/w\/shop\/#knowledge$/);
    } finally { await b.close(); await w.stop(); }
  }, 90_000);

  it('a 390 px phone: a dot and a short name, the open list fits the screen; one profile still opens with Manage', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    try {
      const page = await b.newPage({ viewport: { width: 390, height: 800 } });
      await open(page, w.url, w.token, (here) => [{ ...FOUR(here)[0]!, title: 'Hypersurgery operations' }, ...FOUR(here).slice(1)]);
      expect(await page.isVisible('[data-profile-switcher] .psw-btn .short')).toBe(true);
      expect(await page.isVisible('[data-profile-switcher] .psw-btn .full')).toBe(false);
      expect((await page.textContent('[data-profile-switcher] .psw-btn .short'))!.length).toBeLessThanOrEqual(10);
      // the top right stays one row: profile, live dot, Stop, the person (the theme is in the person's menu)
      const mid = async (q: string) => { const r = (await page.locator(q).boundingBox())!; return Math.round(r.y + r.height / 2); };
      const row = await mid('[data-profile-switcher] .psw-btn');
      for (const q of ['.top [data-kill-open]', '[data-user-menu] .um-btn']) expect(Math.abs((await mid(q)) - row), q).toBeLessThanOrEqual(3);
      expect(await page.evaluate(() => document.querySelector('[data-kill-open]')!.textContent)).toBe('Stop everything');
      await page.click('[data-profile-switcher] .psw-btn');
      const box = (await page.locator('[data-profile-menu]').boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      const wide = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > 391).slice(0, 6).map((e) => `${e.tagName}.${e.className}`).join(' | '));
      expect(await page.evaluate(() => document.documentElement.scrollWidth), wide).toBeLessThanOrEqual(390);
      await shot(page, 'switcher-phone');
      const one = await b.newPage({ viewport: { width: 390, height: 800 } });
      await one.goto(w.url + '/');
      await one.fill('input[aria-label="API token"]', w.token);
      await one.click('button:has-text("Sign in")');
      await one.waitForSelector('[data-profile-switcher] .psw-btn');
      await one.click('[data-profile-switcher] .psw-btn');
      expect(await one.locator('[data-profile-menu] [role=option]').count()).toBe(1);
      expect(await one.isVisible('[data-profile-menu] [data-manage-profiles]')).toBe(true);
    } finally { await b.close(); await w.stop(); }
  }, 90_000);

  it('the top right: no labels; the person is a circle with the initial; its menu has the name, the modes, Devices, Sign out', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world({ DOP_TWO_PERSON: 'false' });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 860 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await open(page, w.url, w.token, FOUR);
      // no always-visible labels: the mode and the name are in the menu only
      expect(await page.isVisible('[data-two-person]')).toBe(false);
      expect(await page.locator('.top .pill').count()).toBe(0);
      // the word is for screen readers only: a 1 px box
      expect((await page.locator('#livetxt').boundingBox())!.width).toBeLessThanOrEqual(1);
      expect(['live', 'offline']).toContain(await page.textContent('#livetxt'));
      const btn = page.locator('[data-user-menu] .um-btn');
      expect(await btn.textContent()).toBe('A');
      // left to right: profile, live dot, Stop everything, the person; no theme button in the bar
      expect(await page.locator('.top button[title=theme]').count()).toBe(0);
      const xs = await Promise.all(['[data-profile-switcher]', '.top .live', '.top [data-kill-open]', '[data-user-menu]'].map(async (q) => (await page.locator(q).boundingBox())!.x));
      expect([...xs].sort((a, b2) => a - b2)).toEqual(xs);
      await btn.focus();
      await page.keyboard.press('Enter');
      expect(await btn.getAttribute('aria-expanded')).toBe('true');
      expect(await page.textContent('[data-user-name]')).toBe('ann');
      await expect.poll(() => page.textContent('[data-user-mode]')).toBe('Anyone approves');
      // it opens on the theme in force (haze, the default); Left/Right move in the switch, Down leaves it: Appearance…, My sign-ins, Devices, Help, Sign out
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-um-theme'))).toBe('haze');
      expect(await page.$$eval('[data-user-panel] [data-um-theme]', (xs) => xs.map((x) => `${x.textContent}:${x.getAttribute('aria-checked')}`))).toEqual(['Haze:true', 'Dusk:false', 'Day:false', 'System:false']);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'user-menu.png') });
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-um-theme'))).toBe('dark');
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-user-appearance'))).toBe(true);
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-user-signins'))).toBe(true);
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-user-devices'))).toBe(true);
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-user-help'))).toBe(true);
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-sign-out'))).toBe(true);
      await page.keyboard.press('Escape');
      expect(await btn.getAttribute('aria-expanded')).toBe('false');
      await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains('um-btn'))).toBe(true);
      await btn.click();
      await page.mouse.click(200, 500);
      expect(await page.isVisible('[data-user-panel]')).toBe(false);
      // Esc closes it with the focus anywhere; opening one menu closes the other
      await btn.click();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Escape');
      expect(await page.isVisible('[data-user-panel]')).toBe(false);
      await btn.click();
      await page.click('[data-profile-switcher] .psw-btn');
      expect(await page.isVisible('[data-user-panel]')).toBe(false);
      expect(await page.isVisible('[data-profile-menu]')).toBe(true);
      await page.mouse.click(200, 500);
      expect(await page.isVisible('[data-profile-menu]')).toBe(false);
      // a press outside while the page is busy (no time for a timer) still closes it at once
      await btn.click();
      await page.evaluate(() => { const t = Date.now(); setTimeout(() => { while (Date.now() - t < 300) { /* busy */ } }, 0); });
      await page.mouse.click(200, 500);
      await expect.poll(() => page.isVisible('[data-user-panel]')).toBe(false);
      await btn.click();
      await page.click('[data-user-devices]');
      await page.waitForURL(/#settings\/access\/people\?devices$/);
      await page.click('[data-user-menu] .um-btn');
      await page.click('[data-sign-out]');
      await page.waitForSelector('input[aria-label="API token"]');
      const r = await page.evaluate(async () => (await fetch('/api/me', { credentials: 'same-origin' })).status);
      expect(r).toBe(401);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 90_000);
});
