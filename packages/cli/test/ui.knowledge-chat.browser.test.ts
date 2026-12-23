/**
 * The knowledge chat in a real browser (SPEC §5.6.12): "Ask about this" on a point of the map's sphere opens a chat about
 * it beside the page; the answer cites facts and docs ([F8], [D1]) and a click on a reference lights the fact on the
 * entity page (or the node on the sphere); a request to change facts comes back as a card (a checklist when there are
 * several) that changes nothing until the person confirms; changing a fact another person confirmed asks why; Undo; "I
 * don't know from what dop knows"; earlier questions on the entity page; a 390 px phone. A stubbed model, sample data.
 * With DOP_SHOTS=<dir> it writes the previews. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ChatService, KnowledgeChat, KnowledgeView, Operator, ScriptedModel } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const DAY = 86_400_000;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kchat-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), [
    `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme, owners: [lee] }`,
    `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform, owners: [dana] }`,
    `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  description: Invoices and payments\n  repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing }]\n  environments: [staging, prod]\n  dependsOn: [ledger]`,
    `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
    `${H('Service', 'gateway')}spec: { title: API gateway, team: payments, dependsOn: [billing] }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(join(dir, 'agents'));
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const k = store.knowledge('acme');
  const anna = { kind: 'person' as const, by: 'anna' };
  const f = {
    owner: k.addFact({ node: 'service:billing', text: 'Billing is owned by the payments team; dana is the lead.', status: 'confirmed', source: anna }),
    restart: k.addFact({ node: 'service:billing', text: 'To restart billing, run kubectl rollout restart deployment/billing, one replica at a time.', status: 'confirmed', source: { ...anna, topic: 'howto' } }),
    invoices: k.addFact({ node: 'service:billing', text: 'Billing writes invoices to the ledger service.', status: 'confirmed', source: anna }),
    staging: k.addFact({ node: 'service:billing', text: 'Billing staging is reset every night at 02:00.', status: 'confirmed', source: { kind: 'person', by: 'bob' } }),
    prod: k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod runs two replicas.', status: 'confirmed', source: anna }),
    learned: k.addFact({ node: 'service:billing', text: 'Billing migrations take about four minutes.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.72, origin: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy of billing', at: Date.now() - DAY } } }),
    ledger: k.addFact({ node: 'service:ledger', text: 'Ledger is append-only; never delete rows.', status: 'confirmed', source: anna }),
  };
  k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: '4f1c2e9a7b', bytes: 900, chunks: [{ heading: 'Restart', text: 'To restart billing run kubectl rollout restart deployment/billing and watch the pods.' }] });
  k.setRepo({ service: 'billing', repo: 'gitea:acme/billing', commit: '4f1c2e9a7b', at: Date.now() - 3_600_000, ok: true, files: 1, chunks: 1, skipped: [], errors: [] });
  // the stubbed model: an answer with references; a bulk change; one it cannot answer
  const model = new ScriptedModel({ structured: { chat: (r) => {
    const q = r.prompt.split('Their new question:').at(-1)!.toLowerCase();
    if (q.includes('kafka')) return { answer: `I don't know from what dop knows. It knows how billing is restarted [F${f.restart.id}].`, unknown: true, actions: [] };
    if (q.includes('invoices moved')) return { answer: `Three changes wait for your Confirm: archive [F${f.invoices.id}], change [F${f.staging.id}] and add the prod replicas.`, unknown: false, actions: [
      { op: 'archive', fact: `F${f.invoices.id}`, why: 'invoices go to S3 since December' },
      { op: 'edit', fact: `F${f.staging.id}`, text: 'Billing staging is reset every night at 03:00.' },
      { op: 'add', text: 'Billing prod runs 3 replicas behind the API gateway.', env: 'prod' },
    ] };
    return { answer: `Run kubectl rollout restart deployment/billing, one replica at a time [F${f.restart.id}]. The runbook says to watch the pods [D1]. Migrations take about four minutes, not confirmed yet [F${f.learned.id}].`, unknown: false, actions: [] };
  } } });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const kc = new KnowledgeChat({ store, know: k, workspace: 'acme', view: () => view, model, modelId: () => 'claude-haiku-5-5' });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, knowledge: kc });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('bob', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, chat, knowledge: view, knowledgeChat: kc, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, token, f, k, chat };
}

async function shot(page: Page, name: string, widths = [1440, 390]): Promise<void> {
  if (!SHOTS) return;
  const vp = page.viewportSize()!;
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(SHOTS, `${name}-${width}-dusk.png`) });
  }
  await page.setViewportSize(vp);
  await page.waitForTimeout(150);
}

describe.runIf(!!PW)('the knowledge chat', () => {
  it('Ask about this on the sphere → a cited answer; references light the fact; fact changes only on Confirm (warning, reason, bulk, undo); earlier questions; 390 px', async () => {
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

      // ---- the map: a point's card has "Ask about this"; the chat opens beside the page, about that node
      await page.goto(`${url}/#knowledge`);
      await page.waitForSelector('[data-knowledge-map] canvas[data-drawn]');
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-pop]:not([hidden]) [data-kmap-pop-ask]');
      await page.click('[data-kmap-pop-ask]');
      await page.waitForSelector('[data-kchat="service:billing"].open');
      await page.waitForTimeout(300);
      expect(await page.textContent('[data-kchat] [data-chattitle]')).toBe('About: Billing API (service)');
      expect(await page.$$eval('[data-kchat] [data-kchat-scope-opt]', (xs) => xs.map((x) => `${x.getAttribute('data-kchat-scope-opt')}:${x.getAttribute('aria-pressed')}`))).toEqual(['this:true', 'below:false', 'related:false']);
      // the page stays usable beside it: on a wide screen the drawer does not cover the map
      const cv = (await page.locator('[data-knowledge-map] canvas').boundingBox())!;
      const dr = (await page.locator('[data-kchat]').boundingBox())!;
      expect(cv.x + cv.width).toBeLessThanOrEqual(dr.x + 1);
      await page.fill('[data-kchat] #chatbox', 'how do I restart billing?');
      await page.press('[data-kchat] #chatbox', 'Enter');
      await page.waitForSelector('[data-kchat] [data-kchat-answer]');
      const answer = '[data-kchat] [data-kchat-answer]';
      expect(await page.$$eval(`${answer} [data-cite]`, (xs) => xs.map((x) => x.getAttribute('data-cite')))).toEqual([`F${w.f.restart.id}`, 'D1', `F${w.f.learned.id}`]);
      expect(await page.textContent(`${answer} .kfrom`)).toMatch(/^From \d+ facts, 1 doc excerpt · this only$/);
      await shot(page, 'kchat-overview');
      // a reference on the map: its node selected on the sphere, its card at it
      await page.click(`${answer} [data-cite=F${w.f.restart.id}]`);
      await page.waitForFunction(() => (document.querySelector('[data-kmap-pop]:not([hidden]) b')?.textContent || '') === 'Billing API');

      // ---- the entity page: the chat stays; a reference lights the fact row
      await page.click('[data-kmap-pop-open]');
      await page.waitForSelector('[data-knode="service:billing"]');
      expect(await page.isVisible('[data-kchat="service:billing"]')).toBe(true);
      expect(await page.isVisible('[data-knode-ask]')).toBe(true);
      await page.click(`${answer} [data-cite=F${w.f.restart.id}]`);
      await page.waitForSelector(`[data-knode-fact="${w.f.restart.id}"].hi`);

      // ---- a bulk change, scope "with related": a checklist; nothing changed yet
      await page.click('[data-kchat] [data-kchat-scope-opt=related]');
      await page.fill('[data-kchat] #chatbox', 'invoices moved to S3: remove the ledger fact, staging resets at 03:00 now, add: prod runs 3 replicas');
      await page.press('[data-kchat] #chatbox', 'Enter');
      await page.waitForSelector('[data-kchat] [data-kfacts]');
      const card = '[data-kchat] [data-kfacts]';
      expect(await page.$$eval(`${card} [data-kfact-act]`, (xs) => xs.map((x) => `${x.getAttribute('data-op')}:${x.getAttribute('data-state')}`))).toEqual(['archive:open', 'edit:open', 'add:open']);
      expect(await page.locator(`${card} [data-kfact-pick]`).count()).toBe(3);
      // anna confirmed the fact to archive: who and when, and a reason is asked; bob's own fact has no warning
      expect(await page.textContent(`${card} [data-kfact-warn="0"]`)).toMatch(/^Confirmed by anna on .*: say why you change it\.$/);
      expect(await page.locator(`${card} [data-kfact-warn="1"]`).count()).toBe(0);
      expect(await page.textContent(`${card} [data-kfact-old="1"]`)).toBe('Billing staging is reset every night at 02:00.');
      expect(await page.inputValue(`${card} [data-kfact-text="2"]`)).toBe('Billing prod runs 3 replicas behind the API gateway.');
      expect(await page.textContent(`${card} [data-kfact-act="2"]`)).toContain('environment prod');
      expect(w.k.getFact(w.f.invoices.id)!.status).toBe('confirmed');
      await page.evaluate(() => document.querySelector('[data-kchat] [data-kfacts]')!.scrollIntoView({ block: 'end' }));
      await shot(page, 'kchat-node-card');
      // the person edits the added text; confirms without a reason: the archive waits, the other two are done
      await page.fill(`${card} [data-kfact-text="2"]`, 'Billing prod runs 3 replicas behind the API gateway (since December).');
      await page.click(`${card} [data-kfacts-confirm]`);
      await page.waitForFunction(() => document.querySelectorAll('[data-kchat] [data-kfacts] [data-state=done]').length === 2);
      expect(await page.textContent(`${card} .err`)).toContain('was confirmed by anna: say why');
      const added = w.k.listFacts({ nodes: ['service:billing/env:prod'], status: ['confirmed'] }).find((x) => x.text.includes('(since December)'))!;
      expect(added.source).toMatchObject({ kind: 'person', by: 'bob', origin: { kind: 'chat' } });
      expect(w.k.getFact(w.f.staging.id)!.text).toBe('Billing staging is reset every night at 03:00.');
      // the page shows it at once: the edited fact lit
      await page.waitForSelector(`[data-knode-fact="${w.f.staging.id}"].kchanged`);
      // with a reason the archive goes too
      await page.fill(`${card} [data-kfact-reason="0"]`, 'invoices go to S3 since December');
      await page.click(`${card} [data-kfacts-confirm]`);
      await page.waitForSelector(`${card} [data-kfact-act="0"][data-state=done]`);
      expect(w.k.getFact(w.f.invoices.id)!.status).toBe('retired');
      await page.waitForFunction((id) => !document.querySelector(`[data-knode-fact="${id}"]`), w.f.invoices.id);
      // undo the added fact
      await page.click(`${card} [data-kfact-undo="2"]`);
      await page.waitForSelector(`${card} [data-kfact-act="2"][data-state=undone]`);
      expect(w.k.getFact(added.id)!.status).toBe('retired');

      // ---- what dop does not know
      await page.fill('[data-kchat] #chatbox', 'does billing use kafka?');
      await page.press('[data-kchat] #chatbox', 'Enter');
      await page.waitForSelector('[data-kchat] .msg.unknown');
      expect(await page.textContent('[data-kchat] .msg.unknown')).toContain("I don't know from what dop knows.");
      await shot(page, 'kchat-node');

      // ---- earlier questions on the entity page
      await page.reload();
      await page.waitForSelector('[data-knode-earlier]');
      expect(await page.$$eval('[data-knode-earlier] li button', (xs) => xs.map((x) => x.textContent))).toEqual(['does billing use kafka?', 'invoices moved to S3: remove the ledger fact, staging resets at 03:00 now, add: prod runs 3 replicas', 'how do I restart billing?']);
      await page.click('[data-knode-earlier] li button >> nth=0');
      await page.waitForSelector('[data-kchat="service:billing"].open [data-kchat-answer]');

      // ---- a phone: the chat is a sheet over the page, nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(250);
      const sheet = (await page.locator('[data-kchat]').boundingBox())!;
      expect(sheet.width).toBeLessThanOrEqual(390);
      expect(sheet.x).toBeGreaterThanOrEqual(0);
      expect(await page.evaluate('document.documentElement.scrollWidth - innerWidth')).toBeLessThanOrEqual(0);
      await page.click('[data-kchat] .x');
      await page.waitForFunction(() => !document.querySelector('[data-kchat]'));
      expect(await page.evaluate(() => document.body.classList.contains('kchat-on'))).toBe(false);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
