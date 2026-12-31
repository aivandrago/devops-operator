/**
 * Previews of Connections before and after the two tabs, Connected and Add (prototype A, owner 2026-12-30): the
 * addresses of today's five views and a system's page, in the same profile (agent-tools-world.ts plus the live shape:
 * a stored connection github and the Credential github that signs in with it), Haze at 1440 and 390. After the change
 * an old address shows the place it lands on. Runs only with DOP_PLAYWRIGHT=<path to playwright-core> and
 * DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files (before-, after-).
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PREFIX = process.env.DOP_SHOT_PREFIX ?? '';
// a Gitea token whose stored value is missing (a failing system first) and an intake with three repositories, one a
// knowledge base
const GITEA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea
  labels: [dop]
  coordinator: boss
  repositories:
    - { repository: acme/ops, as: gitea-ops }
    - { repository: acme/web, roles: [tickets, knowledge] }
    - { repository: acme/handbook, roles: [knowledge-base, skills] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea
  tools:
    - { name: pulls, tier: R }
    - { name: comment, tier: W0 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: boss, workspace: acme }
spec:
  role: coordinator
  model: sonnet-exec
  instructions: |
    Route the work.
    Never change anything.
`;
const PAGES: [string, string][] = [
  ['connections', '#connections'], ['github', '#connections/github'], ['sign-ins', '#connections/sign-ins'], ['reads', '#connections/reads'],
  ['repositories', '#connections/repositories'], ['found', '#connections/found'], ['connect', '#connect'], ['connect-github', '#connect/github'],
  ['pollers', '#connections/reads/pollers'], ['gitea-open', '#connections?open=gitea'], ['audit', '#connections/audit'],
];

describe.runIf(!!PW && !!SHOTS)('Connections A: previews before and after', () => {
  it('the views of Connections at Haze 1440 and 390', async () => {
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
  }, 240_000);
});
