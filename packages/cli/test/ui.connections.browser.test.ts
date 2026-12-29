/**
 * Connections (owner 2026-12-28): one menu item for every external
 * system, in a real browser against a real serve with its own profile (agent-tools-world.ts). One card per system; a
 * system's page in tabs (Sign-in, Reads, Tools, Checks, Advanced); exactly one add, + Connect a system, and every other
 * add opens the same flow; the flow offers the sign-in the system has already, also the live shape (a github-token from
 * the stored connection of the same name); the old addresses of Sources, Credentials, Tools and Connections land on
 * their new places; the views All systems, All sign-ins, What dop reads, Found on this machine; Settings search finds
 * it. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the previews (Haze 1440 and 390)
 * named connections-*.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';
import { ddPick } from './dd.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

// a Gitea token with an intake that reads its issues (a system with Reads), beside the GitHub App of the world
const EXTRA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: boss, workspace: acme }
spec:
  role: coordinator
  model: sonnet-exec
  instructions: |
    Route the work.
    Never change anything.
`;

describe.runIf(!!PW)('Connections', () => {
  it('one card per system, its tabs, one add that opens the flow everywhere, the sign-in it has offered first, old addresses, views', async () => {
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
      const shot = async (name: string) => {
        if (!SHOTS) return;
        await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
        await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
      };
      const lands = async (from: string, to: RegExp, sel: string) => {
        await page.goto(`${w.url}/${from}`);
        await page.waitForSelector(sel);
        await expect.poll(() => new URL(page.url()).hash, { message: from }).toMatch(to);
      };
      if (SHOTS) { await page.goto(`${w.url}/#settings`); await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); }

      // the live shape (owner 2026-12-28): a stored connection github and the Credential github that signs in with it
      expect((await post('/api/connections/save', { name: 'github', provider: 'github', fields: { token: 'github_pat_test_not_real_0123456789' } })).status()).toBe(200);
      const cr = await post('/api/config/save', { doc: { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name: 'github', workspace: 'acme' }, spec: { type: 'github-token', source: { store: 'github' } } }, why: 'the live shape' });
      expect(cr.status()).toBe(200);
      const saved = await cr.json() as { status: string; id?: number };
      if (saved.status === 'proposed') expect((await post(`/api/settings/proposals/${saved.id}/approve`, {})).status()).toBe(200);

      // the menu: Connections where Sources was, its failing count with it
      await page.goto(`${w.url}/#connections`);
      await page.waitForSelector('[data-cn-systems]');
      expect(await page.$$eval('.top nav a', (xs) => xs.map((x) => x.getAttribute('href')))).toEqual(['#inbox', '#connections', '#knowledge', '#settings']);
      expect(await page.getAttribute('.top nav a[href="#connections"]', 'class')).toContain('on');
      // one card per system, never two of the same; GitHub has both sign-ins and all three of its tool servers
      const ids = await page.$$eval('[data-cn-card]', (xs) => xs.map((x) => x.getAttribute('data-cn-card')));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain('github');
      expect(await page.textContent('[data-cn-card="github"] [data-cn-line]')).toContain('2 sign-ins');
      expect(await page.textContent('[data-cn-card="github"] [data-cn-line]')).toContain('tools for 1 agent');
      // exactly one add on the page, and it is the flow
      expect(await page.locator('main a.btn[href="#connect"]').count()).toBe(1);
      expect(await page.textContent('[data-cn-head] [data-connect-open]')).toBe('+ Connect a system');
      // the views: All systems is on
      expect(await page.$$eval('[data-cn-view]', (xs) => xs.map((x) => `${x.getAttribute('data-cn-view')}:${x.getAttribute('aria-pressed')}`))).toEqual(['systems:true', 'sign-ins:false', 'reads:false', 'repositories:false', 'found:false']);
      await shot('connections-systems-1440-haze');

      // a system's page, in tabs
      await page.click('[data-cn-card="github"]');
      await page.waitForSelector('[data-cn-system="github"]');
      await page.waitForSelector('[data-cn-tabs]');
      expect(await page.$$eval('[data-cn-tab]', (xs) => xs.map((x) => x.getAttribute('data-cn-tab')))).toEqual(['sign-in', 'reads', 'tools', 'checks', 'advanced']);
      expect(await page.getAttribute('[data-cn-tab="sign-in"]', 'aria-selected')).toBe('true');
      // Sign-in: every sign-in of it, how it gets its value, Test, Rotate, Edit, Remove
      expect(await page.$$eval('[data-cn-signin]', (xs) => xs.map((x) => x.getAttribute('data-cn-signin')).sort())).toEqual(['gh-app', 'github']);
      expect(await page.textContent('[data-cn-signin="github"] [data-cn-type]')).toContain('stored token');
      expect(await page.textContent('[data-cn-signin="gh-app"] [data-cn-type]')).toContain('an app');
      expect(await page.getAttribute('[data-cn-signin="github"] [data-cn-rotate]', 'href')).toBe('#connection/github');
      expect(await page.locator('[data-cn-signin="github"] button[data-connection-test]').count()).toBe(1);
      expect(await page.getAttribute('[data-cn-signin="gh-app"] [data-connection-edit]', 'href')).toBe('#connect/github?credential=gh-app');
      await shot('connections-github-signin-1440-haze');
      // Tools: each server, each agent at its level; a switch is the agent's Tools switch (more access: a proposal)
      await page.click('[data-cn-tab="tools"]');
      await page.waitForSelector('[data-cn-panel="tools"] [data-cn-tool="gh-tools"]');
      expect(await page.getAttribute('[data-cn-tool-agent="gh-tools/reviewer"]', 'data-level')).toBe('read');
      expect(await page.getAttribute('[data-cn-tool-agent="gh-tools/fixer"]', 'data-level')).toBe('off');
      expect(await page.locator('[data-cn-tool-agent="gh-tools/helper"]').count()).toBe(1);
      await shot('connections-github-tools-1440-haze');
      await page.click('[data-cn-tool-agent="gh-tools/fixer"] [data-cn-level="read"]');
      await expect.poll(async () => ((await get('/api/config/proposals')) as { kind: string; name: string }[]).map((p) => `${p.kind}/${p.name}`)).toContain('Agent/fixer');
      // Taking away is at once
      await page.waitForSelector('[data-cn-tool-agent="gh-tools/reviewer"] [data-cn-level="off"]:not([disabled])');
      await page.click('[data-cn-tool-agent="gh-tools/reviewer"] [data-cn-level="off"]');
      // reviewer's last GitHub tool: Off asks once
      await page.click('[data-tool-off-yes="reviewer/gh-tools"]');
      await expect.poll(async () => ((await get('/api/agents/reviewer/tools')) as { rows: { server: string; level: string }[] }).rows.find((r) => r.server === 'gh-tools')?.level).toBe('off');
      // Checks: each sign-in with its history; Advanced: every part in its own editor
      await page.click('[data-cn-tab="checks"]');
      await page.waitForSelector('[data-cn-panel="checks"] [data-cn-check="github"]');
      expect(await page.locator('[data-cn-check="gh-app"]').count()).toBe(1);
      await page.click('[data-cn-tab="advanced"]');
      await page.waitForSelector('[data-cn-panel="advanced"] [data-connection-raw]');
      const raw = await page.$$eval('[data-connection-raw]', (xs) => xs.map((x) => x.getAttribute('data-connection-raw')));
      for (const r of ['Credential/gh-app', 'Credential/github', 'ToolServer/gh-tools', 'ToolServer/gh-mcp', 'connection/github']) expect(raw).toContain(r);
      expect(await page.getAttribute('[data-connection-raw="Credential/github"]', 'href')).toBe('#config/Credential/github');
      // Reads: nothing from GitHub, and the way to read from a system that reads
      await page.click('[data-cn-tab="reads"]');
      await page.waitForSelector('[data-cn-panel="reads"] [data-cn-reads="0"]');

      // the flow offers what the system has first; the live github-token from the stored connection is among them
      await page.goto(`${w.url}/#connect/github`);
      await page.waitForSelector('[data-connect-step=signin] [data-connect-existing]');
      expect((await page.getAttribute('[data-connect-existing]', 'data-connect-existing'))!.split(',').sort()).toEqual(['gh-app', 'github']);
      const say = await page.textContent('[data-connect-existing]');
      expect(say).toContain('You already have 2 GitHub sign-ins');
      expect(say).toContain('github (token)');
      expect(say).toContain('gh-app (app)');
      expect(await page.locator('[data-connect-signin="cred:github"]').count()).toBe(1);
      // the stored connection github is that sign-in already: not offered again as a new credential
      expect(await page.locator('[data-connect-signin="conn:github"]').count()).toBe(0);
      await page.click('[data-connect-use-existing="github"]');
      expect(await page.isChecked('[data-connect-signin="cred:github"]')).toBe(true);
      await page.waitForSelector('[data-connect-plan] [data-connect-part], [data-connect-plan] [data-connect-nothing]');
      await shot('connections-connect-github-1440-haze');
      expect(await page.getAttribute('[data-crumbs] a', 'href')).toBe('#connections');

      // every other add opens the flow: the views of Connections, Servers & clusters, the agent's page
      for (const at of ['#connections/sign-ins', '#connections/reads', '#connections/found']) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector('[data-cn-head]');
        expect(await page.locator('main a.btn[href="#connect"]').count(), at).toBe(1);
        expect(await page.locator('main [href="#config/new/Credential"], main [href="#config/new/ToolServer"], main [href="#config/new/Intake"], main [href="#config/new/Source"], main [data-add-source]').count(), at).toBe(0);
        expect(await page.getAttribute(`[data-cn-view="${at.split('/')[1]}"]`, 'aria-pressed'), at).toBe('true');
      }
      await page.goto(`${w.url}/#connections/sign-ins`);
      await page.waitForSelector('[data-cred-connection="github"]');
      expect(await page.getAttribute('[data-cred-connection="github"]', 'href')).toBe('#connections?credential=github');
      await shot('connections-sign-ins-1440-haze');
      await page.goto(`${w.url}/#connections/reads`);
      await page.waitForSelector('[data-cn-head]');
      await shot('connections-reads-1440-haze');
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.waitForSelector('.phd [data-infra-add=server]');
      expect(await page.getAttribute('.phd [data-infra-add=server]', 'href')).toBe('#connect/ssh');
      await page.goto(`${w.url}/#settings/ai/agents/fixer`);
      await page.waitForSelector('[data-agent-tools-list]');
      expect(await page.getAttribute('[data-agent-connect-system] a', 'href')).toBe('#connect?agent=fixer');
      // the agent page lists the connections it has; one to add is picked from what is connected (a draft until Save)
      await ddPick(page, '[data-conn-add]', 'gh-mcp');
      await page.waitForSelector('[data-tool-row="gh-mcp"]');
      if (!(await page.locator('[data-tool-row="gh-tools"]').count())) for (let i = 0; ; i++) { try { await ddPick(page, '[data-conn-add]', 'gh-tools', 4000); break; } catch (e) { if (i >= 3) throw e; await page.keyboard.press('Escape'); await page.waitForTimeout(300); } }
      await page.waitForSelector('[data-tool-row="gh-tools"]');
      expect(await page.getAttribute('[data-tool-row="gh-mcp"] [data-tool-signin-connect]', 'href')).toBe('#connect/github?agent=fixer');
      expect(await page.locator('[data-tool-signin-machine], [data-tool-signin-token], [data-agent-new-target]').count()).toBe(0);
      expect(await page.getAttribute('[data-tool-row="gh-tools"] [data-tool-connection]', 'href')).toBe('#connections/github');

      await page.click('[data-agent-discard]');
      // the old addresses land on their new places; the raw editor stays
      await lands('#sources', /^#connections\/reads$/, '[data-cn-view="reads"][aria-pressed=true]');
      await lands('#sources/discover', /^#connections\/found$/, '[data-cn-view="found"][aria-pressed=true]');
      await lands('#sources/systems', /^#connections$/, '[data-cn-systems]');
      await lands('#sources/systems?view=checks', /^#connections\/sign-ins\/checks$/, '[data-sign-group="checks"]:not([hidden])');
      await lands('#sources/systems?view=list', /^#connections\/sign-ins\/stored$/, '[data-sign-group="stored"]:not([hidden])');
      await lands('#settings/access/credentials', /^#connections\/sign-ins$/, '[data-cred-filters]');
      await lands('#settings/access/credentials/cloud', /^#connections\/sign-ins\/cloud$/, '[data-sign-group="cloud"]:not([hidden])');
      await lands('#settings/access/sign-ins/keys', /^#connections\/sign-ins\/keys$/, '[data-sign-group="keys"]:not([hidden])');
      await lands('#settings/ai/tools', /^#connections$/, '[data-cn-systems]');
      await lands('#settings/infrastructure/tools', /^#connections$/, '[data-cn-systems]');
      await lands('#settings/ai/connections', /^#connections$/, '[data-cn-systems]');
      await lands('#settings/ai/connections/gh-app', /^#connections\/github\?credential=gh-app$/, '[data-cn-signin="gh-app"][data-open]');
      await lands('#settings/access/connections', /^#connections$/, '[data-cn-systems]');
      await lands('#config/Credential/gh-app', /^#config\/Credential\/gh-app$/, '[data-crumbs]');
      expect(await page.getAttribute('[data-crumbs] a', 'href')).toBe('#connections');

      // Settings search finds Connections by every old name
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-settings-search]');
      for (const q of ['credentials', 'secrets', 'sources', 'tools', 'sign-in', 'connections']) {
        await page.fill('[data-settings-search]', q);
        expect(await page.isVisible('[data-set-li="access/connections"]'), q).toBe(true);
      }
      expect(await page.getAttribute('[data-set-li="access/connections"] a', 'href')).toBe('#connections');
      expect(await page.locator('[data-set-li="access/credentials"], [data-set-li="ai/tools"], [data-set-li="ai/connections"]').count()).toBe(0);

      // a 390 px phone
      await page.setViewportSize({ width: 390, height: 844 });
      for (const [at, sel, name] of [['#connections', '[data-cn-systems]', 'systems'], ['#connections/github', '[data-cn-signin]', 'github-signin'], ['#connections/github/tools', '[data-cn-tool]', 'github-tools'], ['#connections/sign-ins', '[data-cred-filters]', 'sign-ins'], ['#connect/github', '[data-connect-existing]', 'connect-github']] as const) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector(sel);
        expect(await page.evaluate(() => document.documentElement.scrollWidth), at).toBeLessThanOrEqual(390);
        await shot(`connections-${name}-390-haze`);
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
