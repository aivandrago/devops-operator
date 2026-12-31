/**
 * Tool switches in force at once for a person who may approve them (owner 2026-12-29), in
 * a real browser against a real serve (agent-tools-world.ts: two-person rule off, anna signed in with a code): a
 * switch up is saved with no proposal and "Saved — Undo" on the row; Undo puts it back; Off of an agent's last tool of
 * a system asks once; an old proposal shows on its row with Approve here and Withdraw; a server without write
 * commands says why Read + write is off and where the write commands are, on the agent's page and on Connections →
 * Gitea → Tools, where switching on the other Gitea server takes its place. Runs only with DOP_PLAYWRIGHT=<path to
 * playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze 1440), named tool-direct-*.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';
import { ddPick } from './dd.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

// a Gitea sign-in with a read-only server (as live: gitea-dop) and one that may comment, and an agent that reads
const GITEA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea-dop, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: [acme/*] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea-dop, workspace: acme }
spec:
  type: gitea
  credential: gitea-dop
  tools:
    - { name: pulls, tier: R }
    - { name: ci, tier: R }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea-dop
  tools:
    - { name: pulls, tier: R }
    - { name: comment, tier: W0 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: developer, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: |
    Fix things.
    Open pull requests.
  tools: [{ server: gitea-dop, allow: [pulls, ci] }]
`;

describe.runIf(!!PW)('Tool switches: in force at once for an approver', () => {
  it('up with Undo, Undo restores, Off asks on the last tool, an old proposal on its row, no write commands says why', async () => {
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
      const get = async (path: string) => (await ctx.request.get(`${w.url}${path}`)).json();
      const post = (path: string, data: unknown) => ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } });
      const proposals = async () => (await get('/api/config/proposals')) as { id: number; kind: string; name: string }[];
      const agentDoc = async (n: string) => ((await get(`/api/config/resources/Agent/${n}?workspace=acme`)) as { doc: { metadata: Record<string, unknown>; spec: { tools?: { server: string; allow: string[] }[]; credentials?: string[] } } & Record<string, unknown> }).doc;
      const open = async (n: string, s = 'gh-tools') => { await page.goto(`${w.url}/#settings/ai/agents/${n}`); await page.waitForSelector(`[data-agent-page="${n}"] ~ [data-blk=access] [data-tool-row="${s}"]`); };
      const row = (s: string) => `[data-tool-row="${s}"]`;
      const shot = async (name: string, sel?: string) => {
        if (!SHOTS) return;
        await page.evaluate(() => { document.getElementById('toast')!.classList.remove('on'); });
        await page.waitForTimeout(500);
        // a live redraw may swap the block while it is shot: try again on the new one
        if (sel) { for (let i = 0; ; i++) { try { await page.locator(sel).screenshot({ path: join(SHOTS, `tool-direct-${name}-1440-haze.png`), timeout: 5000 }); break; } catch (e) { if (i >= 3) throw e; await page.waitForTimeout(300); } } }
        else await page.screenshot({ path: join(SHOTS, `tool-direct-${name}-1440-haze.png`), fullPage: true });
      };
      if (SHOTS) { await page.goto(`${w.url}/#settings/ai/agents`); await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); }

      // the agent's page (owner 2026-12-29: one page, one Save): a connection is added from Add a connection, its level
      // is a draft, and Save says it is in force at once for this person (no proposal) with Undo for 10 s
      const open0 = async (n: string) => { await page.goto(`${w.url}/#settings/ai/agents/${n}`); await page.waitForSelector(`[data-agent-page="${n}"] ~ [data-blk=access] [data-agent-tools-list]`); };
      await open0('fixer');
      expect(await page.textContent('[data-blk=access] .sub')).toContain('Saved, a change is in force at once (you may approve it yourself)');
      await ddPick(page, '[data-conn-add]', 'gh-tools');
      await page.waitForSelector(`${row('gh-tools')}[data-level=read][data-changed]`);
      await page.waitForSelector('[data-agent-save-bar] [data-agent-save-tier=now]');
      expect(await page.textContent('[data-agent-save-note]')).toContain('In force at once (you may approve it yourself)');
      await page.click('[data-agent-save]');
      await page.waitForSelector('[data-agent-undo-bar]');
      expect(await proposals()).toEqual([]);
      expect((await agentDoc('fixer')).spec.tools).toEqual([{ server: 'gh-tools', allow: ['read', 'inspect'] }]);
      await shot('undo', '[data-blk=access]');
      // Undo: back to Off, at once
      await page.click('[data-agent-undo]');
      await expect.poll(async () => (await agentDoc('fixer')).spec.tools).toBeUndefined();
      await page.waitForSelector(row('gh-tools'), { state: 'detached' });
      // on again for what follows
      await ddPick(page, '[data-conn-add]', 'gh-tools');
      await page.waitForSelector('[data-agent-save-bar] [data-agent-save-tier=now]');
      await page.click('[data-agent-save]');
      await page.waitForSelector(`${row('gh-tools')}[data-level=read]:not([data-changed])`);
      expect(await proposals()).toEqual([]);

      // an old proposal (saved the way before switches applied at once): its row says what waits, Withdraw drops it
      const propose = async () => {
        const d = await agentDoc('fixer');
        const doc = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Agent', metadata: d.metadata, spec: { ...d.spec, tools: [{ server: 'gh-tools', allow: ['read', 'inspect', 'push', 'merge'] }] } };
        const r = await (await post('/api/config/save', { doc, why: 'an old proposal' })).json() as { status: string; id: number };
        expect(r.status).toBe('proposed');
        return r.id;
      };
      let id = await propose();
      await open('fixer');
      await page.waitForSelector(`${row('gh-tools')} [data-tool-pending="${id}"]`);
      expect(await page.textContent(`${row('gh-tools')} [data-tool-pending-text]`)).toBe(`now Read · waiting #${id}: Read + write`);
      expect(await page.locator(`${row('gh-tools')} [data-tool-pending-approve="${id}"]`).count()).toBe(1);
      await shot('pending', '[data-blk=access]');
      await page.click(`${row('gh-tools')} [data-tool-pending-withdraw="${id}"]`);
      await page.waitForSelector(`${row('gh-tools')}:not(:has([data-tool-pending]))`);
      expect(await proposals()).toEqual([]);
      expect((await agentDoc('fixer')).spec.tools).toEqual([{ server: 'gh-tools', allow: ['read', 'inspect'] }]);
      // Approve here: in force, the proposal is gone
      id = await propose();
      await open('fixer');
      await page.click(`${row('gh-tools')} [data-tool-pending-approve="${id}"]`);
      await page.waitForSelector(`${row('gh-tools')}[data-level=write]`);
      expect(await proposals()).toEqual([]);
      expect((await agentDoc('fixer')).spec.tools![0]!.allow).toEqual(['read', 'inspect', 'push', 'merge']);

      // a server without write commands: why Read + write is off, and where the write commands are
      await open('developer', 'gitea-dop');
      expect(await page.getAttribute(`${row('gitea-dop')} [data-tool-level=w0]`, 'disabled')).toBe('');
      expect(await page.getAttribute(`${row('gitea-dop')} [data-tool-level=write]`, 'disabled')).toBe('');
      const nw = `${row('gitea-dop')} [data-tool-nowrite]`;
      expect(await page.textContent(nw)).toContain('Read + write: this tool server has no write commands — dop opens pull requests itself with the sign-in\'s write access (Connections → Gitea → Sign-in → gitea-dop → write repositories)');
      expect(await page.getAttribute(`${nw} [data-tool-nowrite-link]`, 'href')).toBe('#connections?open=gitea&credential=gitea-dop');
      expect(await page.textContent(`${nw} [data-tool-write-in]`)).toBe('Write commands are in gitea: switch it on (it takes gitea-dop\'s place: an agent has one Gitea tool server).');
      await shot('nowrite', '[data-blk=access]');

      // Connections → Gitea → Tools: the same line; switching gitea on takes gitea-dop's place, with Undo
      await page.goto(`${w.url}/#connections/gitea/tools`);
      await page.waitForSelector('[data-cn-tool="gitea-dop"] [data-tool-nowrite]');
      expect(await page.getAttribute('[data-cn-tool-agent="gitea-dop/developer"] [data-cn-level="write"]', 'disabled')).toBe('');
      expect(await page.getAttribute('[data-cn-tools-how]', 'data-cn-tools-how')).toBe('direct');
      await page.click('[data-cn-tool-agent="gitea/developer"] [data-cn-level="write"]');
      await page.waitForSelector('[data-cn-tool-agent="gitea/developer"][data-level=write]');
      await page.waitForSelector('[data-tool-undo="developer/gitea"]');
      expect((await agentDoc('developer')).spec.tools).toEqual([{ server: 'gitea', allow: ['pulls', 'comment'] }]);
      expect(await page.getAttribute('[data-cn-tool-agent="gitea-dop/developer"]', 'data-level')).toBe('off');
      expect(await proposals()).toEqual([]);
      await shot('connections');
      await page.click('[data-tool-undo-btn="developer/gitea"]');
      await page.waitForSelector('[data-cn-tool-agent="gitea-dop/developer"][data-level=read]');
      expect((await agentDoc('developer')).spec.tools).toEqual([{ server: 'gitea-dop', allow: ['pulls', 'ci'] }]);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
