/**
 * Knowledge after a task in a real browser (SPEC §5.6.21): a task scaled billing (a W1 step); dop checked the facts it
 * used: one still true (stamped "checked …, by task …"), one outdated (a replacing proposal), one unsure (a read-only
 * look decided it), one new. The task page's card, To review's card with Accept all and Undo, the node page's "not
 * checked for a while". Sample data, a scripted model. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>;
 * DOP_SHOTS=<dir> writes the previews (Haze, 1440 and 390).
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import { AfterTask, ApiServer, ApiTokens, KnowledgeView, LEARN_DEFAULTS, Operator, Recheck, ScriptedModel } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const KEY = 'OPS-7';
const DAY = 86_400_000;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-after-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co, namespaces: [billing] }`,
  ].join('\n---\n'));
  const pol = join(dir, 'agents', 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('spec:\n', 'spec:\n  autonomy: auto\n'));
  const cat = loadCatalogue(join(dir, 'agents'));
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const k = store.knowledge('acme');
  const add = (text: string) => k.addFact({ node: 'service:billing', text, status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const argo = add('Billing is deployed by Argo CD from acme/billing-deploy.');
  const reps = add('Billing runs 2 replicas in prod.');
  const image = add('Billing runs the image billing:2.3.');
  const old = add('Billing logs go to Loki.');
  store.db.prepare('UPDATE knowledge_facts SET updated = ?, created = ? WHERE id IN (?, ?)').run(Date.now() - 120 * DAY, Date.now() - 130 * DAY, argo.id, old.id);
  store.upsertTask({ key: KEY, workspace: 'acme', title: 'Scale billing to 3 replicas', state: 'New' });
  store.audit({ task: KEY, actor: 'core', kind: 'task.service', data: { service: 'billing', by: 'core', why: 'the ticket names billing' } });
  store.addPlan(KEY, [{ id: 'look', do: 'look at the billing deployment', tier: 'R' }, { id: 'scale', do: 'scale billing to 3 replicas', tier: 'W1' }]);
  store.setStep({ task: KEY, step: 'look', planVersion: 1, tier: 'R', state: 'done', result: 'billing has 2 replicas, synced by Argo CD' });
  store.setStep({ task: KEY, step: 'scale', planVersion: 1, tier: 'W1', state: 'done', result: 'scaled to 3 replicas' });
  store.audit({ task: KEY, actor: 'task-agent', kind: 'run', data: { argv: ['kubectl', 'scale', 'deploy/billing', '--replicas=3'], tier: 'W1', code: 0 } });
  store.audit({ task: KEY, actor: 'core', kind: 'step.context', data: { step: 'look', role: 'execute', service: 'billing', tokens: { instructions: 400, ticket: 50, knowledge: 20, tools: 300, history: 0, total: 770 },
    budget: 2000, over: false, dropped: 0, items: [argo, reps].map((f) => ({ ref: `F${f.id}`, why: 'own', tokens: 10, label: f.text })), tools: ['search_knowledge'], narrowed: [] } });
  store.audit({ task: KEY, actor: 'core', kind: 'report', data: { outcome: 'done', summary: 'Billing now runs 3 replicas.' } });
  store.setTaskState(KEY, 'Done');
  store.audit({ task: KEY, actor: 'core', kind: 'task.state', data: { from: 'Verifying', to: 'Done', reason: 'verified' } });
  const model = new ScriptedModel({ structured: { report: (r) => (!r.prompt.includes('LOOKS:') ? {
    facts: [
      { fact: `F${argo.id}`, verdict: 'still-true', evidence: ['C1'], reason: 'the look step saw Argo CD sync it' },
      { fact: `F${reps.id}`, verdict: 'outdated', text: 'Billing runs 3 replicas in prod.', reason: 'scaled to 3', evidence: ['C2', 'C3'] },
      { fact: `F${image.id}`, verdict: 'unsure', reason: 'the image may have changed', verify: { tool: 'k8s_get', kind: 'deployment', name: 'billing', namespace: 'billing' } },
    ],
    new: [{ text: 'Billing is scaled with kubectl scale on deploy/billing; Argo CD keeps the new replica count.', about: 'service:billing', confidence: 0.8, evidence: ['C3'] }],
  } : { facts: [{ fact: `F${image.id}`, verdict: 'still-true', reason: 'the deployment runs billing:2.3', evidence: ['V1'] }], new: [] }) }, costUsd: 0.003 });
  const after = new AfterTask({ store, know: k, catalogue: () => cat, workspace: 'acme', model,
    verifiers: { k8s_get: async () => 'Deployment billing in namespace billing: 3 replicas, image billing:2.3' } });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const recheck = new Recheck({ store, know: k, catalogue: () => cat, workspace: 'acme', readers: [], learner: { blocked: () => undefined, settings: () => LEARN_DEFAULTS } });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('dana', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view, recheck, afterTask: after, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, token, k, after, argo, reps, image, old };
}

async function signIn(page: Page, url: string, token: string) {
  await page.goto(`${url}/`);
  await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 });
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

describe.runIf(!!PW)('knowledge after a task', () => {
  it('the task card, To review with Accept all and Undo, "not checked for a while"; the phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, url, w.token);
      // the task page: nothing yet, then Check now (a person), as the loop would after the task
      await page.goto(`${url}/#task/${KEY}?tab=knowledge`);
      await page.waitForSelector('[data-after-none]');
      await page.click(`[data-after-check="${KEY}"]`);
      await page.waitForSelector('[data-after-run]');
      expect(await page.textContent('[data-after-run] [data-after-summary]')).toBe('1 outdated, 1 new, 2 verified');
      expect(await page.$$eval('[data-after-run] [data-after-item]', (xs) => xs.map((x) => x.getAttribute('data-after-item')))).toEqual(['verified', 'outdated', 'verified', 'new']);
      expect(await page.textContent(`[data-after-fact="${w.image.id}"] [data-after-look]`)).toBe('Looked to decide: k8s_get kind=deployment name=billing namespace=billing');
      expect(await page.isVisible('[data-after-accept]')).toBe(true);
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.locator('[data-sec=after]').scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, 'task-knowledge-after-1440-haze.png') }); }
      // To review: one card per task
      await page.goto(`${url}/#knowledge/review/details`);
      await page.waitForSelector('[data-after-slot] [data-after-run]');
      expect(await page.textContent('[data-after-slot] summary')).toBe('Knowledge after tasks (1) · 2 proposals to decide');
      expect(await page.textContent('[data-after-slot] [data-after-summary]')).toBe(`Knowledge after ${KEY}: 1 outdated, 1 new, 2 verified`);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'review-knowledge-after-1440-haze.png') });
      await page.click('[data-after-slot] [data-after-accept]');
      await page.waitForSelector('[data-after-slot] [data-after-state]');
      expect(await page.textContent('[data-after-slot] [data-after-state]')).toMatch(/^Accepted by dana/);
      expect(w.k.getFact(w.reps.id)!.status).toBe('retired');
      await page.click('[data-after-slot] [data-after-undo]');
      await page.waitForFunction(() => !document.querySelector('[data-after-slot] [data-after-run]'));
      expect(w.k.getFact(w.reps.id)!.status).toBe('confirmed');
      // the node page: the stamp of the task; the fact nobody checked for 120 days is "not checked for a while"
      await page.goto(`${url}/#knowledge/node/service/billing`);
      await page.waitForSelector(`[data-knode-fact="${w.old.id}"] [data-stale]`, { state: 'attached' });
      expect(await page.textContent(`[data-knode-fact="${w.old.id}"] [data-stale]`)).toBe('not checked for a while');
      // the Undo took the stamps back: the old Argo fact is not checked again
      expect(await page.locator(`[data-knode-fact="${w.argo.id}"] [data-stale]`).count()).toBe(1);
      await page.click('[data-knode-filter=stale]');
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 2);
      // a new check stamps it again: fresh
      await page.goto(`${url}/#task/${KEY}?tab=knowledge`);
      await page.click(`[data-after-check="${KEY}"]`);
      await page.waitForFunction(() => document.querySelectorAll('[data-after-run]').length === 2);
      await page.goto(`${url}/#knowledge/node/service/billing`);
      // the filter stays as it was left: Not checked for a while now lists only the Loki fact
      await page.waitForFunction(() => document.querySelectorAll('[data-knode-fact]').length === 1);
      await page.click('[data-knode-filter=all]');
      await page.waitForSelector(`[data-knode-fact="${w.argo.id}"] [data-checked=same]`, { state: 'attached' });
      expect(await page.textContent(`[data-knode-fact="${w.argo.id}"] [data-checked=same]`)).toBe(`checked ${new Date().toISOString().slice(0, 10)}, by task ${KEY}`);
      expect(await page.locator(`[data-knode-fact="${w.argo.id}"] [data-stale]`).count()).toBe(0);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'node-not-checked-1440-haze.png') });
      expect(errors).toEqual([]);
      // the phone
      const phone = await b.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      phone.on('pageerror', (e) => errors.push(e.message));
      await signIn(phone, url, w.token);
      await phone.goto(`${url}/#task/${KEY}?tab=knowledge`);
      await phone.waitForSelector('[data-after-run]');
      expect(await overflow(phone)).toBeLessThanOrEqual(0);
      if (SHOTS) await phone.locator('[data-after-run]').first().screenshot({ path: join(SHOTS, 'task-knowledge-after-390-haze.png') });
      await phone.goto(`${url}/#knowledge/review/details`);
      await phone.waitForSelector('[data-after-slot] [data-after-run]');
      expect(await overflow(phone)).toBeLessThanOrEqual(0);
      if (SHOTS) await phone.screenshot({ path: join(SHOTS, 'review-knowledge-after-390-haze.png') });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 180_000);
});
