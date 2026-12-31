/**
 * An agent's Tools as switches (owner 2026-12-28), in a real browser against a real serve with its own profile
 * (agent-tools-world.ts, no example resources): Read saves the server's read tools without typing anything, Read +
 * write says its writes still wait for approval, a missing sign-in asks for one, the repositories chips narrow the
 * grant, Off is at once, Advanced still picks single tools, the tiles say which tools at which level, and the chat's
 * "give fixer GitHub access" is a card whose Apply makes the same change. Everything through the normal config save.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze 1440 and 390),
 * DOP_SHOT_PREFIX names them (after-).
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';
import { ddPick } from './dd.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PRE = process.env.DOP_SHOT_PREFIX ?? 'after-';
type Page = import('playwright-core').Page;

describe.runIf(!!PW)('Agents: tools as switches', () => {
  it('Read without typing, Read + write and its W1 note, a missing sign-in, repositories, Off, Advanced, tiles, the chat card', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld('', { toolGrants: 'propose' });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const get = async (path: string) => (await ctx.request.get(`${w.url}${path}`)).json();
      // a decision as the signed-in person (the dashboard's own header)
      const post = (path: string, data: unknown) => ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } });
      const proposals = async () => (await get('/api/config/proposals')) as { id: number; kind: string; name: string; diff: unknown }[];
      // what a waiting proposal gives, per server: the Tools rows say it
      type Row = { server: string; level: string; pending?: { id: number; level: string; allow: string[]; repositories?: string[] } };
      const pendingOf = async (n: string, s: string) => ((await get(`/api/agents/${n}/tools`)) as { rows: Row[] }).rows.find((r) => r.server === s)!.pending;
      const agentDoc = async (n: string) => ((await get(`/api/config/resources/Agent/${n}?workspace=acme`)) as { doc: { spec: { tools?: { server: string; allow: string[]; repositories?: string[] }[]; credentials?: string[] } } }).doc.spec;
      const open = async (n: string) => { await page.goto(`${w.url}/#settings/ai/agents`); await page.waitForSelector('[data-agent-shelf]'); await page.goto(`${w.url}/#settings/ai/agents/${n}`); await page.waitForSelector(`[data-agent-page="${n}"] ~ [data-blk=access] [data-agent-tools-list]`); };
      // a pick redraws the page: a list opened on the draw before is gone, so pick again on the new one
      const addConn = async (server: string) => { for (let i = 0; ; i++) { try { await ddPick(page, '[data-conn-add]', server, 4000); break; } catch (e) { if (i >= 3) throw e; await page.keyboard.press('Escape'); await page.waitForTimeout(300); } } await page.waitForSelector(`[data-tool-row="${server}"][data-changed]`); };
      const saveNote = async (tier: string) => { await page.waitForSelector(`[data-agent-save-bar] [data-agent-save-tier=${tier}]`); return page.textContent('[data-agent-save-note]'); };
      const row = (s: string) => `[data-tool-row="${s}"]`;
      const shot = async (name: string) => {
        if (!SHOTS) return;
        await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
        await page.screenshot({ path: join(SHOTS, `${PRE}${name}.png`), fullPage: true });
      };

      if (SHOTS) { await page.goto(`${w.url}/#settings/ai/agents`); await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); }
      // one Agent page (owner 2026-12-29): the agent without tools has no connection rows; Add a connection lists every
      // server of the profile (the own cluster built in) by its title, and picking one is a draft at Read
      await open('fixer');
      expect(await page.locator('[data-tool-row]').count()).toBe(0);
      await page.locator('[data-conn-add] .dd-btn').click();
      const list = await page.locator('[data-conn-add] .dd-btn').getAttribute('aria-controls');
      expect(await page.$$eval(`#${list} [role=option]`, (xs) => xs.map((x) => x.getAttribute('data-value')).filter(Boolean))).toEqual(['gh-mcp', 'gh-tools', 'cluster']);
      await page.keyboard.press('Escape');
      // the MCP server has no sign-in: the row links to Connect a system for GitHub and this agent; no access is made here
      await addConn('gh-mcp');
      expect(await page.textContent(`${row('gh-mcp')} [data-tool-signin=missing]`)).toContain('Needs a GitHub sign-in');
      expect(await page.getAttribute(`${row('gh-mcp')} [data-tool-signin-connect]`, 'href')).toBe('#connections/add/github?agent=fixer');
      expect(await page.textContent(`${row('gh-mcp')} [data-tool-signin-connect]`)).toBe('Connect GitHub');
      expect(await page.locator('[data-tool-signin-machine], [data-tool-signin-token]').count()).toBe(0);
      await page.click('[data-agent-discard]');
      await page.waitForSelector(row('gh-mcp'), { state: 'detached' });
      expect(await page.locator('[data-agent-save-bar][data-unsaved]').count()).toBe(0);

      // Read: picked, nothing typed; Save says it is one proposal (more access) and makes exactly that
      await addConn('gh-tools');
      expect(await page.textContent(`${row('gh-tools')} [data-tool-line]`)).toBe('GitHub CLI: read pull requests, issues, CI runs and logs · in Connections →');
      expect(await page.getAttribute(`${row('gh-tools')} [data-tool-connection]`, 'href')).toBe('#connections?open=github');
      expect(await page.getAttribute(`${row('gh-tools')} [data-tool-level=read]`, 'aria-pressed')).toBe('true');
      expect(await saveNote('W1')).toContain('One proposal: more access waits for Approve');
      await shot('agent-tools-1440-haze');
      await page.click('[data-agent-save]');
      await page.waitForSelector('.toast.on >> text=waits for approval');
      await page.waitForSelector(`${row('gh-tools')} [data-tool-pending]`);
      let ps = await proposals();
      expect(ps.map((p) => `${p.kind}/${p.name}`)).toEqual(['Agent/fixer']);
      expect(await pendingOf('fixer', 'gh-tools')).toEqual({ id: ps[0]!.id, level: 'read', allow: ['read', 'inspect'], mayApprove: true, stale: false });
      expect(JSON.stringify(ps[0]!.diff)).toMatch(/credentials[\s\S]*gh-app/);
      expect((await agentDoc('fixer')).tools).toBeUndefined();
      expect((await post(`/api/settings/proposals/${ps[0]!.id}/reject`, { comment: 'next: W1-ask' })).status()).toBe(200);

      // W1-ask: every tool, the row says W1 waits for a person each time; approved, the row is at W1-ask
      await open('fixer');
      await addConn('gh-tools');
      await page.click(`${row('gh-tools')} [data-tool-level=write]`);
      await page.waitForSelector(`${row('gh-tools')}[data-level=write]`);
      expect(await page.textContent(`${row('gh-tools')} [data-conn-tools]`)).toContain('W1 waits for a person each time');
      expect(await page.textContent(`${row('gh-tools')} [data-conn-tools]`)).toContain('merge');
      await saveNote('W1');
      await page.click('[data-agent-save]');
      await page.waitForSelector(`${row('gh-tools')} [data-tool-pending]`);
      ps = await proposals();
      expect(await pendingOf('fixer', 'gh-tools')).toMatchObject({ level: 'write', allow: ['read', 'inspect', 'push', 'merge'] });
      expect((await post(`/api/settings/proposals/${ps[0]!.id}/approve`, {})).status()).toBe(200);
      await open('fixer');
      await page.waitForSelector(`${row('gh-tools')}[data-level=write]`);
      expect(await page.getAttribute(`${row('gh-tools')} [data-tool-level=write]`, 'aria-pressed')).toBe('true');

      // what it may read: the sign-in's list as chips (shared with the agents that use it); a change is the
      // credential's, saved like any credential change (owner 2026-12-18: no approval), with Undo
      const reads = `${row('gh-tools')} [data-conn-read]`;
      await page.waitForSelector(`${reads} [data-repo]`);
      expect(await page.$$eval(`${reads} [data-repo]`, (xs) => xs.map((x) => x.getAttribute('data-repo')))).toEqual(['acme/api', 'acme/web', 'acme/ops']);
      expect(await page.textContent(`${row('gh-tools')} [data-conn-shared]`)).toContain('shared with reviewer');
      await page.fill(`${reads} [data-repo-add]`, 'acme/docs');
      await page.click(`${reads} [data-repo-add-btn]`);
      await page.waitForSelector(`${reads} [data-repo="acme/docs"]`);
      expect(await saveNote('now')).toBe('In force at once');
      if (SHOTS) await shot('agent-tools-on-1440-haze');
      await page.click('[data-agent-save]');
      await page.waitForSelector('[data-agent-undo-bar]');
      const credOf = async () => ((await get('/api/config/resources/Credential/gh-app?workspace=acme')) as { doc: { spec: { repositories: string[] } } }).doc.spec.repositories;
      expect(await credOf()).toEqual(['acme/api', 'acme/web', 'acme/ops', 'acme/docs']);
      await page.click('[data-agent-undo]');
      await expect.poll(credOf).toEqual(['acme/api', 'acme/web', 'acme/ops']);
      expect(await proposals()).toEqual([]);

      // Off: taking away is in force at once: the grant and the credential only it used are gone
      await open('fixer');
      await page.click(`${row('gh-tools')} [data-tool-level=off]`);
      expect(await saveNote('now')).toBe('In force at once');
      await page.click('[data-agent-save]');
      await page.waitForSelector('[data-agent-undo-bar]');
      const after = await agentDoc('fixer');
      expect(after.tools).toBeUndefined();
      expect(after.credentials).toBeUndefined();

      // Advanced keeps the fine-grained form for single tools of a server; access to something new is Connect a system
      await open('reviewer');
      expect(await page.getAttribute(`${row('gh-tools')}`, 'data-level')).toBe('read');
      await page.click('[data-agent-connect-open]');
      await ddPick(page, '[data-agent-connect-pick]', 'ToolServer/gh-mcp');
      await page.fill('[data-agent-connect-verbs]', 'get_*');
      await page.click('[data-agent-connect]');
      await page.waitForSelector('.toast.on >> text=waits for approval');
      ps = await proposals();
      expect(await pendingOf('reviewer', 'gh-mcp')).toMatchObject({ level: 'custom', allow: ['get_*'] });
      expect(await page.getAttribute('[data-agent-new-connect] a', 'href')).toBe('#connections/add?agent=reviewer');
      for (const p of ps.filter((x) => x.name === 'reviewer')) await post(`/api/settings/proposals/${p.id}/reject`, { comment: 'test only' });

      // the tiles say which tools at which level
      await page.goto(`${w.url}/#settings/ai/agents`);
      await page.waitForSelector('[data-agent-card="reviewer"] [data-agent-tools-line]');
      expect(await page.textContent('[data-agent-card="reviewer"] [data-agent-tools-line]')).toBe('Tools: gh-tools (read)');
      expect(await page.textContent('[data-agent-card="fixer"] [data-agent-tools-line]')).toBe('Tools: none');

      // the chat: words make a card, only Apply changes something (the same change as the switch, a proposal)
      await page.goto(`${w.url}/#inbox/needs`);
      const say = async (text: string) => { await page.waitForSelector('[data-chatpanel] #chatbox'); await page.fill('[data-chatpanel] #chatbox', text); await page.press('[data-chatpanel] #chatbox', 'Enter'); };
      await say('дай агенту fixer доступ к github на запись');
      await page.waitForSelector('[data-chatpanel] [data-agent-tools-card="fixer:gh-tools:write"] [data-agent-tools-w1]');
      expect((await proposals()).filter((p) => p.name === 'fixer')).toEqual([]);
      await say('give fixer GitHub access');
      const card = '[data-chatpanel] [data-agent-tools-card="fixer:gh-tools:read"]';
      await page.waitForSelector(`${card} [data-agent-tools-apply]`);
      expect(await page.textContent(card)).toContain('GitHub CLI: read pull requests');
      expect((await proposals()).filter((p) => p.name === 'fixer')).toEqual([]);
      await page.click(`${card} [data-agent-tools-apply]`);
      await page.waitForSelector(`${card} [data-agent-tools-done=proposed]`);
      ps = await proposals();
      expect(ps.map((p) => p.name)).toContain('fixer');
      expect(await pendingOf('fixer', 'gh-tools')).toMatchObject({ level: 'read', allow: ['read', 'inspect'] });

      // a 390 px phone: the rows keep inside the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await open('reviewer');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot('agent-tools-390-haze');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
