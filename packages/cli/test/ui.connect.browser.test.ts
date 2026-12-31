/**
 * Connect a system (owner 2026-12-28), in a real browser against a real serve with its own profile (agent-tools-world.ts
 * plus a second server on the same GitHub App, no example resources): the flow makes the ToolServer and an agent's
 * grant in ONE save, and since the grant gives more it is ONE proposal for the whole bundle; approving it makes every
 * part. Connections groups what exists into one card per system; Remove asks what and keeps a credential
 * something else still uses; the old Tools and Connections addresses follow; the chat's «подключи github» is a
 * card that opens the flow. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the
 * previews (Haze 1440 and 390) named connect-*.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

const EXTRA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gh-extra, workspace: acme }
spec:
  type: cli
  image: dop-toolbox
  credential: gh-app
  egress: [github.com]
  tools:
    - { name: releases, match: "gh release list *", tier: R }
`;

describe.runIf(!!PW)('Connect a system', () => {
  it('one save, one proposal for the bundle, cards grouped by sign-in, Remove keeps a shared credential, Tools in AI, the chat card', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld(EXTRA, { toolGrants: 'propose' });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const get = async (path: string) => (await ctx.request.get(`${w.url}${path}`)).json();
      const post = (path: string, data: unknown) => ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } });
      const proposals = async () => (await get('/api/config/proposals')) as { id: number; kind: string; name: string; bundle?: { kind: string; name: string; isNew: boolean }[] }[];
      const level = async (agent: string, server: string) => ((await get(`/api/agents/${agent}/tools`)) as { rows: { server: string; level: string }[] }).rows.find((r) => r.server === server)?.level;
      const has = async (kind: string, name: string) => ((await get('/api/config/resources')) as { kind: string; name: string; deleted?: boolean }[]).some((r) => r.kind === kind && r.name === name && !r.deleted);
      const shot = async (name: string) => {
        if (!SHOTS) return;
        await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
        await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
      };
      if (SHOTS) { await page.goto(`${w.url}/#settings`); await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); }

      // existing resources are grouped into one row per system (Connections → Connected), each sign-in with Edit
      await page.goto(`${w.url}/#connections`);
      await page.waitForSelector('[data-cn-row="github"]');
      expect(await page.locator('[data-cn-row="github"] [data-cn-tag="Tools"]').count()).toBe(1);
      await page.goto(`${w.url}/#connections?open=github`);
      await page.waitForSelector('[data-connection="gh-app"]');
      expect(await page.getAttribute('[data-connection="gh-app"] [data-connection-edit]', 'href')).toBe('#connections/add/github?credential=gh-app');
      await page.goto(`${w.url}/#connections/github/advanced`);
      await page.waitForSelector('[data-connection-raw]');
      expect(await page.$$eval('[data-connection-raw]', (xs) => xs.map((x) => x.getAttribute('data-connection-raw')))).toEqual(['Credential/gh-app', 'ToolServer/gh-tools', 'ToolServer/gh-extra', 'ToolServer/gh-mcp']);
      await shot('connect-cards-1440-haze');

      // the flow: pick the system, its sign-in, what dop does with it; the plan says what one save makes
      await page.goto(`${w.url}/#connections/add`);
      await page.waitForSelector('[data-connect-system="github"]');
      for (const id of ['github', 'gitlab', 'gitea', 'kubernetes', 'ssh', 'aws', 'jira', 'slack', 'alertmanager', 'prometheus']) expect(await page.locator(`[data-connect-system="${id}"]`).count()).toBe(1);
      await shot('connect-pick-1440-haze');
      await page.click('[data-connect-system="prometheus"]');
      await page.waitForSelector('[data-connect-signin="none"]:checked');
      await page.fill('[data-connect-step=uses] [data-connect-input="prometheusHost"]', 'prom.acme.test');
      await page.fill('[data-connect-step=uses] [data-connect-input="alertmanagerHost"]', 'am.acme.test');
      await page.check('[data-connect-agent="fixer"]');
      await page.waitForSelector('[data-connect-part="Agent/fixer"]');
      expect(await page.$$eval('[data-connect-part]', (xs) => xs.map((x) => x.getAttribute('data-connect-part')))).toEqual(['ToolServer/prometheus', 'Agent/fixer']);
      expect(await page.getAttribute('[data-connect-approval]', 'data-connect-approval')).toBe('one');
      // Read + write: the note that writes still wait for approval (Prometheus has no write tools: back to Read)
      expect(await page.isVisible('[data-connect-w1]')).toBe(false);
      await page.click('[data-connect-level=write]');
      expect(await page.isVisible('[data-connect-w1]')).toBe(true);
      await page.click('[data-connect-level=read]');
      await shot('connect-form-1440-haze');
      expect(await proposals()).toEqual([]);
      await page.click('[data-connect-save]');
      await page.waitForSelector('[data-connect-done=proposed]');
      // ONE proposal for the whole bundle: the agent's grant is its head, the new ToolServer comes with it
      const ps = await proposals();
      expect(ps.map((p) => `${p.kind}/${p.name}`)).toEqual(['Agent/fixer']);
      expect(ps[0]!.bundle).toMatchObject([{ kind: 'ToolServer', name: 'prometheus', isNew: true }]);
      expect(await has('ToolServer', 'prometheus')).toBe(false);
      // the Inbox shows it as one change
      await page.goto(`${w.url}/#inbox/config`);
      await page.waitForSelector(`[data-proposal="${ps[0]!.id}"] [data-proposal-bundle="1"]`);
      expect(await page.textContent(`[data-proposal="${ps[0]!.id}"] [data-proposal-bundle]`)).toContain('new ToolServer/prometheus');
      expect((await post(`/api/settings/proposals/${ps[0]!.id}/approve`, {})).status()).toBe(200);
      expect(await has('ToolServer', 'prometheus')).toBe(true);
      expect(await level('fixer', 'prometheus')).toBe('read');

      // Edit a card: the same form, filled from what is there; the plan only changes what differs
      await page.goto(`${w.url}/#connections/add/github?credential=gh-app`);
      await page.waitForSelector('[data-connect-signin="cred:gh-app"]:checked');
      expect(await page.isChecked('[data-connect-agent="reviewer"]')).toBe(true);
      await page.waitForSelector('[data-connect-nothing]');
      await page.check('[data-connect-agent="fixer"]');
      await page.waitForSelector('[data-connect-part="Agent/fixer"]');
      // the plan is drawn again as it is asked for: read it once it has settled
      await expect.poll(() => page.$$eval('[data-connect-part]', (xs) => xs.map((x) => x.getAttribute('data-connect-part')))).toEqual(['Agent/fixer']);

      // Remove asks what: the server and the credential, but the credential is kept while the other server uses it
      await page.goto(`${w.url}/#settings/ai/connections/gh-app`);
      await page.waitForSelector('[data-connection="gh-app"][data-open]');
      expect(new URL(page.url()).hash).toBe('#connections?credential=gh-app');
      await page.click('[data-connection="gh-app"] [data-connection-remove]');
      await page.uncheck('[data-connection="gh-app"] [data-remove-part="ToolServer/gh-extra"]');
      await page.click('[data-connection="gh-app"] [data-remove-go]');
      await expect.poll(() => has('ToolServer', 'gh-tools')).toBe(false);
      expect(await has('Credential', 'gh-app')).toBe(true);
      expect(await has('ToolServer', 'gh-extra')).toBe(true);
      expect(await level('reviewer', 'gh-tools')).toBeUndefined();

      // Tools are part of Connections now; the old addresses follow; every sign-in links to its system
      await page.goto(`${w.url}/#settings/infrastructure/tools`);
      await page.waitForSelector('[data-cn-systems]');
      expect(page.url()).toMatch(/#connections$/);
      await page.goto(`${w.url}/#connections/audit/keys`);
      await page.waitForSelector('[data-cred-connection="gh-app"]');
      expect(await page.getAttribute('[data-cred-connection="gh-app"]', 'href')).toBe('#connections?credential=gh-app');

      // the chat: «подключи github» is a card that opens the flow; it changes nothing itself
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-chatpanel] #chatbox');
      await page.fill('[data-chatpanel] #chatbox', 'подключи github');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('[data-chatpanel] [data-connect-card="github"] [data-connect-card-open]');
      expect(await page.getAttribute('[data-chatpanel] [data-connect-card-open]', 'href')).toBe('#connect/github');
      await page.click('[data-chatpanel] [data-connect-card-open]');
      await page.waitForSelector('[data-connect-title="github"]');

      // a 390 px phone
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#connections/add/prometheus`);
      await page.waitForSelector('[data-connect-plan]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot('connect-form-390-haze');
      await page.goto(`${w.url}/#connections`);
      await page.waitForSelector('[data-cn-systems]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot('connect-cards-390-haze');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
