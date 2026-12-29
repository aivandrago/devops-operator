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
    const w = await toolsWorld();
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
      const open = async (n: string) => { await page.goto(`${w.url}/#settings/ai/agents/${n}`); await page.waitForSelector(`[data-agent-page="${n}"] ~ [data-blk=access] [data-tool-row="gh-tools"]`); };
      const row = (s: string) => `[data-tool-row="${s}"]`;
      const shot = async (name: string) => {
        if (!SHOTS) return;
        await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
        await page.screenshot({ path: join(SHOTS, `${PRE}${name}.png`), fullPage: true });
      };

      if (SHOTS) { await page.goto(`${w.url}/#settings/ai/agents`); await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); }
      // the agent without tools: every server of the profile is a row with a plain line and a switch, the own cluster built in
      await open('fixer');
      expect(await page.$$eval('[data-tool-row]', (xs) => xs.map((x) => `${x.getAttribute('data-tool-row')}:${x.getAttribute('data-level')}`))).toEqual(['gh-mcp:off', 'gh-tools:off', 'cluster:off']);
      expect(await page.textContent(`${row('gh-tools')} [data-tool-line]`)).toBe('GitHub CLI: read pull requests, issues, CI runs and logs · in Connections →');
      expect(await page.locator(`${row('cluster')}[data-builtin]`).count()).toBe(1);
      expect(await page.getAttribute(`${row('gh-tools')} [data-tool-level=off]`, 'aria-pressed')).toBe('true');
      // no free-text target as the first thing: the old form is folded under Advanced
      expect(await page.locator('[data-agent-new-target]').count()).toBe(0);
      // the MCP server has no sign-in: the row links to Connect a system for GitHub and this agent; no access is made here
      expect(await page.textContent(`${row('gh-mcp')} [data-tool-signin=missing]`)).toContain('Needs a GitHub sign-in');
      expect(await page.getAttribute(`${row('gh-mcp')} [data-tool-signin-connect]`, 'href')).toBe('#connect/github?agent=fixer');
      expect(await page.textContent(`${row('gh-mcp')} [data-tool-signin-connect]`)).toBe('Connect GitHub');
      expect(await page.locator('[data-tool-signin-machine], [data-tool-signin-token]').count()).toBe(0);
      expect(await page.locator(`${row('gh-tools')} [data-tool-signin]`).count()).toBe(0);
      // each row says which connection it is in
      expect(await page.getAttribute(`${row('gh-tools')} [data-tool-connection]`, 'href')).toBe('#connections/github');
      await shot('agent-tools-1440-haze');

      // Read: one click, nothing typed; more access, so a proposal with exactly the read tools and the worker's sign-in
      await page.click(`${row('gh-tools')} [data-tool-level=read]`);
      await page.waitForSelector('.toast.on >> text=waits for approval');
      await page.waitForSelector(`${row('gh-tools')} [data-tool-pending]`);
      expect(await page.textContent(`${row('gh-tools')} [data-tool-pending]`)).toContain('Proposed — waits for approval');
      expect(await page.getAttribute(`${row('gh-tools')} [data-tool-pending-link]`, 'href')).toBe('#inbox/config');
      let ps = await proposals();
      expect(ps.map((p) => `${p.kind}/${p.name}`)).toEqual(['Agent/fixer']);
      expect(await pendingOf('fixer', 'gh-tools')).toEqual({ id: ps[0]!.id, level: 'read', allow: ['read', 'inspect'] });
      expect(JSON.stringify(ps[0]!.diff)).toMatch(/credentials[\s\S]*gh-app/);
      expect((await agentDoc('fixer')).tools).toBeUndefined();
      expect((await post(`/api/settings/proposals/${ps[0]!.id}/reject`, { comment: 'next: read + write' })).status()).toBe(200);

      // Read + write: the write tools too, and the row says they still wait for approval (W1 for a person)
      await open('fixer');
      await page.click(`${row('gh-tools')} [data-tool-level=write]`);
      await page.waitForSelector(`${row('gh-tools')} [data-tool-pending]`);
      expect(await page.isVisible(`${row('gh-tools')} [data-tool-w1=on]`)).toBe(true);
      expect(await page.textContent(`${row('gh-tools')} [data-tool-w1]`)).toContain('Writes still go through approval steps');
      expect(await page.textContent(`${row('gh-tools')} [data-tool-w1]`)).toContain('merge W1');
      ps = await proposals();
      expect(await pendingOf('fixer', 'gh-tools')).toMatchObject({ level: 'write', allow: ['read', 'inspect', 'push', 'merge'] });
      // two-person rule off here: approved, in force
      expect((await post(`/api/settings/proposals/${ps[0]!.id}/approve`, {})).status()).toBe(200);
      await open('fixer');
      await page.waitForSelector(`${row('gh-tools')}[data-level=write] [data-tool-w1=on]`);
      expect(await page.getAttribute(`${row('gh-tools')} [data-tool-level=write]`, 'aria-pressed')).toBe('true');

      // only these repositories: chips from the credential, none picked = all it allows; pick one and save
      const scope = `${row('gh-tools')} [data-tool-scope]`;
      expect(await page.$$eval(`${scope} [data-scope-repo]`, (xs) => xs.map((x) => x.getAttribute('data-scope-repo')))).toEqual(['acme/api', 'acme/ops', 'acme/web']);
      expect(await page.textContent(`${scope} [data-scope-note]`)).toContain('every repository gh-app allows');
      await page.click(`${scope} [data-scope-repo="acme/web"]`);
      await page.click(`${scope} [data-scope-save]`);
      await page.waitForSelector('.toast.on');
      await expect.poll(async () => (await pendingOf('fixer', 'gh-tools'))?.repositories ?? (await agentDoc('fixer')).tools?.[0]?.repositories ?? null).toEqual(['acme/web']);
      for (const p of (await proposals()).filter((x) => x.name === 'fixer')) await post(`/api/settings/proposals/${p.id}/approve`, {});
      await open('fixer');
      await page.waitForSelector(`${scope} [data-scope-repo="acme/web"][aria-pressed=true]`);
      if (SHOTS) await shot('agent-tools-on-1440-haze');

      // Off: at once, the grant and the credential only it used are gone
      await page.click(`${row('gh-tools')} [data-tool-level=off]`);
      await page.waitForSelector(`${row('gh-tools')}[data-level=off]`);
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
      expect(await page.getAttribute('[data-agent-new-connect] a', 'href')).toBe('#connect?agent=reviewer');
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
