/**
 * The service of a task on its page, in a real browser: a task from MCP with no repository, project or labels shows
 * "dop suggests dop: mentions mcp, server, dop" with how sure, nothing applied until **Use dop**; then "set by anna",
 * kept after a reload; the picker lists the services by team and changes it again. A task the chat creates when the
 * person asks carries the service they named. A stubbed model. DOP_SHOTS=<dir> writes the previews (1440 and 390 px).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, ChatDirect, ChatService, KnowledgeView, Operator, ScriptedModel, Settings, stepAt, totp, type AgentRequest } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Service', 'dop')}spec: { title: DOP Operator, team: platform, description: "The operator itself: dashboard, chat, tasks and its MCP server" }`,
  `${H('Service', 'dop-sandbox')}spec: { title: DOP sandbox, team: platform, description: "A test copy of the operator" }`,
  `${H('Service', 'site')}spec: { title: Public site, team: platform }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, description: "Invoices and payments" }`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
].join('\n---\n');

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-tsvc-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), TREE);
  const store = new SqliteStateStore(':memory:');
  const settings = new Settings({ config: new ConfigStore(':memory:'), store, workspace: 'acme', load: (overrides) => loadCatalogue(join(dir, 'agents'), { overrides }) });
  const cat = settings.catalogue;
  expect(cat.invalid).toEqual([]);
  const know = store.knowledge('acme');
  const knowledge = new KnowledgeView({ store, know, catalogue: () => settings.catalogue, workspace: 'acme' });
  const agent = (r: AgentRequest) => {
    const id = /Their new question \(message (\d+)\)/.exec(r.prompt)?.[1] ?? '0';
    return /create a dop task/.test(r.prompt)
      ? { calls: [{ tool: 'create_task', input: { message: id, explicit: 'yes', title: 'Restart the dop MCP server', body: 'tools/list answers 500', service: 'dop' } }], text: 'Created the task.' }
      : { calls: [], text: 'ok' };
  };
  const model = new ScriptedModel({ structured: {}, agent });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't', knowledge: know });
  let direct: ChatDirect | undefined;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, direct: () => direct });
  direct = new ChatDirect({
    store, workspace: 'acme', catalogue: () => cat, solo: () => true, services: () => knowledge,
    tasks: {
      open: (by, i) => { const key = `CHAT-${store.listTasks().filter((t) => t.key.startsWith('CHAT-')).length + 1}`; op.intake({ key, title: i.title, body: i.body, requester: by }, 'chat'); return { key }; },
      stop: (key, by, reason) => op.stop(key, by, reason),
      state: (key) => store.getTask(key)?.state,
    },
  });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const users = new ApiUsers(join(dir, 'users.json'));
  const secret = users.add('anna', ['platform-lead']).secret;
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', settings, tokens, users, soloOwner: 'anna', knowledge, chat, chatDirect: direct, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  // tasks from MCP: no repository, no project, no labels; their words name dop
  op.intake({ key: 'MCP-14', title: 'The MCP server of dop answers 500', body: 'tools/list fails since this morning', requester: 'mcp:claude' }, 'mcp:claude');
  op.intake({ key: 'MCP-15', title: 'dop MCP server: rotate its token', requester: 'mcp:claude' }, 'mcp:claude');
  return { api, store, secret };
}

describe.runIf(!!PW)('the service of a task', () => {
  it('suggested, Use applies it, set by the person and kept; the picker by team; the chat\'s task carries it', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      expect((await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code: totp(w.secret, stepAt(Date.now())) } })).status()).toBe(200);
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      if (SHOTS) mkdirSync(SHOTS, { recursive: true });

      // no rule matched: dop suggests one, with why and how sure; nothing is applied by showing it
      await page.goto(`${url}/#task/MCP-14`);
      await page.waitForSelector('[data-service-suggest=dop]');
      expect(await page.getAttribute('[data-service-line]', 'data-service-line')).toBe('');
      expect(await page.textContent('[data-service-suggest]')).toMatch(/dop suggests dop \(DOP Operator\): mentions .*mcp.*dop/);
      expect(await page.getAttribute('[data-service-suggest]', 'data-confidence')).toBe('high');
      expect(await page.textContent('[data-service-sure]')).toBe('confidence: high');
      expect(await page.textContent('[data-service-suggest]')).toContain('not applied until you choose');
      expect(w.store.auditOf(['task.service'], { task: 'MCP-14' }).every((r) => r.actor === 'core')).toBe(true);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-service-suggest-1440.png') });

      // Use dop: set by the person, kept after a reload
      await page.click('[data-service-use=dop]');
      await page.waitForSelector('[data-service-line=dop] [data-service-by=anna]');
      expect(await page.textContent('[data-service-line]')).toContain("set by anna");
      expect(await page.locator('[data-service-suggest]').count()).toBe(0);
      expect(w.store.auditOf(['task.service'], { task: 'MCP-14' }).at(-1)).toMatchObject({ actor: 'anna', data: { service: 'dop', via: 'suggestion' } });
      await page.reload();
      await page.waitForSelector('[data-service-line=dop] [data-service-by=anna]');

      // the picker: the services by team, "no service" first; another pick is recorded too
      await page.click('[data-task-service] > .dd-btn');
      await page.waitForSelector('.dd-pop [role=option]');
      expect(await page.$$eval('.dd-pop .dd-g', (xs) => xs.map((x) => x.textContent))).toEqual(['Payments', 'Platform']);
      expect(await page.locator('.dd-pop [role=option]').first().textContent()).toContain('no service');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-service-picker-1440.png') });
      await page.click('.dd-pop [role=option]:has-text("ledger")');
      await page.waitForSelector('[data-service-line=ledger] [data-service-by=anna]');
      expect(w.store.auditOf(['task.service'], { task: 'MCP-14' }).at(-1)).toMatchObject({ actor: 'anna', data: { service: 'ledger', via: 'dashboard', from: 'dop' } });
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-service-set-1440.png') });

      // Pick another opens the list; on a phone the line and the suggestion stay inside the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => !document.querySelector('#toast.on'), undefined, { timeout: 15_000 });
      await page.waitForTimeout(400); // the toast fades out
      await page.goto(`${url}/#task/MCP-15`);
      await page.waitForSelector('[data-service-suggest=dop]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      if (SHOTS) { await page.evaluate(() => document.getElementById('toast')?.classList.remove('on')); await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS, 'task-service-suggest-390.png') }); }
      await page.click('[data-service-other]');
      await page.waitForSelector('.dd-pop [role=option]');
      if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS, 'task-service-picker-390.png') }); }
      await page.keyboard.press('Escape');
      expect(w.store.auditOf(['task.service'], { task: 'MCP-15' }).every((r) => r.actor === 'core')).toBe(true);

      // the chat creates a task when the person asks; the service they named goes with it
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${url}/`);
      await page.waitForSelector('[data-chatpanel] #chatbox');
      await page.fill('[data-chatpanel] #chatbox', 'create a dop task: the dop MCP server answers 500, restart it');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await expect.poll(() => w.store.getTask('CHAT-1')?.key ?? null, { timeout: 15_000 }).toBe('CHAT-1');
      await page.goto(`${url}/#task/CHAT-1`);
      await page.waitForSelector('[data-service-line=dop] [data-service-by=anna]');
      expect(await page.textContent('[data-service-line]')).toContain('(chat)');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-service-chat-1440.png') });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
