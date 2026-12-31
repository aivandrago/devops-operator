/**
 * Previews of where an external system lives, before and after Connections (owner 2026-12-28): the same addresses in
 * the same profile (agent-tools-world.ts plus the live shape: a stored connection github and the Credential github
 * that signs in with it), Haze at 1440 and 390. An old address shows the page it lands on. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core> and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files (before-, after-).
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PREFIX = process.env.DOP_SHOT_PREFIX ?? '';
const PAGES: [string, string][] = [
  ['sources', '#sources'], ['credentials', '#settings/access/credentials'], ['tools', '#settings/ai/tools'],
  ['connections', '#settings/ai/connections'], ['found', '#sources/discover'], ['connect-github', '#connections/add/github'],
  ['agent-fixer', '#settings/ai/agents/fixer'], ['systems', '#connections'], ['github', '#connections/github'],
];

describe.runIf(!!PW && !!SHOTS)('Connections: previews before and after', () => {
  it('the places of an external system at Haze 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld();
    const b = await chromium.launch();
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const post = (path: string, data: unknown) => ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } });
      expect((await post('/api/connections/save', { name: 'github', provider: 'github', fields: { token: 'github_pat_test_not_real_0123456789' } })).status()).toBe(200);
      const cr = await post('/api/config/save', { doc: { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name: 'github', workspace: 'acme' }, spec: { type: 'github-token', source: { store: 'github' } } }, why: 'previews' });
      const saved = await cr.json() as { status: string; id?: number };
      if (saved.status === 'proposed') await post(`/api/settings/proposals/${saved.id}/approve`, {});
      const page = await ctx.newPage();
      await page.goto(`${w.url}/#settings`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        for (const [name, hash] of PAGES) {
          await page.goto(`${w.url}/${hash}`);
          await page.waitForSelector('main').catch(() => undefined);
          await page.waitForTimeout(1500);
          await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
          await page.screenshot({ path: join(SHOTS!, `${PREFIX}${name}-${width}-haze.png`), fullPage: true });
        }
      }
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
