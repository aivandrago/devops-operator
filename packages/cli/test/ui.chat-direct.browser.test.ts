/**
 * The chat creates when you ask (chat-direct.ts), in a real browser: a person signed in with a one-time code writes
 * "create an issue in acme/infra …" in the Inbox chat; the answer shows the issue with its link, "Created at your
 * request in this chat" and Undo; Undo closes it and the card says so. Settings → Rules & approvals has the person's
 * switch "Chat creates issues when I ask" (on in a solo owner profile). A stubbed model and a fake Gitea.
 * DOP_SHOTS=<dir> writes the previews. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, ChatDirect, ChatIssues, ChatService, GiteaIssues, Operator, Outbox, ScriptedModel, Settings, stepAt, totp, type AgentRequest, type GiteaHttp } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const LOGIN = JSON.stringify({ url: 'https://git.example.com', token: 'c'.repeat(40) });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-direct-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const store = new SqliteStateStore(':memory:');
  // the Settings pages read the resources through it (Rules & approvals has the switch)
  const settings = new Settings({ config: new ConfigStore(':memory:'), store, workspace: 'acme', load: (overrides) => loadCatalogue(join(dir, 'agents'), { overrides }) });
  const cat = settings.catalogue;
  expect(cat.invalid).toEqual([]);
  const g = { posts: 0, closed: [] as string[] };
  const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(json) });
  const f: GiteaHttp = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    if (init.method === 'POST' && path === '/repos/acme/infra/issues') { g.posts++; return ok({ number: 41, html_url: 'https://git.example.com/acme/infra/issues/41' }, 201); }
    if (init.method === 'POST' && /\/comments$/.test(path)) return ok({ id: 1 }, 201);
    if (init.method === 'PATCH' && path === '/repos/acme/infra/issues/41') { g.closed.push(path); return ok({ number: 41, state: 'closed' }); }
    return ok({ message: 'not found' }, 404);
  };
  const agent = (r: AgentRequest) => {
    const id = /Their new question \(message (\d+)\)/.exec(r.prompt)?.[1] ?? '0';
    return /create an issue/.test(r.prompt)
      ? { calls: [{ tool: 'create_issue', input: { message: id, explicit: 'yes', title: 'Raise the memory limit of web', body: '## What\n\nRaise it to 512Mi.', target: 'gitea:acme/infra' } }], text: 'Created acme/infra#41.' }
      : { calls: [], text: 'web-1 is OOMKilled 7 times a day.' };
  };
  const model = new ScriptedModel({ structured: {}, agent });
  let issues: ChatIssues | undefined;
  let direct: ChatDirect | undefined;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, issues: () => !!issues?.targets().length, direct: () => direct });
  const outbox = new Outbox({ store, workspace: 'acme' });
  issues = new ChatIssues({
    store, workspace: 'acme', catalogue: () => cat, chat, outbox, model, writes: () => true, trackers: () => [],
    gitea: { repos: () => [{ repo: 'acme/infra', intake: 'gitea-issues', labels: ['dop'] }], issues: (repo) => (repo === 'acme/infra' ? new GiteaIssues({ repository: repo, auth: async () => LOGIN, fetch: f }) : undefined) },
  });
  direct = new ChatDirect({ store, workspace: 'acme', catalogue: () => cat, issues: () => issues, solo: () => true });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const users = new ApiUsers(join(dir, 'users.json'));
  const secret = users.add('anna', ['platform-lead']).secret;
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', settings, tokens, users, soloOwner: 'anna', chat, chatIssues: issues, chatDirect: direct, outbox, trackersWrite: () => true, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, store, g, secret };
}

describe.runIf(!!PW)('the chat creates when you ask', () => {
  it('"create an issue in acme/infra" → Issue created, link, "at your request", Undo → closed', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      // signed in with the one-time code: a person, who may ask the chat to create directly
      expect((await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code: totp(w.secret, stepAt(Date.now())) } })).status()).toBe(200);
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${url}/`);
      await page.waitForSelector('[data-chatpanel] #chatbox');
      await page.fill('[data-chatpanel] #chatbox', 'create an issue in acme/infra: raise the memory limit of web');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      const card = '[data-chatpanel] [data-issue="acme/infra#41"][data-direct]';
      await page.waitForSelector(card);
      expect(await page.getAttribute(`${card} [data-issue-link]`, 'href')).toBe('https://git.example.com/acme/infra/issues/41');
      expect(await page.textContent(`${card} [data-direct-state=created]`)).toContain('Created at your request in this chat');
      expect(w.g.posts).toBe(1);
      expect(w.store.auditOf(['chat.direct.created'])).toHaveLength(1);
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, 'chat-direct-1440.png') }); }
      await page.click(`${card} [data-direct-undo]`);
      await page.waitForSelector(`[data-chatpanel] [data-issue="acme/infra#41"][data-state=undone] [data-direct-state=undone]`);
      expect(w.g.closed).toEqual(['/repos/acme/infra/issues/41']);
      expect(await page.textContent('[data-chatpanel] [data-issue="acme/infra#41"] .pill')).toBe('Issue closed (undone)');

      // Settings → Access → Rules & approvals → Chat: the person's own switch, on by default in a solo owner profile
      await page.goto(`${url}/#settings/access/rules/chat`);
      await page.waitForSelector('[data-direct-block] [data-direct-switch]');
      expect(await page.isChecked('[data-direct-block] [data-direct-switch]')).toBe(true);
      expect(await page.textContent('[data-direct-block] [data-direct-places]')).toContain('every place this profile can file in');
      await page.uncheck('[data-direct-block] [data-direct-switch]');
      await page.waitForSelector('[data-direct-block] [data-direct-setting=off]');
      expect(w.store.auditOf(['chat.direct.setting']).map((r) => [r.actor, (r.data as { on: boolean }).on])).toEqual([['anna', false]]);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
