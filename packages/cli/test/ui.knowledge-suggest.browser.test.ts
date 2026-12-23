/**
 * Suggest with AI on Fill all, in a real browser: one button asks about every fact with an empty blank, one at a time
 * ("4 of 4 done: 2 suggested, 1 not found, 1 unsure"), the high and medium values land in the inputs with their
 * evidence under the fact, a low one is greyed and not filled in (Use fills it), "not found" stays empty; the person
 * edits and presses Save and confirm (the AI never confirms); the ✨ of one fact; Cancel; dark theme and a 390 px phone.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, FactSuggester, KnowledgeView, Operator, ScriptedModel, giteaDocs, type ModelPort, type StructuredRequest } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;

const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Credential', 'gitea-read')}spec: { type: gitea-token, source: { store: gitea-read }, repositories: ["acme/billing"] }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [prod], repos: [{ host: gitea, credential: gitea-read, repo: acme/billing, docsPath: docs/ }] }`,
].join('\n---\n');
const DEPLOY = 'name: deploy\non:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - uses: actions/checkout@v4\n      - name: sync\n        run: argocd app sync billing\n';

function fakeGitea() {
  const files: Record<string, string> = { '.gitea/workflows/deploy.yml': DEPLOY, 'README.md': '# Billing\n' };
  const sha = (p: string) => Buffer.from(p).toString('hex').slice(0, 40).padEnd(40, '0');
  return giteaDocs({ url: 'https://git.example.com', token: 't'.repeat(40), repositories: ['acme/billing'] }, (async (url: string) => {
    const path = new URL(url).pathname.replace('/api/v1/repos/acme/billing/', '');
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (path === 'commits') return json([{ sha: 'c0ffee' }]);
    if (path.startsWith('git/trees/')) return json({ tree: Object.keys(files).map((p) => ({ path: p, type: 'blob', sha: sha(p), size: files[p]!.length })) });
    const p = Object.keys(files).find((x) => path === `git/blobs/${sha(x)}`);
    return p ? json({ content: Buffer.from(files[p]!).toString('base64') }) : new Response('{}', { status: 404 });
  }) as never);
}

/** The fake model: answers by the fact it is asked about, citing the evidence it was given; `slow` makes each call wait. */
function fakeModel() {
  const ref = (prompt: string, label: string) => new RegExp(`\\[([RDFTC]\\d+)\\] ${label.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`).exec(prompt)?.[1] ?? 'R0';
  const answer = (r: StructuredRequest) => {
    const fact = /^Fact \(on [^)]+\): (.*)$/m.exec(r.prompt)![1]!;
    if (fact.startsWith('Production changes')) return { blanks: [{ blank: 1, found: true, value: 'platform-lead', confidence: 'high', evidence: [{ ref: ref(r.prompt, 'Policy default approvers'), line: 0 }], why: 'the only W1 approver of the Policy' }] };
    if (fact.startsWith('Billing is deployed')) return { blanks: [{ blank: 1, found: true, value: 'the deploy workflow (argocd app sync)', confidence: 'medium', evidence: [{ ref: ref(r.prompt, 'acme/billing .gitea/workflows/deploy.yml'), line: 12 }], why: 'the workflow syncs Argo CD on push to main' }] };
    if (fact.startsWith('The on-call')) return { blanks: [{ blank: 1, found: true, value: 'Opsgenie', confidence: 'low', evidence: [{ ref: ref(r.prompt, 'docs acme/billing docs/runbook.md'), line: 0 }], why: 'a runbook mentions it once' }] };
    return { blanks: [{ blank: 1, found: false, value: '', confidence: 'low', evidence: [], why: 'no incident channel is configured' }] };
  };
  const inner = new ScriptedModel({ structured: { chat: answer } });
  const m = { slow: 0, calls: 0 };
  const port: ModelPort = {
    structured: async (req) => { m.calls++; if (m.slow) await new Promise((r) => setTimeout(r, m.slow)); return inner.structured(req); },
    agent: (req) => inner.agent(req),
  };
  return { port, m };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

describe.runIf(!!PW)('Suggest with AI in the browser', () => {
  it('Fill all: Suggest with AI fills high/medium with evidence, low greyed and not filled, not found empty; the person edits and confirms; ✨ of one fact; Cancel; dark; 390 px', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-suggest-'));
    cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
    writeFileSync(join(dir, 'agents', 'knowledge.yaml'), YAML);
    const cat = loadCatalogue(join(dir, 'agents'));
    expect(cat.invalid).toEqual([]);
    const store = new SqliteStateStore(':memory:');
    const know = store.knowledge('acme');
    know.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 'a1', commit: 'c0ffee', bytes: 60, chunks: [{ heading: 'On-call', text: 'Opsgenie was tried for the on-call rotation in 2025.' }] });
    const view = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme' });
    const draft = (node: string, text: string) => view.draft('anna', { node, text }, 'knowledge-small-company');
    const approval = draft('org:acme-co', 'Production changes need approval from [to fill: who approves them, e.g. the platform lead] before they start.');
    const deploy = draft('service:billing', 'Billing is deployed by [to fill: the pipeline or tool that deploys it].');
    const oncall = draft('org:acme-co', 'The on-call rotation lives in [to fill: the tool or page with the rotation].');
    const incidents = draft('org:acme-co', 'Incidents are reported in [to fill: the channel or tracker for incidents].');
    const fake = fakeModel();
    const host = fakeGitea();
    const suggester = new FactSuggester({ store, know, workspace: 'acme', catalogue: () => cat, model: fake.port, modelId: () => 'claude-test', writes: () => true, repoHost: () => host });
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('anna', ['platform-lead']);
    const op = new Operator({ store, catalogue: cat, model: fake.port, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view, suggester, ui: (p) => uiFile(p) });
    const { port } = await api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${url}/#knowledge/review/all`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-fill-all-list] [data-ai-run] [data-suggest-all]');
      expect(await page.locator('[data-fill-row]').count()).toBe(4);
      expect(await page.isEnabled('[data-suggest-all]')).toBe(true);
      await shot(page, 'fill-all-before');

      // one button: every fact, one at a time, with the progress and the cost
      await page.click('[data-suggest-all]');
      await page.waitForFunction(() => /^Done\./.test(document.querySelector('[data-ai-progress]')?.textContent ?? ''));
      expect(await page.textContent('[data-ai-progress]')).toBe('Done. 4 of 4 done: 2 suggested, 1 not found, 1 unsure (not filled in) · $0.0400 of $0.50');
      const row = (id: number) => `[data-fill-row="${id}"]`;
      // high and medium: in the inputs, marked, with the evidence under the fact
      expect(await page.inputValue(`${row(approval.id)} input[data-blank="0"]`)).toBe('platform-lead');
      expect(await page.getAttribute(`${row(approval.id)} input[data-blank="0"]`, 'data-ai')).toBe('high');
      expect(await page.textContent(`${row(approval.id)} [data-ai-evidence="0"]`)).toBe('from Policy default approvers');
      expect(await page.inputValue(`${row(deploy.id)} input[data-blank="0"]`)).toBe('the deploy workflow (argocd app sync)');
      expect(await page.textContent(`${row(deploy.id)} [data-ai-confidence]`)).toBe('medium confidence');
      expect(await page.textContent(`${row(deploy.id)} [data-ai-evidence="0"]`)).toBe('from acme/billing .gitea/workflows/deploy.yml line 12');
      // low: greyed, NOT filled in; not found: empty
      expect(await page.inputValue(`${row(oncall.id)} input[data-blank="0"]`)).toBe('');
      expect(await page.getAttribute(`${row(oncall.id)} [data-ai-blank="0"]`, 'data-ai-status')).toBe('low');
      expect(await page.textContent(`${row(oncall.id)} [data-ai-confidence]`)).toBe('low confidence, not filled in');
      expect(await page.isVisible(`${row(oncall.id)} [data-ai-use]`)).toBe(true);
      expect(await page.inputValue(`${row(incidents.id)} input[data-blank="0"]`)).toBe('');
      expect(await page.textContent(`${row(incidents.id)} [data-ai-blank="0"]`)).toContain('not found (no incident channel is configured)');
      expect(await page.textContent('[data-fill-count]')).toBe('2 of 4 filled');
      // nothing was saved: the AI never confirms
      expect(know.getFact(approval.id)!.status).toBe('proposed');
      await shot(page, 'fill-all-suggested');

      // the person edits one suggestion (its AI mark goes), keeps the other, and presses Save and confirm
      await page.fill(`${row(deploy.id)} input[data-blank="0"]`, 'the deploy workflow with Argo CD');
      expect(await page.getAttribute(`${row(deploy.id)} input[data-blank="0"]`, 'data-ai')).toBeNull();
      await page.click('[data-fill-save]');
      await page.waitForFunction(() => document.querySelector('[data-fill-count]')?.textContent === '0 of 2 filled');
      expect(know.getFact(approval.id)).toMatchObject({ status: 'confirmed', decidedBy: 'anna', text: 'Production changes need approval from platform-lead before they start.' });
      expect(know.getFact(deploy.id)).toMatchObject({ status: 'confirmed', decidedBy: 'anna', text: 'Billing is deployed by the deploy workflow with Argo CD.' });
      expect(know.getFact(oncall.id)!.status).toBe('proposed');
      // the evidence of the facts left stays after the page redraws
      expect(await page.getAttribute(`${row(oncall.id)} [data-ai-blank="0"]`, 'data-ai-status')).toBe('low');

      // Cancel: a slow model, stopped after the first fact
      fake.m.slow = 700;
      const before = fake.m.calls;
      await page.click('[data-suggest-all]');
      await page.waitForSelector('[data-suggest-cancel]:not([hidden])');
      await page.click('[data-suggest-cancel]');
      await page.waitForFunction(() => /^Cancelled\./.test(document.querySelector('[data-ai-progress]')?.textContent ?? ''));
      expect(fake.m.calls - before).toBe(1);
      expect(await page.isHidden('[data-suggest-cancel]')).toBe(true);
      fake.m.slow = 0;

      // one by one: the ✨ of one fact; Use takes a low suggestion into its input (keyboard: the button is reachable)
      await page.goto(`${url}/#knowledge/review/details/F${oncall.id}`);
      await page.waitForSelector(`[data-fact="${oncall.id}"] [data-suggest-fact="${oncall.id}"]`);
      const c0 = fake.m.calls;
      await page.focus(`[data-fact="${oncall.id}"] [data-suggest-fact="${oncall.id}"]`);
      await page.keyboard.press('Enter');
      await expect.poll(() => fake.m.calls).toBe(c0 + 1);
      await page.waitForSelector(`[data-fact="${oncall.id}"] [data-ai-use]`);
      await page.click(`[data-fact="${oncall.id}"] [data-ai-use]`);
      expect(await page.inputValue(`[data-fact="${oncall.id}"] input[data-blank="0"]`)).toBe('Opsgenie');
      expect(know.getFact(oncall.id)!.status).toBe('proposed');
      await shot(page, 'review-one-fact-suggested');

      // Suggest all beside Fill all: opens Fill all and starts the run at once
      await page.goto(`${url}/#knowledge/review/details`);
      if (await page.isHidden('[data-rv-drawer]')) await page.click('[data-rv-all]'); // the list is in its drawer
      await page.click('[data-rv-ai] > summary');
      await page.waitForSelector('[data-suggest-all-open]');
      expect(await page.textContent('[data-suggest-all-open]')).toBe('✨ Suggest all (2)');
      const c1 = fake.m.calls;
      await page.click('[data-suggest-all-open]');
      await page.waitForSelector('[data-fill-all-list]');
      // only blanks still empty are asked about (on-call kept what Use put in it a moment ago)
      await page.waitForFunction(() => /^Done\. 1 of 1 done/.test(document.querySelector('[data-ai-progress]')?.textContent ?? ''));
      expect(fake.m.calls - c1).toBe(1);
      expect(know.getFact(oncall.id)!.status).toBe('proposed');

      // a phone and dark
      await page.goto(`${url}/#knowledge/review/all`);
      await page.waitForSelector('[data-fill-all-list] [data-ai-note] .kai');
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await fits(page)).toBe(true);
      await shot(page, 'fill-all-suggested-390');
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.reload();
      await page.waitForSelector('[data-fill-all-list] [data-ai-run]');
      await page.setViewportSize({ width: 1360, height: 900 });
      await page.click('[data-suggest-all]');
      await page.waitForFunction(() => /^Done\./.test(document.querySelector('[data-ai-progress]')?.textContent ?? ''));
      await shot(page, 'fill-all-suggested-dark');
      expect(errors).toEqual([]);
      const audit = store.auditRows(0, 10_000).filter((x) => x.kind === 'knowledge.suggest');
      expect(audit.every((x) => x.actor === 'anna')).toBe(true);
      expect(audit.length).toBeGreaterThanOrEqual(6);
    } finally {
      await b.close();
      await api.close();
    }
  }, 120_000);
});
