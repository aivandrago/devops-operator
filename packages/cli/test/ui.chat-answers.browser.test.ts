/**
 * Answers from the chat (chat-answers.ts), in a real browser: a plan step waits for its requester's answer; the task
 * page offers "Draft answers", the chat drafts them as a card (task, questions, answers, Send answer / Edit / Discard /
 * Open in task); Open in task fills the page's answer boxes with the draft (marked); Send answer sends it, the step
 * resumes and the chat says so; Discard sends nothing. A stubbed model. DOP_SHOTS=<dir> writes the previews (1440 and
 * 390). Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, ChatAnswers, ChatService, Operator, ScriptedModel, Watcher, getAsk, stepAt, totp, type Runner } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co, match: { projects: [PAY, MCP] } }`,
  `${H('Playbook', 'p-ask')}spec:
  title: Change billing
  providers: []
  agent: terraform-specialist
  steps:
    - { id: plan, do: "write the plan; ask the requester what is unclear", tier: R }
    - { id: change, do: "make the change", tier: W0 }`,
].join('\n---\n');
const QS = '1. Which ticket sections are in force: the ones in the change step of plan v1?\n2. Where the proposed fields differ from the ticket, which wins?\n3. Do Pending, Failed and Unknown pods count in total and in notReady?';
const ANSWERS = ['Yes: sections A, B, C, D and F of the change step, word for word.', 'The ticket (EDITS) wins over the proposed fields.', 'Yes: they count in total and are listed in notReady; Succeeded pods are counted apart as finished.'];
const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-answers-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'tree.yaml'), TREE);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const asked = new Set<string>();
  const model = new ScriptedModel({
    structured: {
      triage: (req) => ({ summary: 's', playbook: 'p-ask', environment: 'sandbox', inputs: [], questions: /region/.test(req.prompt) ? ['Which region should it run in?'] : [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: '' })), risks: [], rollback: 'r' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: (req) => {
      if (req.role === 'chat') {
        const q = req.prompt.split('Their new question').at(-1)!;
        if (req.tools.some((t) => t.name === 'answer_task_question') && /ответь сам|answer yourself|Draft the answers/i.test(q)) {
          const clr = /Task: CLR-/.test(req.system);
          return { calls: [{ tool: 'answer_task_question', input: { answers: JSON.stringify(clr ? ['eu-west-1'] : ANSWERS) } }], text: 'The draft is on the card: check it and press Send answer.' };
        }
        return { calls: [], text: 'ok' };
      }
      const key = /MCP-\d+|PAY-\d+/.exec(req.prompt)?.[0] ?? 'x';
      if (!asked.has(key)) { asked.add(key); return { calls: [{ tool: 'ask_person', input: { questions: QS } }], text: 'asking' }; }
      return { calls: [], text: 'done' };
    },
  });
  const watcher = new Watcher({ store, deps: { fetch: async () => new Response('') }, notify: () => undefined, workspace: 'acme' });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', runner, owner: 't', knowledge: know, watcher });
  const answers = new ChatAnswers({ store, workspace: 'acme' });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, answers: () => answers });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const users = new ApiUsers(join(dir, 'users.json'));
  const secret = users.add('anna', ['platform-lead']).secret;
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, users, chat, chatAnswers: answers, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, store, op, answers, secret };
}

async function signedIn(w: ReturnType<typeof world>, width: number, height: number) {
  const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
  const { port } = await w.api.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width, height }, reducedMotion: 'reduce' });
  expect((await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code: totp(w.secret, stepAt(Date.now())) } })).status()).toBe(200);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { b, page, url, errors };
}

describe.runIf(!!PW)('answers from the chat, with a person', () => {
  it('a waiting step: Draft answers → the card → Open in task fills the boxes → Send answer → the step resumes', async () => {
    const w = world();
    w.op.intake({ key: 'MCP-14', title: 'MCP: a read tool list_pods', requester: 'anna' }, 'jira:platform-jira');
    expect(await w.op.run('MCP-14')).toMatchObject({ state: 'Waiting', step: 'plan', what: 'answer' });
    const s = await signedIn(w, 1440, 900);
    const { page, url } = s;
    try {
      if (SHOTS) mkdirSync(SHOTS, { recursive: true });
      await page.goto(`${url}/#task/MCP-14`);
      // the step's questions on the task page, and the chat's offer beside it
      await page.waitForSelector('[data-question] [data-q-answer]');
      expect(await page.locator('[data-question] [data-q-answer]').count()).toBe(3);
      if (await page.isVisible('[data-chattoggle]')) await page.click('[data-chattoggle]');
      await page.waitForSelector('[data-chatpanel] [data-answer-offer]');
      await page.click('[data-chatpanel] [data-answer-offer]');
      const card = '[data-chatpanel] [data-answer-card][data-state=waiting]';
      await page.waitForSelector(card);
      expect(await page.textContent(`${card} .hd`)).toContain('MCP-14');
      expect(await page.locator(`${card} [data-answer-item]`).count()).toBe(3);
      expect(await page.inputValue(`${card} [data-answer-q="1"]`)).toBe(ANSWERS[1]);
      expect(await page.getAttribute(`${card} [data-answer-q="0"]`, 'readonly')).not.toBeNull();
      expect(await page.isVisible(`${card} [data-answer-drafted]`)).toBe(true);
      // nothing sent before the click
      const ask = w.op.asks({ task: 'MCP-14' })[0]!;
      expect(getAsk(w.store, ask.id)!.status).toBe('open');
      if (SHOTS) {
        await page.screenshot({ path: join(SHOTS, 'chat-answer-card-1440.png') });
        await page.locator(card).screenshot({ path: join(SHOTS, 'chat-answer-card.png') });
      }
      // Edit: the answers become editable
      await page.click(`${card} [data-answer-edit]`);
      expect(await page.getAttribute(`${card} [data-answer-q="0"]`, 'readonly')).toBeNull();
      // Open in task: the boxes on the page are filled with the draft, marked
      await page.click(`${card} [data-answer-open]`);
      await page.waitForSelector('[data-question][data-filled] [data-answer-filled]');
      expect(await page.inputValue('[data-question] [data-q-answer="q1"]')).toBe(ANSWERS[0]);
      expect(await page.inputValue('[data-question] [data-q-answer="q3"]')).toBe(ANSWERS[2]);
      expect(await page.textContent('[data-question] [data-answer-filled]')).toContain('Drafted by the chat — check before sending');
      if (SHOTS) {
        await page.screenshot({ path: join(SHOTS, 'task-page-filled-1440.png') });
        await page.locator('[data-question]').screenshot({ path: join(SHOTS, 'task-page-filled.png') });
      }
      // Send answer on the card (edited)
      // Edit was on before the page moved: still on, the card drawn again keeps it
      await page.waitForSelector(`${card} [data-answer-edit][aria-pressed=true]`);
      await page.fill(`${card} [data-answer-q="1"]`, 'EDITS wins.');
      await page.click(`${card} [data-answer-send]`);
      await page.waitForSelector('[data-chatpanel] [data-answer-card][data-state=sent] [data-answer-state=sent]');
      const a = getAsk(w.store, ask.id)!;
      expect(a.status).toBe('answered');
      expect(a.answers!.map((x) => x.text)).toEqual([ANSWERS[0], 'EDITS wins.', ANSWERS[2]]);
      // the step resumed; the chat says it moved
      await w.api.idle();
      expect(w.store.getSteps('MCP-14', w.store.getPlan('MCP-14')!.version).find((x) => x.step === 'plan')!.state).toBe('done');
      await page.reload();
      await page.waitForSelector('[data-chatpanel]');
      if (await page.isVisible('[data-chattoggle]') && !(await page.isVisible('[data-chatpanel] #chatbox'))) await page.click('[data-chattoggle]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-chatpanel] .msg.agent')].some((m) => /MCP-14: step plan is done/.test(m.textContent || '')));
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-answer-sent-1440.png') });
      expect(s.errors).toEqual([]);
    } finally { await s.b.close(); await w.api.close(); }
  }, 180_000);

  it('a Clarifying task on a phone: «ответь сам» → the card; Discard sends nothing', async () => {
    const w = world();
    w.op.intake({ key: 'CLR-1', title: 'move it to another region', requester: 'anna' }, 'jira:platform-jira');
    expect((await w.op.run('CLR-1')).state).toBe('Clarifying');
    const s = await signedIn(w, 390, 844);
    const { page, url } = s;
    try {
      await page.goto(`${url}/#task/CLR-1`);
      await page.waitForSelector('[data-chattoggle]');
      await page.click('[data-chattoggle]');
      await page.waitForSelector('[data-chatpanel] [data-asked-answer]');
      await page.fill('[data-chatpanel] #chatbox', 'да, ответь сам');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      const card = '[data-chatpanel] [data-answer-card][data-state=waiting]';
      await page.waitForSelector(card);
      expect(await page.inputValue(`${card} [data-answer-q="0"]`)).toBe('eu-west-1');
      // the Clarifying box of the page is filled with the draft too
      await page.goto(`${url}/#task/CLR-1?answer=${w.answers.cards(w.store.chatAbout('acme', 'anna', 'task:CLR-1')!)[0]!.card.id}`);
      await page.waitForSelector('[data-chatpanel] [data-asked] [data-answer-filled]');
      expect(await page.inputValue('[data-chatpanel] [data-asked-answer]')).toBe('eu-west-1');
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, 'chat-answer-clarify-390.png') });
      }
      await page.waitForSelector(card);
      if (SHOTS) await page.locator(card).scrollIntoViewIfNeeded().then(() => page.screenshot({ path: join(SHOTS, 'chat-answer-card-390.png') }));
      await page.click(`${card} [data-answer-discard]`);
      await page.waitForSelector('[data-chatpanel] [data-answer-card][data-state=discarded]');
      expect(w.store.getTask('CLR-1')!.state).toBe('Clarifying');
      expect(w.store.auditOf(['ticket.comment'], { task: 'CLR-1' })).toEqual([]);
      expect(s.errors).toEqual([]);
    } finally { await s.b.close(); await w.api.close(); }
  }, 180_000);
});
