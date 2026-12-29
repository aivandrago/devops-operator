/**
 * The chat's cost and budgets, in a real browser (chat.ts, chat-budget.ts, task-budget.ts): a reply that reaches its
 * cost limit is a card with what happened and Continue (+$2), never the SDK's raw error; Continue goes on once. Asked to
 * raise a budget, the chat drafts a card with the scope and each value before → after; only Apply changes it: this task
 * only (a raise, then Retry is offered) or all tasks (a Policy change). A task its budget stopped has "Raise this task's
 * budget by $N" on its page. A stubbed model. DOP_SHOTS=<dir> writes the previews (1440, theme haze). Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, ChatBudget, ChatService, Operator, Settings, accessSettings, recordUsage, stepAt, taskBudgetExtra, totp, type AgentRequest, type AgentResult, type ModelPort } from '@devops-operator/core';
import { loadCatalogue, type Policy } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-chat-smarter-'));
  const a = join(dir, 'agents');
  cpSync(EXAMPLES, a, { recursive: true });
  writeFileSync(join(a, 'policy.yaml'), readFileSync(join(a, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', 'spec:\n  approvals: { twoPerson: false }\n  environments:\n    dev:'));
  const store = new SqliteStateStore(':memory:');
  const settings = new Settings({ config: new ConfigStore(':memory:'), store, workspace: 'acme', load: (overrides) => loadCatalogue(a, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let capped = 0;
  const ok = (text: string, r: AgentRequest): AgentResult => ({ ok: true, text, usage: { costUsd: 0.2, model: r.model }, denied: [] });
  const model: ModelPort = {
    structured: async () => { throw new Error('no structured call here'); },
    agent: async (r) => {
      const q = r.prompt.split('new question').at(-1) ?? '';
      const tool = (name: string, input: Record<string, string>) => r.tools.find((t) => t.name === name)!.run(input, new AbortController().signal).then((o) => ok(`The card is below: ${o.text.split('.')[0]}.`, r));
      if (/Your last reply to this question stopped/.test(r.prompt)) return ok('The disk of web-1 is at 62% now (read just now); the 83% in step look was from 14:02.', r);
      if (/disk/.test(q) && !capped++) return { ok: false, text: '', error: 'budget', usage: { costUsd: 2.01, model: r.model }, denied: [] };
      if (/this task/.test(q)) return tool('propose_budget', { scope: 'task', task: 'MCP-14', add: '5', why: 'MCP-14 needs one more run of its check step' });
      if (/all tasks/.test(q)) return tool('propose_budget', { scope: 'all', usdPerTask: '8', usdPerDay: '40', usdPerReply: '3', why: 'the release week needs more per task and per day' });
      return ok('ok', r);
    },
  };
  const budget = new ChatBudget({ store, workspace: 'acme', catalogue: () => settings.catalogue, settings: () => accessSettings(settings, store) });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, budget: () => budget, twoPerson: false });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const users = new ApiUsers(join(dir, 'users.json'));
  const secret = users.add('anna', ['platform-lead']).secret;
  const op = new Operator({ store, catalogue: settings.catalogue, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, workspace: 'acme', settings, tokens, users, soloOwner: 'anna', twoPerson: false, chat, chatBudget: budget, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  // a task its own budget stopped between two steps
  store.upsertTask({ key: 'MCP-14', workspace: 'acme', title: 'MCP: a read tool list_pods', state: 'Blocked' });
  store.addPlan('MCP-14', [{ id: 'look', do: 'read the pods', tier: 'R' }, { id: 'check', do: 'check the tool', tier: 'R' }]);
  store.setStep({ task: 'MCP-14', step: 'look', planVersion: 1, tier: 'R', state: 'done', result: { text: 'disk 83%' } });
  recordUsage(store, { costUsd: 5.1, model: 'm' }, 'execute', 'MCP-14');
  store.audit({ task: 'MCP-14', actor: 'core', kind: 'task.state', data: { to: 'Blocked', reason: 'task budget of $5 is spent' } });
  const policy = () => (settings.catalogue.find('Policy', 'default', 'acme')?.resource as Policy).spec;
  return { api, store, secret, policy };
}

describe.runIf(!!PW)('the cost of a reply and budgets from the chat', () => {
  it('cost limit → Continue (+$2); "raise this task" → Apply → Retry; "all tasks" → the Policy; the task page\'s raise button', async () => {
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
      await page.addInitScript(() => localStorage.setItem('dop-theme', 'haze'));
      if (SHOTS) mkdirSync(SHOTS, { recursive: true });
      // a preview: the chat may draw again meanwhile (its events), so it tries again on a new element
      const shot = async (sel: string, file: string, before?: () => Promise<void>) => {
        if (!SHOTS) return;
        if (before) await before();
        await page.screenshot({ path: join(SHOTS, `${file}-1440-haze.png`) });
        for (let i = 0; i < 8; i++) { try { if (before) await before(); await page.locator(sel).first().screenshot({ path: join(SHOTS, `${file}-card.png`), timeout: 2000 }); return; } catch { await page.waitForTimeout(250); } }
      };
      const ask = async (text: string) => { await page.fill('[data-chatpanel] #chatbox', text); await page.press('[data-chatpanel] #chatbox', 'Enter'); };

      // the task page: its budget stopped it; the fix has the raise button
      await page.goto(`${url}/#task/MCP-14`);
      await page.waitForSelector('[data-failure-code=budget-spent] [data-raise-budget="MCP-14"]');
      expect(await page.textContent('[data-raise-budget="MCP-14"]')).toBe('Raise this task\'s budget by $5.00');
      await shot('[data-failure-code=budget-spent]', 'task-raise-budget');

      // a reply at its cost limit: the card, never the raw error
      await page.goto(`${url}/`);
      await page.waitForSelector('[data-chatpanel] #chatbox');
      await ask('why is the disk of web-1 full?');
      const cap = '[data-chatpanel] [data-capped][data-state=open]';
      await page.waitForSelector(cap);
      const capText = await page.textContent(cap);
      expect(capText).toContain('This reply stopped at $2.00');
      expect(capText).toContain('spent $2.01');
      expect(capText).not.toContain('Claude Code returned');
      expect(await page.textContent(`${cap} [data-capped-continue]`)).toBe('Continue (+$2.00)');
      await shot(cap, 'budget-cap');
      await page.click(`${cap} [data-capped-continue]`);
      await page.waitForSelector('[data-chatpanel] [data-capped][data-state=continued]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-chatpanel] .msg.agent')].some((m) => (m.textContent || '').includes('62% now')));

      // this task only: before → after, Apply raises it, Retry is offered
      await ask('raise the budget of this task MCP-14');
      const tcard = '[data-chatpanel] [data-cbudget][data-scope=task][data-state=waiting]';
      await page.waitForSelector(tcard);
      expect(await page.textContent(`${tcard} [data-cbudget-scope]`)).toBe('This task only: MCP-14');
      expect(await page.textContent(`${tcard} [data-cbudget-field=task]`)).toBe('Budget of this task$5.00→$10.00');
      expect(taskBudgetExtra(w.store, 'MCP-14')).toBe(0);
      await shot(tcard, 'budget-proposal-task');
      await page.click(`${tcard} [data-cbudget-apply]`);
      await page.waitForSelector('[data-chatpanel] [data-cbudget][data-scope=task][data-state=applied] [data-cbudget-retry]');
      expect(taskBudgetExtra(w.store, 'MCP-14')).toBe(5);

      // all tasks: a Policy change, applied by the solo owner's click
      await ask('raise the budgets for all tasks');
      const acard = '[data-chatpanel] [data-cbudget][data-scope=all][data-state=waiting]';
      await page.waitForSelector(acard);
      expect(await page.textContent(`${acard} [data-cbudget-scope]`)).toBe('All tasks · Policy default');
      expect(await page.locator(`${acard} [data-cbudget-field]`).count()).toBe(3);
      expect(await page.textContent(`${acard} [data-cbudget-field="budgets.usdPerDay"]`)).toBe('Budget per day$30.00→$40.00');
      expect(await page.textContent(`${acard} [data-cbudget-field="chat.usdPerReply"]`)).toBe('Cost limit of one chat reply$2.00→$3.00');
      expect(w.policy().budgets).toEqual({ usdPerTask: 5, usdPerDay: 30 });
      await shot(acard, 'budget-proposal-all', async () => { await page.evaluate((c) => { const d = document.querySelector(`${c} [data-cbudget-diff]`) as HTMLDetailsElement | null; if (d) d.open = true; }, acard); });
      await page.click(`${acard} [data-cbudget-apply]`);
      await page.waitForSelector('[data-chatpanel] [data-cbudget][data-scope=all][data-state=applied]');
      expect(w.policy().budgets).toEqual({ usdPerTask: 8, usdPerDay: 40 });
      expect(w.policy().chat?.usdPerReply).toBe(3);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
