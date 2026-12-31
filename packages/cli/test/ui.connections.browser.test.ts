/**
 * Connections (owner 2026-12-28): one menu item for every external
 * system, in a real browser against a real serve with its own profile (agent-tools-world.ts). Since 2026-12-30 two
 * tabs, Connected and Add (ui.connections-a.browser.test.ts has the rest): one row per system; a row opened in place
 * has what the system's page had in tabs (Sign-ins, What dop takes from it, Tools for agents, Check history, Advanced);
 * exactly one add, the Add tab, and every other add opens the same flow; the flow offers the sign-in the system has
 * already, also the live shape (a github-token from the stored connection of the same name); the old addresses of
 * Sources, Credentials, Tools and Connections land on their new places; Settings search finds it. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the previews (Haze 1440 and 390)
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
  it('one row per system, its parts in place, one add that opens the flow everywhere, the sign-in it has offered first, old addresses', async () => {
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
      // one row per system, never two of the same; GitHub has both sign-ins and all three of its tool servers
      const ids = await page.$$eval('[data-cn-row]', (xs) => xs.map((x) => x.getAttribute('data-cn-row')));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain('github');
      expect(await page.textContent('[data-cn-row="github"] [data-cn-line]')).toContain('2 sign-ins');
      expect(await page.locator('[data-cn-row="github"] [data-cn-tag="Tools"]').count()).toBe(1);
      // exactly one way to add on the page, the Add tab, and it is the flow (no + Add a system besides it, owner 2026-12-30)
      expect(await page.locator('main a.btn[href="#connections/add"], [data-cn-head] [data-connect-open]').count()).toBe(0);
      expect(await page.locator('main a[href="#connections/add"]').count()).toBe(1);
      expect(await page.getAttribute('[data-cn-tab=add]', 'href')).toBe('#connections/add');
      // the tabs and the views: Connected, By system
      expect(await page.$$eval('[data-cn-tab]', (xs) => xs.map((x) => `${x.getAttribute('data-cn-tab')}:${x.classList.contains('on')}`))).toEqual(['connected:true', 'add:false']);
      expect(await page.$$eval('[data-cn-view]', (xs) => xs.map((x) => `${x.getAttribute('data-cn-view')}:${x.getAttribute('aria-pressed')}`))).toEqual(['systems:true', 'audit:false']);
      await shot('connections-systems-1440-haze');

      // a row opened in place: its parts in the order of the system page's tabs
      await page.click('[data-cn-head-row="github"]');
      const gh = '[data-cn-body="github"]';
      await page.waitForSelector(`${gh} [data-cn-part="advanced"]`);
      expect(await page.$$eval(`${gh} [data-cn-part]`, (xs) => xs.map((x) => x.getAttribute('data-cn-part')))).toEqual(['sign-in', 'tools', 'repositories', 'checks', 'advanced']);
      // Sign-ins: every sign-in of it, how it gets its value, Test, Rotate, Edit, Remove
      expect(await page.$$eval(`${gh} [data-cn-signin]`, (xs) => xs.map((x) => x.getAttribute('data-cn-signin')).sort())).toEqual(['gh-app', 'github']);
      expect(await page.textContent(`${gh} [data-cn-signin="github"] [data-cn-type]`)).toContain('stored token');
      expect(await page.textContent(`${gh} [data-cn-signin="gh-app"] [data-cn-type]`)).toContain('an app');
      expect(await page.getAttribute(`${gh} [data-cn-signin="github"] [data-cn-rotate]`, 'href')).toBe('#connection/github');
      expect(await page.locator(`${gh} [data-cn-signin="github"] button[data-connection-test]`).count()).toBe(1);
      expect(await page.getAttribute(`${gh} [data-cn-signin="gh-app"] [data-connection-edit]`, 'href')).toBe('#connections/add/github?credential=gh-app');
      await shot('connections-github-signin-1440-haze');
      // Tools for agents: each server, each agent at its level; a switch is the agent's Tools switch (more access: a proposal)
      await page.waitForSelector(`${gh} [data-cn-part="tools"] [data-cn-tool="gh-tools"]`);
      expect(await page.getAttribute('[data-cn-tool-agent="gh-tools/reviewer"]', 'data-level')).toBe('read');
      expect(await page.getAttribute('[data-cn-tool-agent="gh-tools/fixer"]', 'data-level')).toBe('off');
      expect(await page.locator('[data-cn-tool-agent="gh-tools/helper"]').count()).toBe(1);
      await page.click('[data-cn-tool-agent="gh-tools/fixer"] [data-cn-level="read"]');
      await expect.poll(async () => ((await get('/api/config/proposals')) as { kind: string; name: string }[]).map((p) => `${p.kind}/${p.name}`)).toContain('Agent/fixer');
      // Taking away is at once
      await page.waitForSelector('[data-cn-tool-agent="gh-tools/reviewer"] [data-cn-level="off"]:not([disabled])');
      await page.click('[data-cn-tool-agent="gh-tools/reviewer"] [data-cn-level="off"]');
      // reviewer's last GitHub tool: Off asks once
      await page.click('[data-tool-off-yes="reviewer/gh-tools"]');
      await expect.poll(async () => ((await get('/api/agents/reviewer/tools')) as { rows: { server: string; level: string }[] }).rows.find((r) => r.server === 'gh-tools')?.level).toBe('off');
      // Check history (folded): each sign-in with its history; Advanced (folded): every part in its own editor
      await page.waitForSelector('[data-cn-body="github"] [data-cn-part="checks"]');
      expect(await page.locator('[data-cn-body="github"] [data-cn-check="github"]').count()).toBe(1);
      expect(await page.locator('[data-cn-body="github"] [data-cn-check="gh-app"]').count()).toBe(1);
      const raw = await page.$$eval('[data-cn-body="github"] [data-connection-raw]', (xs) => xs.map((x) => x.getAttribute('data-connection-raw')));
      for (const r of ['Credential/gh-app', 'Credential/github', 'ToolServer/gh-tools', 'ToolServer/gh-mcp', 'connection/github']) expect(raw).toContain(r);
      expect(await page.getAttribute('[data-cn-body="github"] [data-connection-raw="Credential/github"]', 'href')).toBe('#config/Credential/github');
      // What dop takes from it: GitHub reads nothing (the catalogue has no reader for it), so the row has no such part
      expect(await page.locator('[data-cn-body="github"] [data-cn-part="reads"]').count()).toBe(0);

      // the flow offers what the system has first; the live github-token from the stored connection is among them
      await page.goto(`${w.url}/#connections/add/github`);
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
      expect(await page.getAttribute('[data-cn-add-back]', 'href')).toBe('#connections/add');

      // every other add opens the flow: the views of Connections, Servers & clusters, the agent's page
      for (const at of ['#connections/audit', '#connections?f=reads', '#connections/add']) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector('[data-cn-head]');
        // the one add is the Add tab, on every view (no + Add a system button besides it)
        expect(await page.locator('main a.btn[href="#connections/add"]').count(), at).toBe(0);
        expect(await page.getAttribute('[data-cn-tab=add]', 'href'), at).toBe('#connections/add');
        expect(await page.locator('main [href="#config/new/Credential"], main [href="#config/new/ToolServer"], main [href="#config/new/Intake"], main [href="#config/new/Source"], main [data-add-source]').count(), at).toBe(0);
        expect(await page.getAttribute(`[data-cn-tab="${at === '#connections/add' ? 'add' : 'connected'}"]`, 'class'), at).toContain('on');
      }
      await page.goto(`${w.url}/#connections/audit`);
      await page.waitForSelector('[data-signin-row="Credential/github"]');
      await shot('connections-sign-ins-all-1440-haze');
      await page.goto(`${w.url}/#connections/audit/keys`);
      await page.waitForSelector('[data-cred-connection="github"]');
      expect(await page.getAttribute('[data-cred-connection="github"]', 'href')).toBe('#connections?credential=github');
      await shot('connections-sign-ins-1440-haze');
      await page.goto(`${w.url}/#connections?f=reads`);
      await page.waitForSelector('[data-cn-head]');
      await shot('connections-reads-1440-haze');
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.waitForSelector('.phd [data-infra-add=server]');
      expect(await page.getAttribute('.phd [data-infra-add=server]', 'href')).toBe('#connections/add/ssh');
      await page.goto(`${w.url}/#settings/ai/agents/fixer`);
      await page.waitForSelector('[data-agent-tools-list]');
      expect(await page.getAttribute('[data-agent-connect-system] a', 'href')).toBe('#connections/add?agent=fixer');
      // the agent page lists the connections it has; one to add is picked from what is connected (a draft until Save)
      await ddPick(page, '[data-conn-add]', 'gh-mcp');
      await page.waitForSelector('[data-tool-row="gh-mcp"]');
      if (!(await page.locator('[data-tool-row="gh-tools"]').count())) for (let i = 0; ; i++) { try { await ddPick(page, '[data-conn-add]', 'gh-tools', 4000); break; } catch (e) { if (i >= 3) throw e; await page.keyboard.press('Escape'); await page.waitForTimeout(300); } }
      await page.waitForSelector('[data-tool-row="gh-tools"]');
      expect(await page.getAttribute('[data-tool-row="gh-mcp"] [data-tool-signin-connect]', 'href')).toBe('#connections/add/github?agent=fixer');
      expect(await page.locator('[data-tool-signin-machine], [data-tool-signin-token], [data-agent-new-target]').count()).toBe(0);
      expect(await page.getAttribute('[data-tool-row="gh-tools"] [data-tool-connection]', 'href')).toBe('#connections?open=github');

      await page.click('[data-agent-discard]');
      // the agent page draws again after Discard: let it finish before the next address (a late draw would cover it)
      await page.waitForSelector('[data-agent-discard]', { state: 'detached' });
      await page.waitForTimeout(500);
      // the old addresses land on their new places; the raw editor stays
      await lands('#sources', /^#connections\?f=reads$/, '[data-cn-filter="reads"][aria-pressed=true]');
      await lands('#sources/discover', /^#connections\/add$/, '[data-cn-tab="add"].on');
      await lands('#sources/systems', /^#connections$/, '[data-cn-systems]');
      await lands('#sources/systems?view=checks', /^#connections\/audit\/checks$/, '[data-sign-group="checks"]:not([hidden])');
      await lands('#sources/systems?view=list', /^#connections\/audit\/stored$/, '[data-sign-group="stored"]:not([hidden])');
      await lands('#settings/access/credentials', /^#connections\/audit$/, '[data-cred-filters]');
      await lands('#settings/access/credentials/cloud', /^#connections\/audit\/cloud$/, '[data-sign-group="cloud"]:not([hidden])');
      await lands('#settings/access/sign-ins/keys', /^#connections\/audit\/keys$/, '[data-sign-group="keys"]:not([hidden])');
      await lands('#settings/ai/tools', /^#connections$/, '[data-cn-systems]');
      await lands('#settings/infrastructure/tools', /^#connections$/, '[data-cn-systems]');
      await lands('#settings/ai/connections', /^#connections$/, '[data-cn-systems]');
      // the address opens GitHub's row with that sign-in marked; under a loaded worker a redraw of the page before can
      // land last (seen 1 in 3 runs in a full suite), so a fresh load of the same address is the check that matters
      await lands('#settings/ai/connections/gh-app', /^#connections\?credential=gh-app$/, '[data-cn-body] [data-cn-signin="gh-app"][data-open]').catch(async () => {
        await page.reload();
        await page.waitForSelector('[data-cn-body] [data-cn-signin="gh-app"][data-open]');
      });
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
      for (const [at, sel, name] of [['#connections', '[data-cn-systems]', 'systems'], ['#connections?open=github', '[data-cn-signin]', 'github-signin'], ['#connections?open=github&part=tools', '[data-cn-tool]', 'github-tools'], ['#connections/audit', '[data-cred-filters]', 'sign-ins'], ['#connections/add/github', '[data-connect-existing]', 'connect-github']] as const) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector(sel);
        expect(await page.evaluate(() => document.documentElement.scrollWidth), at).toBeLessThanOrEqual(390);
        await shot(`connections-${name}-390-haze`);
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
