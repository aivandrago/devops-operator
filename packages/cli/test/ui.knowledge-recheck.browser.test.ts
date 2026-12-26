/**
 * Recheck instead of asking in a real browser (SPEC §5.6.19): a learned proposal and a fact untouched for 100 days; dop
 * looks (the docs say the same about one, otherwise about the other) before asking; the node's page shows "checked
 * <date>, by docs …" and "… says otherwise · F4" with the correction to review. Sample data, a scripted model.
 * DOP_SHOTS=<dir> writes the preview. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, KnowledgeView, LEARN_DEFAULTS, Operator, Recheck, ScriptedModel } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-recheck-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(join(dir, 'agents'));
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const k = store.knowledge('acme');
  const argo = k.addFact({ node: 'service:billing', text: 'Billing is deployed with Argo CD.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.6 } });
  const reps = k.addFact({ node: 'service:billing', text: 'Billing runs 2 replicas in prod.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  store.db.prepare('UPDATE knowledge_facts SET updated = ?, created = ? WHERE id = ?').run(Date.now() - 100 * 86_400_000, Date.now() - 120 * 86_400_000, reps.id);
  const model = new ScriptedModel({ structured: { report: () => ({ checks: [
    { fact: `F${argo.id}`, verdict: 'same', evidence: ['E1'], quote: 'Billing deploys go through Argo CD.' },
    { fact: `F${reps.id}`, verdict: 'different', evidence: ['E1'], quote: 'Billing runs 3 replicas in prod.', correction: 'Billing runs 3 replicas in prod.' },
  ] }) }, costUsd: 0.003 });
  const recheck = new Recheck({ store, know: k, catalogue: () => cat, workspace: 'acme', model, learner: { blocked: () => undefined, settings: () => LEARN_DEFAULTS },
    readers: [{ name: 'docs', read: async () => [{ by: 'docs acme/billing docs/deploy.md', text: '# Deploy\nBilling deploys go through Argo CD.\nBilling runs 3 replicas in prod.' }] }] });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('dana', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view, recheck, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, token, k, argo, reps };
}

describe.runIf(!!PW)('recheck instead of asking', () => {
  it('the check stamps on the node page: checked by docs; says otherwise with the correction', async () => {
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
      // what the review page does before it asks
      const r = await page.evaluate(async () => (await fetch('/api/knowledge/quick/recheck', { method: 'POST', credentials: 'same-origin', headers: { 'X-DOP': '1', 'Content-Type': 'application/json' }, body: '{}' })).json());
      expect(r).toMatchObject({ checked: 2, same: 1, different: 1 });
      expect(w.k.getFact(w.argo.id)).toMatchObject({ status: 'confirmed', decidedBy: 'recheck' });
      await page.goto(`${url}/#knowledge/node/service/billing`);
      await page.waitForSelector(`[data-knode-fact="${w.argo.id}"] [data-checked=same]`);
      const today = new Date().toISOString().slice(0, 10);
      expect(await page.textContent(`[data-knode-fact="${w.argo.id}"] [data-checked=same]`)).toBe(`checked ${today}, by docs acme/billing docs/deploy.md`);
      expect(await page.textContent(`[data-knode-fact="${w.reps.id}"] [data-checked=different]`)).toBe(`checked ${today}: docs acme/billing docs/deploy.md says otherwise · F3`);
      expect(await page.locator(`[data-knode-fact="${w.reps.id}"] [data-stale]`).count()).toBe(1);
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, '5-recheck-stamps-1440.png') }); }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
