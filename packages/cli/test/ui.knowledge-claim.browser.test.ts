/**
 * Claims in a real browser (SPEC §5.6.22): a fact with a quote from a document, the document changed: the node's page
 * finds it under In doubt with why, its ground marked; Still true settles it on the person's word. Sample data.
 * DOP_SHOTS=<dir> writes the preview. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, Claims, KnowledgeView, Operator, ScriptedModel } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-claim-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), [`${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`, `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co }`].join('\n---\n'));
  const cat = loadCatalogue(join(dir, 'agents'));
  const store = new SqliteStateStore(':memory:');
  const k = store.knowledge('acme');
  const put = (text: string, sha: string) => k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/deploy.md', sha, commit: `${sha}0ffee`, bytes: text.length, chunks: [{ heading: 'Deploys', text, node: 'service:billing' }] });
  put('Deploys go out on Tuesdays only.', 'c1');
  const model = new ScriptedModel({ structured: {}, costUsd: 0 });
  const claims = new Claims({ know: k, store, workspace: 'acme' });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('dana', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view, claims, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, token, k, claims, put };
}

describe.runIf(!!PW)('claims', () => {
  it('the API keeps the answers; the page shows the doubt and a person settles it', async () => {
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
      await page.fill('input[aria-label="API token"]', w.token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      const call = (method: string, path: string, body?: object) => page.evaluate(async ([m, p, x]) => { const r = await fetch(p!, { method: m!, credentials: 'same-origin', headers: { 'X-DOP': '1', 'Content-Type': 'application/json' }, ...(x ? { body: x } : {}) }); return { status: r.status, body: await r.json() }; }, [method, path, body ? JSON.stringify(body) : ''] as const);
      const doc = `D${w.k.chunks()[0]!.id}`;
      const post = (quote: string) => call('POST', '/api/knowledge/facts', { node: 'service:billing', text: 'Billing is deployed on Tuesdays only.', said: 'Anna', from: '2026-10-05', basis: [{ doc, quote }] });
      expect((await post('Deploys go out on Fridays.')).status).toBe(400);
      const f = (await post('Deploys go out on Tuesdays only.')).body as { id: number };
      expect(((await call('GET', '/api/knowledge/as-of?day=2026-10-04&q=billing')).body as { facts: unknown[] }).facts).toEqual([]);
      expect(((await call('GET', '/api/knowledge/as-of?day=2026-10-05&q=billing')).body as { facts: { id: number }[] }).facts.map((x) => x.id)).toEqual([f.id]);
      w.put('Deploys go out every day.', 'c2');
      w.claims.check();
      expect(((await call('GET', '/api/knowledge/doubts')).body as { facts: { id: number }[] }).facts.map((x) => x.id)).toEqual([f.id]);
      await page.goto(`${url}/#knowledge/node/service/billing`);
      await page.click('[data-knode-filter=doubt]');
      const row = `[data-knode-fact="${f.id}"]`;
      await page.waitForSelector(`${row} [data-fact-doubt]`);
      expect(await page.textContent(`${row} [data-fact-claimed]`)).toMatch(/in doubt docs\/deploy\.md does not say it any more.*said by Anna · true from 2026-10-05/);
      await page.click(`${row} details summary`);
      expect(await page.getAttribute(`${row} [data-ground=doc]`, 'data-ok')).toBe('false');
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.locator(row).scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'claim-doubt.png') }); }
      await page.click(`${row} [data-fact-claim=still]`);
      await page.waitForSelector(`${row} [data-fact-doubt]`, { state: 'detached' });
      expect(w.k.getFact(f.id)).toMatchObject({ status: 'confirmed', source: { claim: { said: 'Anna', sure: { by: 'dana' }, basis: [] } } });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 60_000);
});
