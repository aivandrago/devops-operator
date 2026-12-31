/**
 * "Remember this" in the chat, in a real browser (SPEC §5.6.14): "запомни: …" in the Inbox chat becomes one confirmed
 * fact on the host the text names, shown inline ("Remembered on build-1: … · Undo · Move"); Move puts it on another
 * node, Undo archives it; "＋ Remember" on a person's own message keeps that message, and when nothing says where it
 * belongs dop asks in one line with the places to pick. A stubbed model (never asked for the prefix), sample data.
 * DOP_SHOTS=<dir> writes the previews. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ChatMemory, ChatService, KnowledgeView, Operator, ScriptedModel } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';
import { ddPick } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-remember-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(dir, 'agents', 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments }`,
    `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(join(dir, 'agents'));
  expect(cat.invalid).toEqual([]);
  const store = memState();
  const k = store.knowledge('acme');
  for (const h of ['build-1', 'store-2']) k.upsertLearned({ kind: 'node', type: 'host', name: h, title: h, node: `host:${h}`, status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'OPS-1', title: 'Disk full on the build host', at: Date.now() }, by: 'learn' });
  const model = new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'Three retries, then the job fails.' }) });
  const memory = new ChatMemory({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme' });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, memory });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('anna', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, chat, memory, knowledge: view, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, token, k, model, store };
}

describe.runIf(!!PW)('remember this in the chat', () => {
  it('"запомни: …" → Remembered on build-1 · Move · Undo; ＋ Remember on an own message → where? → kept', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    const shot = async (page: import('playwright-core').Page, name: string) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(SHOTS, name) });
    };
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${url}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.fill('input[aria-label="API token"]', w.token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-chatpanel] [data-chatgroup=questions]');

      const old = w.k.addFact({ node: 'host:build-1', text: 'Бэкапы build-1 уходят на store-2 в 02:00', status: 'confirmed', source: { kind: 'person', by: 'ben' } });
      // ---- the prefix: one confirmed fact on the host the text names, at once, no model
      await page.fill('[data-chatpanel] #chatbox', 'запомни: бэкапы build-1 в 03:15 уходят на store-2');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      const card = '[data-chatpanel] [data-remembered=saved]';
      await page.waitForSelector(card);
      expect((await page.textContent(card))!.replace(/\s+/g, ' ')).toContain('Remembered on build-1: бэкапы build-1 в 03:15 уходят на store-2');
      expect(await page.textContent(`${card} .krem-acts`)).toContain('confirmed as yours · the text names host build-1');
      const fact = Number(await page.getAttribute(card, 'data-fact'));
      expect(w.k.getFact(fact)).toMatchObject({ status: 'confirmed', node: 'host:build-1', by: 'anna' });
      expect(w.model.log).toEqual([]);
      // what was there already and is close to it, for the person to judge
      expect((await page.textContent(`${card} [data-remember-close]`))!.replace(/\s+/g, ' ')).toBe(`Close to what is there already. The same? Undo.F${old.id}: ${old.text}`);
      // the person's message has no Remember button any more: it is kept
      expect(await page.locator('[data-chatpanel] [data-remember-msg]').count()).toBe(0);
      await shot(page, '1-remember-chat-1440.png');

      // ---- Move: to store-2
      await page.click(`${card} [data-remember-move]`);
      await ddPick(page, `${card} [data-remember-move-to]`, 'host:store-2');
      await page.click(`${card} [data-remember-move-go]`);
      await page.waitForFunction(() => /store-2 \(moved\)/.test(document.querySelector('[data-chatpanel] [data-remembered=saved] .krem-h')?.textContent ?? ''));
      expect(w.k.getFact(fact)!.node).toBe('host:store-2');
      // ---- Undo: archived
      await page.click(`${card} [data-remember-undo]`);
      await page.waitForSelector('[data-chatpanel] [data-remembered=undone]');
      expect(w.k.getFact(fact)!.status).toBe('retired');

      // ---- ＋ Remember on an own message that names no place: dop asks where, in one line
      await page.fill('[data-chatpanel] #chatbox', 'Nightly jobs retry three times before they page someone');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('[data-chatpanel] [data-remember-msg]');
      await page.waitForSelector('[data-chatpanel] [data-msg=agent]:has-text("Three retries")');
      await page.click('[data-chatpanel] [data-remember-msg] >> nth=-1');
      await page.waitForSelector('[data-chatpanel] [data-remembered=ask] [data-remember-choose="service:billing"]');
      expect(await page.locator('[data-chatpanel] [data-remembered=ask] [data-remember-choose]').evaluateAll((x) => x.map((e) => e.getAttribute('data-remember-choose')).slice(0, 3))).toEqual(['org:acme-co', 'service:billing', 'service:ledger']);
      await shot(page, '1-remember-where-1440.png');
      await page.click('[data-chatpanel] [data-remembered=ask] [data-remember-choose="service:billing"]');
      await page.waitForSelector('[data-chatpanel] [data-remembered=chosen]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-chatpanel] [data-remembered=saved] [data-remember-where]')].some((e) => e.textContent === 'Billing API'));
      const kept = w.k.listFacts({ nodes: ['service:billing'] });
      expect(kept.map((f) => [f.text, f.status, f.by])).toEqual([['Nightly jobs retry three times before they page someone', 'confirmed', 'anna']]);
      expect(w.store.auditOf(['knowledge.remember']).map((r) => (r.data as { via: string }).via)).toEqual(['prefix', 'action']);

      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
