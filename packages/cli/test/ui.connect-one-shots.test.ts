/**
 * Previews of Connect a system (owner 2026-12-29): the page every system is connected from, in the same profile as the Connect tests (agent-tools-world.ts
 * plus a stored Jenkins connection and the GitHub one), Haze and Dusk at 1440 and 390; the page with a search typed;
 * the old Something else address. Runs only with DOP_PLAYWRIGHT=<path to playwright-core> and DOP_SHOTS=<dir>;
 * DOP_SHOT_PREFIX names the files (before-, after-).
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PREFIX = process.env.DOP_SHOT_PREFIX ?? '';

describe.runIf(!!PW && !!SHOTS)('Connect a system: previews', () => {
  it('one page of every system at Haze and Dusk, 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld();
    const b = await chromium.launch();
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const post = (path: string, data: unknown) => ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } });
      expect((await post('/api/connections/save', { name: 'ci-jenkins', provider: 'jenkins', fields: { url: 'https://jenkins.example.com', user: 'dop', token: 'not-a-real-token' } })).status()).toBe(200);
      const page = await ctx.newPage();
      await page.goto(`${w.url}/#settings`);
      for (const theme of ['haze', 'dark'] as const) {
        // the look is kept on the server too (it wins on a reload): both
        await ctx.request.put(`${w.url}/api/me/prefs`, { data: { global: { theme } }, headers: { 'X-DOP': '1' } });
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.reload();
        await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme);
        const skin = theme === 'dark' ? 'dusk' : 'haze';
        for (const [width, height] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width, height });
          for (const [name, hash] of [['connect', '#connections/add'], ['connect-other', '#connections/add/other']] as const) {
            await page.goto(`${w.url}/#inbox`);
            await page.goto(`${w.url}/${hash}`);
            await page.waitForSelector('[data-connect-systems], [data-connect-other-page]');
            await page.waitForTimeout(1200);
            await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
            await page.screenshot({ path: join(SHOTS!, `${PREFIX}${name}-${width}-${skin}.png`), fullPage: true });
          }
          // a search typed: only what matches, by name or by what it is
          await page.goto(`${w.url}/#connections/add`);
          await page.waitForSelector('[data-connect-systems]');
          if (await page.locator('[data-connect-search]').count()) {
            await page.fill('[data-connect-search]', 'postgres');
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(SHOTS!, `${PREFIX}connect-search-${width}-${skin}.png`), fullPage: true });
          }
        }
      }
    } finally { await b.close(); await w.stop(); }
  }, 240_000);
});
