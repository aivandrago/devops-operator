/**
 * Knowledge → Export / Import in a real browser (docs/knowledge-export.md), against a real serve with sample data: the
 * menu in the Knowledge head and on a node's page, a JSON and a Markdown export download, an edited file shows its
 * plan (changed, new, duplicate, the same) and stores nothing until Import; a duplicate brought in anyway; Undo.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps the previews.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp, unzip } from '@devops-operator/core';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kx-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [prod] }`,
    `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
  ].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  const anna = { kind: 'person' as const, by: 'anna' };
  k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: { ...anna, topic: 'rule' }, always: true });
  k.addFact({ node: 'org:payments', text: 'Payments on-call is reached in #pay-oncall.', status: 'confirmed', source: anna });
  k.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD from the main branch.', status: 'confirmed', source: anna });
  k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod runs three replicas behind the gateway.', status: 'confirmed', source: anna });
  k.addFact({ node: 'service:ledger', text: 'Ledger is append-only; never delete rows.', status: 'confirmed', source: anna });
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { dir, url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('knowledge export and import in the browser', () => {
  it('exports JSON and Markdown, shows the plan of an edited file, imports one batch and undoes it', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
      const page = await ctx.newPage();
      page.setDefaultTimeout(90_000);
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`${w.url}/`);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'light'); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);

      // the menu in the Knowledge head, next to + Add
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('.phd [data-kx-menu=""]');
      expect(await page.isVisible('.phd [data-add]')).toBe(true);
      await page.click('.phd [data-kx-menu=""] summary');
      expect(await page.getAttribute('.phd [data-kx-export]', 'href')).toBe('#knowledge/transfer/export');
      await page.click('.phd [data-kx-export]');
      await page.waitForSelector('[data-kx-export-card]');
      // the node's page has its own: that branch
      await page.goto(`${w.url}/#knowledge/node/team/payments`);
      await page.waitForSelector('[data-kx-menu="org:payments"]');
      expect(await page.getAttribute('[data-kx-menu="org:payments"] [data-kx-export]', 'href')).toBe('#knowledge/transfer/export?node=org%3Apayments');

      // export: JSON, the whole base
      await page.goto(`${w.url}/#knowledge/transfer/export`);
      await page.waitForSelector('[data-kx-go-export]');
      await shot(page, 'knowledge-export-1440-light');
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-kx-go-export]')]);
      expect(dl.suggestedFilename()).toBe('acme.knowledge.json');
      const bundle = JSON.parse(readFileSync((await dl.path())!, 'utf8'));
      expect(bundle).toMatchObject({ schema: 'dop.knowledge/v1', profile: 'acme', exportedBy: 'anna' });
      expect(bundle.facts).toHaveLength(5);
      // Markdown of one branch
      await page.goto(`${w.url}/#knowledge/transfer/export?node=org%3Apayments`);
      await page.waitForSelector('[data-kx-format=md]');
      await page.check('[data-kx-format=md]');
      const [dm] = await Promise.all([page.waitForEvent('download'), page.click('[data-kx-go-export]')]);
      expect(dm.suggestedFilename()).toBe('acme-acme-co-payments.knowledge.zip');
      expect(unzip(readFileSync((await dm.path())!)).map((f) => f.path).sort()).toEqual(['README.md', 'payments.md', 'payments/billing.md', 'payments/billing/env-prod.md', 'payments/ledger.md']);

      // import an edited file: one changed, one new, one much like a fact here
      const billing = bundle.facts.find((f: { text: string }) => f.text.startsWith('Billing deploys'));
      billing.text = 'Billing deploys through Argo CD from the main branch, never by hand.';
      bundle.facts.push({ id: -1, node: 'service:ledger', text: 'Ledger backups run every night at 03:00.', status: 'confirmed', author: 'anna', authorKind: 'person', created: 0, updated: 0, source: { kind: 'person', by: 'anna' } });
      bundle.facts.push({ id: -2, node: 'service:ledger', text: 'The ledger is append-only: never delete rows.', status: 'confirmed', author: 'anna', authorKind: 'person', created: 0, updated: 0, source: { kind: 'person', by: 'anna' } });
      const file = join(w.dir, 'edited.json');
      writeFileSync(file, JSON.stringify(bundle));
      await page.goto(`${w.url}/#knowledge/transfer/import`);
      await page.waitForSelector('[data-kx-file]');
      await page.setInputFiles('[data-kx-file]', file);
      await page.click('[data-kx-planbtn]');
      await page.waitForSelector('[data-kx-plan]');
      expect(await page.isVisible('[data-kx-edited]')).toBe(true);
      expect(await page.textContent('[data-kx-count=changed]')).toBe('1 changed');
      expect(await page.textContent('[data-kx-count=new]')).toBe('1 new');
      expect(await page.textContent('[data-kx-count=duplicate]')).toBe('1 duplicate');
      expect(await page.textContent('[data-kx-count=same]')).toBe('4 the same');
      expect(await page.textContent('[data-kx-fact="new-2"]')).toContain('Ledger is append-only; never delete rows.');
      // nothing stored by the plan
      expect((await (await ctx.request.get(`${w.url}/api/knowledge/imports`)).json()).imports).toEqual([]);
      await shot(page, 'knowledge-import-plan-1440-light');
      // the duplicate brought in anyway: the plan is asked again
      await page.check('[data-kx-include="new-2"]');
      await expect.poll(async () => page.textContent('[data-kx-apply]'), { timeout: 30_000 }).toBe('Import 3 facts');
      await page.click('[data-kx-apply]');
      await page.waitForSelector('[data-kx-done="I1"]');
      await page.waitForSelector('[data-kx-batch="I1"] [data-kx-undo]');
      const facts = async () => (await (await ctx.request.get(`${w.url}/api/knowledge/proposals`)).json());
      expect(JSON.stringify(await facts())).toContain('never by hand');
      await page.click('[data-kx-batch="I1"] [data-kx-undo]');
      await page.waitForFunction(() => !document.querySelector('[data-kx-batch="I1"] [data-kx-undo]'));
      expect(await page.textContent('[data-kx-batch="I1"]')).toContain('undone by anna');
      expect(JSON.stringify(await facts())).not.toContain('never by hand');
      // the phone
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#knowledge/transfer/import`);
      await page.waitForSelector('[data-kx-import-card]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await shot(page, 'knowledge-transfer-390-light');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 300_000);
});
