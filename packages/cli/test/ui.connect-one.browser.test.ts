/**
 * Connect a system as one page (owner 2026-12-29): every system is an equal card under its heading, with a drawn mark, one line of what dop does with it and
 * its state; a search narrows the page (Enter opens the one match); a connected card opens its place in Connections and
 * + Another adds a sign-in; a new one opens its form. The old Something else address lands here, its forms keep their
 * addresses. Two columns at 390, the marks readable in Haze and Dusk, keyboard and screen-reader names. A real serve
 * with its own profile (agent-tools-world.ts plus a stored Jenkins connection). Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;

describe.runIf(!!PW)('Connect a system: one page of every system', () => {
  it('headings, marks, states, search, old addresses, keyboard, 390, Haze and Dusk', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => errors.push(e.message));
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const post = (path: string, data: unknown) => ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } });
      expect((await post('/api/connections/save', { name: 'ci-jenkins', provider: 'jenkins', fields: { url: 'https://jenkins.example.com', user: 'dop', token: 'not-a-real-token' } })).status()).toBe(200);
      const visible = () => page.$$eval('[data-connect-card]', (xs) => xs.filter((x) => !(x as HTMLElement).hidden && (x as HTMLElement).offsetParent).map((x) => (x as HTMLElement).dataset.connectCard));

      await page.goto(`${w.url}/#connections/add`);
      await page.waitForSelector('[data-connect-systems] [data-connect-card=github]');
      // one page, the headings in order; no "Something else" step
      expect(await page.$$eval('[data-connect-group] > h2', (xs) => xs.map((x) => x.textContent))).toEqual(['Code & CI', 'Clouds', 'Clusters & servers', 'Tickets & chat', 'Monitoring', 'Databases', 'AI models']);
      expect(await page.locator('[data-connect-other-link], [data-connect-other]').count()).toBe(0);
      const cards = await page.$$eval('[data-connect-card]', (xs) => xs.map((x) => {
        const m = x.querySelector('.cn-pmain')!;
        return { id: (x as HTMLElement).dataset.connectCard!, group: x.closest('[data-connect-group]')!.getAttribute('data-connect-group'), mark: x.querySelector('.cn-mark')!.getAttribute('data-mark'),
          svg: x.querySelectorAll('.cn-mark svg *').length, href: m.getAttribute('href'), label: m.getAttribute('aria-label'), chip: x.querySelector('.cn-chip')!.textContent, another: x.querySelector('[data-connect-another]')?.getAttribute('href') ?? null };
      }));
      const by = (id: string) => cards.find((c) => c.id === id)!;
      for (const id of ['github', 'github-app', 'gitlab', 'bitbucket', 'gitea', 'git', 'jenkins', 'aws', 'azure', 'gcloud', 'kubernetes', 'ssh', 'jira', 'linear', 'slack', 'alertmanager', 'prometheus', 'loki', 'grafana', 'database', 'claude', 'model-endpoint']) expect(by(id), id).toBeTruthy();
      expect([by('aws').group, by('kubernetes').group, by('slack').group, by('loki').group, by('database').group, by('claude').group]).toEqual(['cloud', 'infra', 'tickets', 'monitoring', 'data', 'models']);
      // a drawn mark of its own on every card (none falls back to the plug), a name for screen readers
      expect(cards.filter((c) => !c.svg || c.mark !== c.id).map((c) => c.id)).toEqual([]);
      expect(cards.filter((c) => !/^[^:]+: (connected|needs a look|not set up)/.test(c.label ?? '')).map((c) => c.id)).toEqual([]);
      // connected: its place in Connections and + Another; a new one: its form
      expect(by('github').chip).toMatch(/^(Connected|Needs a look) · \d+$/);
      expect(by('github').href).toBe('#connections?open=github');
      expect(by('github').another).toBe('#connections/add/github');
      expect(by('github').label).toMatch(/^GitHub: (connected, \d+ sign-ins?|needs a look)\./);
      expect(by('jenkins').chip).toMatch(/^(Connected|Needs a look) · 1$/);
      expect(by('jenkins').href).toBe('#connection/ci-jenkins');
      expect(by('jenkins').another).toBe('#connections/add/other/jenkins');
      expect([by('gitea').chip, by('gitea').href, by('gitea').another]).toEqual(['Not set up', '#connections/add/gitea', null]);
      expect([by('azure').chip, by('azure').href]).toEqual(['Not set up', '#connections/add/other/azure']);
      expect(by('git').href).toBe('#connections/add/other/git');

      // the search: by name, by what it is, by a word the card does not show; Escape clears; Enter opens the one match
      await page.fill('[data-connect-search]', 'k8s');
      expect(await visible()).toEqual(['kubernetes']);
      expect(await page.$$eval('[data-connect-group]', (xs) => xs.filter((x) => !(x as HTMLElement).hidden).map((x) => x.getAttribute('data-connect-group')))).toEqual(['infra']);
      expect(await page.textContent('[data-connect-count]')).toBe('1 system match');
      await page.fill('[data-connect-search]', 'zzz-nothing');
      expect(await visible()).toEqual([]);
      expect(await page.isVisible('[data-connect-none]')).toBe(true);
      await page.press('[data-connect-search]', 'Escape');
      expect(await page.inputValue('[data-connect-search]')).toBe('');
      expect((await visible()).length).toBe(cards.length);
      await page.fill('[data-connect-search]', 'postgres');
      expect(await visible()).toEqual(['database']);
      await page.press('[data-connect-search]', 'Enter');
      await page.waitForFunction(() => location.hash === '#connections/add/other/database');
      await page.waitForSelector('#connsave');
      expect(await page.textContent('[data-crumbs]')).toBe('Connections›Add›Database login');
      expect(await page.getAttribute('main .cn-mark', 'data-mark')).toBe('database');

      // a search in the address; the agent a link names rides along to the system's form
      await page.goto(`${w.url}/#connections/add?q=claude&agent=fixer`);
      await page.waitForSelector('[data-connect-card=claude]');
      expect(await visible()).toEqual(['claude']);
      await page.fill('[data-connect-search]', '');
      await page.dispatchEvent('[data-connect-search]', 'input');
      expect(await page.getAttribute('[data-connect-card=gitea] .cn-pmain', 'href')).toBe('#connections/add/gitea?agent=fixer');

      // the keyboard: the search first, then the cards in order. #connect after #connections/add?q=… is another address, so
      // the page is drawn anew (and starts without a focus): until then the search on screen is the one of the page
      // before, so wait for the new one (tagged, the old one, before leaving)
      await page.$eval('[data-connect-search]', (x) => x.setAttribute('data-test-left', ''));
      await page.goto(`${w.url}/#connections/add`);
      await page.waitForSelector('[data-connect-search]:not([data-test-left])');
      await page.focus('[data-connect-search]');
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement!.closest('[data-connect-card]')?.getAttribute('data-connect-card'))).toBe('github');
      expect(await page.getAttribute('.cn-find', 'role')).toBe('search');
      expect(await page.getAttribute('[data-connect-search]', 'aria-label')).toBe('Find a system to connect');
      await page.click('[data-connect-card=gitea]');
      await page.waitForFunction(() => location.hash === '#connections/add/gitea');
      await page.waitForSelector('[data-connect-title=gitea] .cn-mark');

      // the old addresses: Something else is this page, its forms keep their addresses and say where they sit
      await page.goto(`${w.url}/#connections/add/other`);
      await page.waitForFunction(() => location.hash === '#connections/add');
      await page.waitForSelector('[data-connect-systems]');
      await page.goto(`${w.url}/#connection/new/jenkins`);
      await page.waitForFunction(() => location.hash === '#connections/add/other/jenkins');
      await page.waitForSelector('[data-conn-back]');
      expect(await page.textContent('[data-crumbs]')).toBe('Connections›Add›Jenkins');
      expect(await page.getAttribute('[data-conn-back]', 'href')).toBe('#connections/add');

      // the marks are readable on their tiles in Haze and Dusk (3:1 for a graphic); two columns at 390, nothing wider
      // in one evaluate: $$eval finds the marks first and reads them in a second step, and a redraw between the two
      // leaves nodes off the page, whose computed colours are empty (read as black on black: 1:1)
      const contrast = () => page.evaluate(() => {
        const xs = [...document.querySelectorAll('.cn-mark')];
        if (!xs.length) return 0;
        // any colour syntax the browser computes (rgb, color(srgb …), oklch): through a canvas pixel
        const cx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
        const rgb = (c: string) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); return [...cx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        const lum = (c: string) => { const [r, g, bl] = rgb(c).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!; };
        return Math.min(...xs.map((x) => { const cs = getComputedStyle(x); const a = lum(cs.color), z = lum(cs.backgroundColor); return (Math.max(a, z) + 0.05) / (Math.min(a, z) + 0.05); }));
      });
      for (const theme of ['haze', 'dark']) {
        // the look is kept on the server too (it wins on a reload): both
        await ctx.request.put(`${w.url}/api/me/prefs`, { data: { global: { theme } }, headers: { 'X-DOP': '1' } });
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.reload();
        for (const [width, height] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width, height });
          // the Inbox drawn first, so no draw of it is still on its way to land over the Connect page read below
          await page.goto(`${w.url}/#inbox`);
          await page.waitForSelector('.top nav a[href="#inbox"][aria-current=page]', { state: 'attached' });
          await page.goto(`${w.url}/#connections/add`);
          await page.waitForSelector('[data-connect-card=github]');
          expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
          expect(await contrast(), `${theme} ${width}`).toBeGreaterThanOrEqual(3);
          // the layout settles after a resize on a busy machine: wait for the columns, then read them
          await page.waitForFunction((wide) => { const n = getComputedStyle(document.querySelector('.cn-pgrid')!).gridTemplateColumns.split(' ').length; return wide ? n >= 4 : n === 2; }, width !== 390, { timeout: 5000 }).catch(() => undefined);
          const cols = await page.$eval('.cn-pgrid', (g) => getComputedStyle(g).gridTemplateColumns.split(' ').length);
          if (width === 390) expect(cols).toBe(2); else expect(cols).toBeGreaterThanOrEqual(4);
          expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
