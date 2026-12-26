/**
 * Sources instead of typing in a real browser (SPEC §5.6.18): on a node's page "Add a source" → a link on an allowed
 * doc site → dop reads it and proposes its facts ("2 facts from it · 2 new to review"); the page changes, "Read now"
 * lists a confirmed fact it no longer says with Retire and Keep. Sample data, a scripted model, a fake site.
 * DOP_SHOTS=<dir> writes the previews. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, KnowledgeSources, KnowledgeView, LEARN_DEFAULTS, Operator, ScriptedModel, clearDocCache, type DocGet } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-src-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const p = join(dir, 'agents', 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('  wip: 3\n', '  wip: 3\n  knowledge: { docSites: [docs.example.org] }\n'));
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(join(dir, 'agents'));
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const k = store.knowledge('acme');
  const w = { page: 'Billing deploys go through Argo CD from the main branch.\n\nRollback: run argocd app rollback billing.', facts: [
    { text: 'Billing deploys go through Argo CD from the main branch.', quote: 'Billing deploys go through Argo CD from the main branch.' },
    { text: 'Roll billing back with argocd app rollback billing.', quote: 'Rollback: run argocd app rollback billing.' },
  ] };
  const get: DocGet = async () => ({ status: 200, type: 'text/markdown', body: Buffer.from(w.page) });
  const model = new ScriptedModel({ structured: { report: () => ({ facts: w.facts }) }, costUsd: 0.002 });
  const sources = new KnowledgeSources({ store, know: k, catalogue: () => cat, workspace: 'acme', model, learner: { blocked: () => undefined, settings: () => LEARN_DEFAULTS }, get });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('dana', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view, knowSources: sources, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, token, k, site: w };
}

describe.runIf(!!PW)('knowledge sources', () => {
  it('Add a source: a link is read and its facts wait for review; Read now after a change lists what it no longer says', async () => {
    clearDocCache();
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(`${e.message} ${e.stack ?? ''}`.slice(0, 600)));
      await page.goto(`${url}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.fill('input[aria-label="API token"]', w.token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${url}/#knowledge/node/service/billing`);
      await page.click('[data-ksrc-open="service:billing"]');
      await page.waitForSelector('[data-ksrc-panel] [data-ksrc-none], [data-ksrc-panel] .err', { timeout: 15_000 }).catch(() => undefined);
      expect([errors, await page.locator('[data-ksrc-panel]').textContent().catch(() => 'no panel')]).toEqual([[], expect.stringContaining('No source yet.')]);
      expect(await page.textContent('[data-ksrc-panel]')).toContain('Allowed sites: docs.example.org');
      await page.fill('[data-ksrc-panel] [data-ksrc-url]', 'https://docs.example.org/billing/runbook');
      await page.click('[data-ksrc-panel] [data-ksrc-add]');
      await page.waitForSelector('[data-ksrc-panel] [data-ksrc][data-state=ok]', { timeout: 15_000 });
      expect((await page.textContent('[data-ksrc-panel] [data-ksrc-line]'))!).toMatch(/read .* · 2 facts from it · 2 new to review · read again every day/);
      expect(w.k.listFacts({ nodes: ['service:billing'] }).map((f) => f.status)).toEqual(['proposed', 'proposed']);
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, '4-source-added-1440.png') }); }
      // a person confirms both; the page drops the rollback line
      for (const f of w.k.listFacts({ nodes: ['service:billing'] })) w.k.decideFact(f.id, 'confirmed', 'dana');
      clearDocCache();
      w.site.page = 'Billing deploys go through Argo CD from the main branch.';
      w.site.facts = [w.site.facts[0]!];
      await page.click('[data-ksrc-panel] [data-ksrc-read]');
      await page.waitForSelector('[data-ksrc-panel] [data-ksrc-gone]', { timeout: 10_000 }).catch(() => undefined);
      expect([errors, await page.textContent('#toast'), await page.textContent('[data-ksrc-panel] [data-ksrc-list]')]).toEqual([[], expect.anything(), expect.stringContaining('No longer in the source')]);
      expect(await page.textContent('[data-ksrc-panel] [data-ksrc-gone]')).toContain('No longer in the source: F2 “Roll billing back with argocd app rollback billing.”');
      if (SHOTS) { await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, '4-source-gone-1440.png') }); }
      await page.click('[data-ksrc-panel] [data-ksrc-retire]');
      await page.waitForFunction(() => !document.querySelector('[data-ksrc-panel] [data-ksrc-gone]'));
      expect(w.k.getFact(2)!.status).toBe('retired');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
