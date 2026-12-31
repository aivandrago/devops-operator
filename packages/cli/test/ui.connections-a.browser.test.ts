/**
 * Connections in two tabs, Connected and Add (owner 2026-12-30, prototype A), in a real browser against a real serve
 * with its own profile (agent-tools-world.ts plus a Gitea sign-in, its intake with three repositories, one a knowledge
 * base, and its tool server). Connected: one row per system, problems first, tags of what dop takes, the filters, the
 * line on top; a row opened in place has every part of the old system page (Sign-ins with Test, Edit, Remove; What dop
 * takes from it with Run now and Turn off; Tools for agents; Repositories with Edit, Remove, + Add repositories and the
 * knowledge-base card; Check history; Advanced). Every sign-in (audit) with its filters and each token's last check;
 * the Pollers page; Add with Suggested from this machine on top, the catalogue and its form. Every old address lands
 * on its place with its query. 390 px has no sideways scroll; Dusk draws the same. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;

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

describe.runIf(!!PW)('Connections: Connected and Add', () => {
  it('rows with every part in place, the audit, Add, every old address, 390 px and Dusk', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld(GITEA);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const hash = () => new URL(page.url()).hash;
      const lands = async (from: string, to: string | RegExp, sel = 'main [data-cn-head]') => {
        await page.goto(`${w.url}/${from}`);
        await page.waitForSelector(sel);
        await expect.poll(hash, { message: from }).toEqual(typeof to === 'string' ? to : expect.stringMatching(to));
      };
      const ids = () => page.$$eval('[data-cn-row]', (xs) => xs.map((x) => x.getAttribute('data-cn-row')));

      // ---- Connected: two tabs (Add is the one way to add), one row per system, problems first
      await page.goto(`${w.url}/#connections`);
      await page.waitForSelector('[data-cn-systems]');
      expect(await page.$$eval('[data-cn-tab]', (xs) => xs.map((x) => `${x.getAttribute('data-cn-tab')}:${x.classList.contains('on')}`))).toEqual(['connected:true', 'add:false']);
      expect(await page.locator('main a.btn[href="#connections/add"]').count()).toBe(0);
      expect(await page.locator('[data-cn-head] [data-connect-open], [data-cn-head] [data-add], [data-cn-foot]').count()).toBe(0);
      expect(await page.getAttribute('[data-cn-tab=add]', 'href')).toBe('#connections/add');
      // the tab: its count of systems, the ones that need a look as a small count with its words in the tooltip, no pill
      const nSys = await page.locator('[data-cn-row]').count();
      expect(await page.textContent('[data-cn-tab=connected] [data-cn-n]')).toBe(String(nSys));
      expect(await page.locator('[data-cn-tab=connected] .pill').count()).toBe(0);
      const nLook = await page.locator('[data-cn-tab=connected] [data-cn-look]').count();
      if (nLook) expect(await page.getAttribute('[data-cn-tab=connected] [data-cn-look]', 'title')).toMatch(/^\d+ needs? a look$/);
      const all = await ids();
      expect(new Set(all).size).toBe(all.length);
      expect(all).toEqual(expect.arrayContaining(['gitea', 'github']));
      const order = await page.$$eval('[data-cn-row]', (xs) => xs.map((x) => x.getAttribute('data-state')));
      const rank: Record<string, number> = { failing: 0, warning: 1, unset: 2, unknown: 3, ok: 4, off: 5 };
      expect([...order].sort((a, c) => rank[a!]! - rank[c!]!)).toEqual(order);
      // a row: its sign-ins, tags of what dop takes, its repositories
      expect(await page.$$eval('[data-cn-row="gitea"] [data-cn-tag]', (xs) => xs.map((x) => x.getAttribute('data-cn-tag')))).toEqual(['Tickets', 'Docs', 'Knowledge base', 'Skills', 'Tools']);
      expect(await page.getAttribute('[data-cn-row="gitea"] [data-cn-repo-count]', 'data-cn-repo-count')).toBe('3');
      expect(await page.textContent('[data-cn-row="github"] [data-cn-line]')).toMatch(/^\d sign-ins? · /);
      // one line under the tabs: the filters with their counts, the views (Every sign-in counts the sign-ins) and Pollers
      expect(await page.locator('[data-cn-sum], main .cn-sum').count()).toBe(0);
      expect(await page.getAttribute('[data-cn-bar] [data-cn-pollers-link]', 'href')).toBe('#connections/pollers');
      expect(await page.getAttribute('[data-cn-bar] [data-cn-filter=code]', 'data-cn-sum-repos')).toBe('3');
      expect(await page.getAttribute('[data-cn-bar] [data-cn-filter=code]', 'title')).toBe('3 repositories dop reads');
      expect(await page.getAttribute('[data-cn-bar] [data-cn-filter=all]', 'data-n')).toBe(String(nSys));
      expect(await page.getAttribute('[data-cn-bar] [data-cn-view=audit]', 'href')).toBe('#connections/audit');
      expect(await page.locator('[data-cn-bar] [data-cn-view=audit] [data-cn-sum-signins]').count()).toBe(1);
      const top = async (sel: string) => (await page.locator(sel).boundingBox())!.y;
      expect(Math.abs(await top('[data-cn-filter=all]') - await top('[data-cn-view=systems]'))).toBeLessThan(12);
      // the views and the filters
      expect(await page.$$eval('[data-cn-view]', (xs) => xs.map((x) => `${x.getAttribute('data-cn-view')}:${x.getAttribute('aria-pressed')}`))).toEqual(['systems:true', 'audit:false']);
      expect(await page.$$eval('[data-cn-filter]', (xs) => xs.map((x) => x.getAttribute('data-cn-filter')))).toEqual(['all', 'look', 'reads', 'code', 'tools']);
      await page.click('[data-cn-filter="code"]');
      await expect.poll(hash).toBe('#connections?f=code');
      await page.waitForSelector('[data-cn-filter="code"][aria-pressed="true"]');
      expect((await ids()).sort()).toEqual(['gitea', 'github']);
      await page.click('[data-cn-filter="reads"]');
      await expect.poll(hash).toBe('#connections?f=reads');
      await page.waitForSelector('[data-cn-extras]');
      expect(await ids()).toEqual(['gitea']);
      await page.click('[data-cn-filter="tools"]');
      await page.waitForSelector('[data-cn-filter="tools"][aria-pressed="true"]');
      expect(await ids()).toEqual(expect.arrayContaining(['gitea', 'github']));
      expect(await page.$$eval('[data-cn-row]', (xs) => xs.every((x) => !!x.querySelector('[data-cn-tag="Tools"]')))).toBe(true);
      await page.click('[data-cn-filter="look"]');
      await page.waitForSelector('[data-cn-filter="look"][aria-pressed="true"]');
      expect(await page.$$eval('[data-cn-row]', (xs) => xs.every((x) => x.getAttribute('data-state') !== 'ok'))).toBe(true);

      // ---- a row opened in place: every part of the old system page
      await page.goto(`${w.url}/#connections`);
      await page.waitForSelector('[data-cn-row="gitea"]');
      expect(await page.isHidden('[data-cn-body="gitea"]')).toBe(true);
      await page.click('[data-cn-head-row="gitea"]');
      await page.waitForSelector('[data-cn-body="gitea"] [data-cn-part="advanced"]');
      expect(await page.getAttribute('[data-cn-head-row="gitea"]', 'aria-expanded')).toBe('true');
      expect(await page.$$eval('[data-cn-body="gitea"] [data-cn-part]', (xs) => xs.map((x) => x.getAttribute('data-cn-part')))).toEqual(['sign-in', 'reads', 'tools', 'repositories', 'checks', 'advanced']);
      const g = '[data-cn-body="gitea"]';
      // Sign-ins: Test, Edit, Remove (what to remove, ticked), + Another sign-in
      expect(await page.locator(`${g} [data-connection-test="gitea"]`).count()).toBeGreaterThan(0);
      expect(await page.getAttribute(`${g} [data-connection-edit="gitea"]`, 'href')).toBe('#connections/add/gitea?credential=gitea');
      await page.click(`${g} [data-connection-remove="gitea"]`);
      await page.waitForSelector(`${g} [data-connection-remove-panel]:not([hidden]) [data-remove-part="Credential/gitea"]`);
      expect(await page.getAttribute(`${g} [data-cn-another-signin]`, 'href')).toBe('#connections/add/gitea');
      // What dop takes from it: the reader's feed row, its details and settings
      await page.waitForSelector(`${g} [data-cn-part="reads"] [data-cn-read]`);
      const reads = await page.textContent(`${g} [data-cn-part="reads"]`);
      expect(await page.locator(`${g} [data-cn-read] [data-feed]`).count(), reads!).toBeGreaterThan(0);
      const fk = await page.getAttribute(`${g} [data-cn-read] [data-feed]`, 'data-feed');
      const feed = `${g} [data-feed="${fk}"]`;
      // its settings (and, when dop runs it, Turn off on its line)
      expect(await page.locator(`${feed} [data-res]`).count()).toBeGreaterThan(0);
      await page.click(`${feed} [data-feed-head]`);
      await page.waitForSelector(`${feed} [data-feed-body]:not([hidden])`);
      // Run now sits in it when dop runs the reader (ui.poller-run.browser.test.ts: a row, a poller page and a feed); here the
      // Gitea sign-in is not stored, so the details say why it does not read
      expect(await page.isVisible(`${feed} [data-feed-body]`)).toBe(true);
      expect(await page.getAttribute(`${g} [data-cn-all-reads]`, 'href')).toBe('#connections?f=reads');
      // Tools for agents: the switch per agent
      expect(await page.locator(`${g} [data-cn-tool="gitea"] [data-cn-agent-switch]`).count()).toBeGreaterThan(0);
      // Repositories: roles, Edit (roles and owner), Remove, + Add repositories, the knowledge base's card
      await page.waitForSelector(`${g} [data-repos="3"]`);
      expect(await page.locator(`${g} [data-repo-remove]`).count()).toBe(3);
      await page.click(`${g} [data-repo-edit="acme/web"]`);
      await page.waitForSelector(`${g} [data-repo-editor="acme/web"] [data-repo-edit-role="knowledge"]`);
      expect(await page.isChecked(`${g} [data-repo-editor="acme/web"] [data-repo-edit-role="knowledge"]`)).toBe(true);
      expect(await page.locator(`${g} [data-repo-editor="acme/web"] [data-repo-edit-owner]`).count()).toBe(1);
      // the row stays open across the redraw
      expect(await page.getAttribute('[data-cn-head-row="gitea"]', 'aria-expanded')).toBe('true');
      await page.click(`${g} [data-repo-edit-cancel]`);
      await page.waitForSelector(`${g} [data-repo-editor]`, { state: 'detached' });
      await page.click(`${g} [data-repo-add-open]`);
      await page.waitForSelector(`${g} [data-repo-load]`, { state: 'visible' });
      if (await page.locator(`${g} [data-repo-kb="acme/handbook"]`).count()) expect(await page.locator(`${g} [data-repo-kb="acme/handbook"] [data-kb-read]`).count()).toBe(1);
      // Check history and Advanced, folded
      expect(await page.getAttribute(`${g} [data-cn-fold="checks"]`, 'open')).toBeNull();
      expect(await page.getAttribute(`${g} [data-cn-all-checks]`, 'href')).toBe('#connections/audit/checks');
      expect(await page.$$eval(`${g} [data-connection-raw]`, (xs) => xs.map((x) => x.getAttribute('data-connection-raw')))).toEqual(expect.arrayContaining(['Credential/gitea', 'Intake/gitea', 'ToolServer/gitea']));
      // fold it again
      await page.click('[data-cn-head-row="gitea"]');
      expect(await page.isHidden('[data-cn-body="gitea"]')).toBe(true);
      // opened by its address, at a part
      await page.goto(`${w.url}/#connections?open=github&part=checks`);
      await page.waitForSelector('[data-cn-body="github"] [data-cn-part="sign-in"]');
      expect(await page.getAttribute('[data-cn-body="github"] [data-cn-fold="checks"]', 'open')).toBe('');
      // one card per sign-in the server lists for GitHub
      const ghApi = await page.evaluate(async () => (await (await fetch('/api/connect/systems', { headers: { 'X-DOP': '1' } })).json()).systems.find((x: { id: string }) => x.id === 'github').signIns.length);
      expect(ghApi).toBeGreaterThan(0);
      expect(await page.locator('[data-cn-body="github"] [data-cn-signin]').count()).toBe(ghApi);

      // ---- Every sign-in (audit): the filters, each token's last check, the Checks table
      await page.goto(`${w.url}/#connections/audit`);
      await page.waitForSelector('[data-cred-filters]');
      expect(await page.getAttribute('[data-cn-view="audit"]', 'aria-pressed')).toBe('true');
      expect(await page.$$eval('[data-cred-filter]', (xs) => xs.map((x) => x.getAttribute('href')))).toEqual(['#connections/audit', '#connections/audit/stored', '#connections/audit/keys', '#connections/audit/cloud', '#connections/audit/models', '#connections/audit/unused', '#connections/audit/checks']);
      // All is one list (owner 2026-12-30): each sign-in with its last check; Tokens & keys has the whole table
      expect(await page.getAttribute('[data-signin-row="Credential/gitea"] [data-sgn-last]', 'data-sgn-last')).toBe('failing');
      expect(await page.getAttribute('[data-signin-row="Credential/gitea"] [data-sgn-open]', 'href')).toBe('#config/Credential/gitea');
      await page.goto(`${w.url}/#connections/audit/keys`);
      await page.waitForSelector('tr[data-res="Credential/gitea"] [data-cred-last]');
      await page.click('[data-cred-filter="checks"]');
      await expect.poll(hash).toBe('#connections/audit/checks');
      await page.waitForSelector('[data-sign-group="checks"]:not([hidden])');

      // ---- the Pollers page, a detail of Connected
      await page.goto(`${w.url}/#connections/pollers`);
      await page.waitForSelector('[data-pollers-title]');
      expect(await page.getAttribute('[data-cn-tab="connected"]', 'class')).toContain('on');

      // ---- Add: Suggested from this machine on top (when this machine has findings), then the catalogue; both open the same form
      await page.goto(`${w.url}/#connections/add`);
      await page.waitForSelector('[data-cn-catalogue] [data-connect-systems]');
      expect(await page.getAttribute('[data-cn-tab="add"]', 'class')).toContain('on');
      expect(await page.evaluate(() => { const a = document.querySelector('[data-cn-suggested]'); const c = document.querySelector('[data-cn-catalogue]'); return !!c && (!a || !!(a.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING)); })).toBe(true);
      expect(await page.getAttribute('[data-connect-card="gitea"] .cn-pmain', 'href')).toBe('#connections?open=gitea');
      expect(await page.getAttribute('[data-connect-another="github"]', 'href')).toBe('#connections/add/github');
      await page.fill('[data-connect-search]', 'jira');
      await expect.poll(() => page.$$eval('[data-connect-card]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-connect-card')))).toEqual(['jira', 'jira-oauth-app']);
      await page.click('[data-connect-card="jira"] .cn-pmain');
      await expect.poll(hash).toBe('#connections/add/jira');
      await page.waitForSelector('[data-connect-step="signin"]');
      expect(await page.getAttribute('[data-cn-add-back]', 'href')).toBe('#connections/add');

      // ---- every old address lands on its place, its query kept
      await lands('#connections/systems?x=1', '#connections?x=1');
      await lands('#connections/sign-ins', '#connections/audit', '[data-cred-filters]');
      await lands('#connections/sign-ins/stored', '#connections/audit/stored', '[data-cred-filters]');
      await lands('#connections/sign-ins/checks', '#connections/audit/checks', '[data-cred-filters]');
      await lands('#connections/reads', '#connections?f=reads', '[data-cn-extras]');
      await lands('#connections/reads/sources', '#connections?f=reads', '[data-cn-extras]');
      await lands('#connections/reads/pollers', '#connections/pollers', '[data-pollers-title]');
      await lands('#connections/reads/pollers/nope', '#connections/pollers/nope', '[data-nopoller]');
      await lands('#connections/repositories', '#connections?f=code', '[data-cn-systems]');
      await lands('#connections/repositories?host=gitea', '#connections?f=code&open=gitea&part=repositories', '[data-cn-body="gitea"] [data-repos]');
      await lands('#connections/found', '#connections/add', '[data-cn-catalogue]');
      await lands('#connect', '#connections/add', '[data-cn-catalogue]');
      await lands('#connect/github?agent=fixer', '#connections/add/github?agent=fixer', '[data-connect-step="signin"]');
      await lands('#connect/other/jenkins', '#connections/add/other/jenkins', 'main [data-crumbs]');
      await lands('#connections/github', '#connections?open=github', '[data-cn-body="github"] [data-cn-part]');
      await lands('#connections/gitea/reads', '#connections?open=gitea&part=reads', '[data-cn-body="gitea"] [data-cn-part="reads"]');
      await lands('#connections/gitea/checks?credential=gitea', '#connections?open=gitea&part=checks&credential=gitea', '[data-cn-body="gitea"] [data-cn-fold="checks"][open]');
      await lands('#sources', '#connections?f=reads', '[data-cn-extras]');
      await lands('#sources/discover', '#connections/add', '[data-cn-catalogue]');
      await lands('#settings/access/credentials', '#connections/audit', '[data-cred-filters]');
      await lands('#settings/ai/connections/gitea', '#connections?credential=gitea', '[data-cn-body="gitea"] [data-cn-part]');
      await lands('#pollers', '#connections/pollers', '[data-pollers-title]');
      await lands('#settings/infrastructure/repositories?host=gitea', '#connections?f=code&open=gitea&part=repositories', '[data-cn-body="gitea"] [data-repos]');

      // ---- Help and the Settings search lead to the new places
      await page.goto(`${w.url}/#help/connections`);
      await page.waitForSelector('main');
      const help = await page.$$eval('main a[href^="#connections"]', (xs) => xs.map((x) => x.getAttribute('href')));
      expect(help).toEqual(expect.arrayContaining(['#connections', '#connections/audit', '#connections/add', '#connections/pollers', '#connections?f=code']));
      expect(help.some((x) => /#connections\/(sign-ins|reads|found|repositories)/.test(x!))).toBe(false);

      // ---- 390 px: no sideways scroll on Connected (a row open), the audit and Add
      await page.setViewportSize({ width: 390, height: 844 });
      for (const [at, sel] of [['#connections?open=gitea', '[data-cn-body="gitea"] [data-cn-part="advanced"]'], ['#connections/add', '[data-cn-catalogue]'], ['#connections/audit', '[data-cred-filters]']] as const) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector(sel);
        expect(await page.evaluate(() => document.scrollingElement!.scrollWidth), at).toBeLessThanOrEqual(392);
      }
      await page.goto(`${w.url}/#connections`);
      await page.waitForSelector('[data-cn-head-row="gitea"]');
      expect(await page.isVisible('[data-cn-head-row="gitea"] .cn-chev')).toBe(true);

      // ---- Dusk: the same rows and parts
      await page.setViewportSize({ width: 1440, height: 900 });
      // the theme is kept for the person on the server: wait for that save before the reload reads it back
      const saved = page.waitForResponse((r) => r.url().endsWith('/api/me/prefs') && r.request().method() === 'PUT', { timeout: 5000 }).catch(() => null);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await saved;
      await page.goto(`${w.url}/#connections?open=gitea`);
      await page.reload();
      await page.waitForSelector('[data-cn-body="gitea"] [data-cn-part="repositories"]');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
      expect(await page.isVisible('[data-cn-row="github"]')).toBe(true);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));

      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 240_000);
});
