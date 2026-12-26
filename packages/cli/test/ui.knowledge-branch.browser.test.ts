/**
 * Confirm a branch in a real browser (SPEC §5.6.16): on a node's page "Confirm all (N)" opens one preview of the facts
 * that wait for review there (with everything below, ticked or not), a box per fact, a correction of a person's fact
 * marked; one Confirm; Undo in the toast puts them back. Sample data. DOP_SHOTS=<dir> writes the previews.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, BranchConfirm, KnowledgeView, Operator, ScriptedModel } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-branch-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [staging, prod] }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(join(dir, 'agents'));
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const k = store.knowledge('acme');
  const learned = (node: string, text: string, confidence: number) => k.addFact({ node, text, status: 'proposed', source: { kind: 'learned', by: 'learn', confidence, origin: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy of billing', at: Date.now() } } });
  const anna = k.addFact({ node: 'service:billing', text: 'Billing runs two replicas.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  learned('service:billing', 'Billing migrations take about four minutes.', 0.82);
  learned('service:billing', 'Billing deploys are rolled out by Argo CD.', 0.91);
  k.addFact({ node: 'service:billing', text: 'Billing runs three replicas since the December change.', status: 'proposed', replaces: anna.id, source: { kind: 'agent', by: 'task-agent', task: 'PAY-2' } });
  learned('service:billing/env:prod', 'Billing prod sits behind the API gateway.', 0.74);
  const model = new ScriptedModel({ structured: {} });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const branch = new BranchConfirm({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('dana', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view, branch, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, token, k };
}

describe.runIf(!!PW)('confirm a branch', () => {
  it('Confirm all (N) on a node: preview, with below, untick one, Confirm, Undo in the toast', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${url}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.fill('input[aria-label="API token"]', w.token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${url}/#knowledge/node/service/billing`);
      await page.waitForSelector('[data-branch-open="service:billing"]');
      expect(await page.textContent('[data-branch-open="service:billing"]')).toBe('Confirm all (3)');
      await page.click('[data-branch-open="service:billing"]');
      await page.waitForSelector('[data-branch-panel] [data-branch-item]');
      expect(await page.locator('[data-branch-panel] [data-branch-item]').count()).toBe(3);
      expect(await page.textContent('[data-branch-panel] [data-person]')).toContain('Replaces a fact a person confirmed: F1 “Billing runs two replicas.”');
      // with everything below: the prod environment's fact joins
      await page.check('[data-branch-panel] [data-branch-below]');
      await page.waitForFunction(() => document.querySelectorAll('[data-branch-panel] [data-branch-item]').length === 4);
      // untick the correction of anna's fact
      await page.uncheck('[data-branch-panel] [data-person] [data-branch-pick]');
      expect(await page.textContent('[data-branch-panel] [data-branch-confirm]')).toBe('Confirm 3 of 4');
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, '3-confirm-branch-1440.png') }); }
      await page.click('[data-branch-panel] [data-branch-confirm]');
      await page.waitForFunction(() => /Confirmed 3 facts on Billing API/.test(document.getElementById('toast')?.textContent ?? ''));
      expect(w.k.listFacts({ status: ['proposed'] }).map((f) => f.text)).toEqual(['Billing runs three replicas since the December change.']);
      expect(w.k.listFacts({ status: ['confirmed'] }).every((f) => f.decidedBy === 'dana' || f.by === 'anna')).toBe(true);
      await page.click('#toast button:has-text("Undo")');
      await page.waitForFunction(() => /Undone/.test(document.getElementById('toast')?.textContent ?? ''));
      expect(w.k.listFacts({ status: ['proposed'] }).length).toBe(4);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
