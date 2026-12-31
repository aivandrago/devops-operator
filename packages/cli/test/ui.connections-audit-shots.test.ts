/**
 * Previews of Connections → Every sign-in (the audit view), before and after its redesign (owner 2026-12-30: the long
 * texts out, one list of sign-ins grouped by kind): All and Stored by dop, Haze and Dusk, at 1440 and 390, in the
 * profile of agent-tools-world.ts plus a stored connection github, the Credential github that signs in with it and a
 * Gitea token whose stored value is missing (a failing row first). Runs only with DOP_PLAYWRIGHT=<path to
 * playwright-core> and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files (before-, after-).
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PREFIX = process.env.DOP_SHOT_PREFIX ?? '';
const GITEA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }
`;

describe.runIf(!!PW && !!SHOTS)('Every sign-in: previews before and after', () => {
  it('All and Stored by dop at Haze and Dusk, 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld(GITEA);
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
      // Dusk is the theme id dark
      for (const [theme, label] of [['haze', 'haze'], ['dark', 'dusk']]) {
        await page.goto(`${w.url}/#settings`);
        // the page's own switch (the person's theme is kept on the server and would win over localStorage alone)
        await page.waitForFunction(() => typeof (window as unknown as { setTheme?: unknown }).setTheme === 'function');
        await page.evaluate((t) => (window as unknown as { setTheme: (v: string) => void }).setTheme(t), theme);
        await page.waitForTimeout(600);
        expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
        for (const [width, height] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width, height });
          for (const [name, hash] of [['audit', '#connections/audit'], ['audit-stored', '#connections/audit/stored']]) {
            await page.goto(`${w.url}/${hash}`);
            await page.waitForSelector('[data-cred-filters]');
            await page.waitForTimeout(1200);
            await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
            if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth), `${name} ${label}`).toBeLessThanOrEqual(392);
            await page.screenshot({ path: join(SHOTS!, `${PREFIX}${label}-${name}-${width}.png`), fullPage: true });
          }
        }
      }
    } finally { await b.close(); await w.stop(); }
  }, 240_000);
});
