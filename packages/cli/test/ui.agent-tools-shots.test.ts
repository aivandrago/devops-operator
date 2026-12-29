/**
 * Screenshots of an agent's Tools (its own profile, agent-tools-world.ts): the agent page and the Agents shelf, Haze at
 * 1440 and 390. Before the switches the page had "+ Connect" with a form: it is opened for the picture. Runs only with
 * DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files (before-, after-).
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.runIf(!!PW && !!SHOTS)('agent tools screenshots', () => {
  it('the agent page and the shelf; Haze 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld();
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await page.goto(`${w.url}/#settings/ai/agents`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(`${w.url}/#settings/ai/agents/reviewer`);
        await page.reload();
        await page.waitForSelector('[data-agent-page="reviewer"] ~ [data-blk=access]');
        if (!await page.$('[data-tool-row]')) await page.click('[data-agent-connect-open]');
        await page.waitForTimeout(600);
        await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
        await page.locator('[data-blk=access]').screenshot({ path: join(SHOTS!, `${pre}agent-tools-${width}-haze.png`) });
        await page.goto(`${w.url}/#settings/ai/agents`);
        await page.waitForSelector('[data-agent-shelf] [data-agent-card="reviewer"]');
        await page.waitForTimeout(600);
        await page.screenshot({ path: join(SHOTS!, `${pre}agents-${width}-haze.png`), fullPage: true });
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
