/**
 * What a task needs to know, in a real browser (SPEC §5.6.13): a "Before I start" ask in Needs you with an answer field
 * per question, the answers saved as facts ("saved as F12 on Billing API · undo"), undo; the Gaps block on the entity
 * page with "+ Add fact"; the Gaps tile on Knowledge → Overview; Settings → Knowledge → Allowed doc sites, where the
 * starter list is offered unticked and "Propose this list" makes a Policy proposal that waits. Sample data, a real serve.
 * With DOP_SHOTS=<dir> it also writes the previews. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openWorkspaceState } from '@devops-operator/state';
import { addAsk, makeRedactor } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-tk-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co, owners: [dana] }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [staging, prod] }`,
  ].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const st = openWorkspaceState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  const dep = k.addFact({ node: 'service:billing', text: 'Billing is deployed by the Argo CD app billing-prod.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  st.upsertTask({ key: 'PAY-7', workspace: 'acme', title: 'Raise the billing worker memory', state: 'Done' });
  st.upsertTask({ key: 'PAY-8', workspace: 'acme', title: 'Rotate the billing webhook secret', state: 'Done' });
  const r = makeRedactor();
  addAsk(st, { task: 'PAY-7', kind: 'preflight', step: 'plan', by: 'core', mode: 'read-only',
    resolved: [{ need: 'deploy-method', label: 'Deploy method', how: 'fact', value: dep.text, fact: dep.id }, { need: 'repo', label: 'Repository', how: 'input', value: 'acme/billing' }],
    questions: [
      { id: 'owner', need: 'owner', label: 'Owner', text: 'Who owns this and decides about changes to it?', node: 'service:billing' },
      { id: 'change-window', need: 'change-window', label: 'Change window', text: 'When may changes go out (a change window, freeze days), and who must be told before?', node: 'service:billing' },
      { id: 'on-call', need: 'on-call', label: 'On call', text: 'Who is on call for it, and where do incidents go?', node: 'org:payments' },
    ] }, r);
  addAsk(st, { task: 'PAY-8', kind: 'step', step: 'rotate', by: 'task-agent', questions: [{ id: 'q1', text: 'Which services read the billing webhook secret?', node: 'service:billing' }] }, r);
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((res) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: res }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (path: string) => (await fetch(url + path, { headers: { Authorization: `Bearer ${anna}` } })).json() as Promise<any>;
  return { url, anna, call, stop: async () => { ac.abort(); await done; } };
}

async function shots(page: Page, name: string, sel?: string): Promise<void> {
  if (!SHOTS) return;
  const vp = page.viewportSize()!;
  await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) { t.classList.remove('on'); (t as HTMLElement).style.display = 'none'; } });
  for (const theme of ['dark', 'light']) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.setAttribute('data-theme', t); }, theme);
      await page.waitForTimeout(150);
      const path = join(SHOTS, `${name}-${width}-${theme === 'dark' ? 'dusk' : 'light'}.png`);
      // a live redraw may replace the element between the lookup and the shot: look it up again
      let shot = false;
      for (let i = 0; sel && !shot && i < 3; i++) { try { if (await page.locator(sel).count()) { await page.locator(sel).first().screenshot({ path, timeout: 5000 }); shot = true; } } catch { await page.waitForTimeout(300); } }
      if (!shot) await page.screenshot({ path, fullPage: true });
    }
  }
  await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); document.documentElement.setAttribute('data-theme', 'dark'); });
  await page.setViewportSize(vp);
}

describe.runIf(!!PW)('what a task needs to know', () => {
  it('Before I start in Needs you → answers saved as facts with undo; Gaps block and tile; allowed doc sites as a proposal', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // ---- Needs you: two rows, Before I start and the agent's question
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-needs-top] [data-sec=questions]');
      expect(await page.locator('[data-needs-top] [data-sec=questions]').count()).toBe(2);
      const row = page.locator('[data-needs-top] .nrow', { hasText: 'Before I start' });
      expect(await row.textContent()).toContain('Raise the billing worker memory');
      await row.locator('[data-row-open]').click();
      const card = page.locator('[data-question]').filter({ hasText: 'Before I start' });
      await card.waitFor();
      expect(await card.locator('[data-q-found]').textContent()).toMatch(/Deploy method.*\(F\d+\).*Repository.*from the ticket/);
      expect(await card.locator('.tqsave').first().textContent()).toContain('save as a fact on Billing API');
      expect(await card.locator('[data-q="on-call"] .tqsave').textContent()).toContain('Payments');
      await card.locator('[data-q-answer="owner"]').fill('Dana Kim, lead of payments');
      await card.locator('[data-q-answer="change-window"]').fill('Tue and Thu 10:00-16:00 UTC, tell #pay-ops');
      await card.locator('[data-q-answer="on-call"]').fill('the payments rota in #pay-oncall');
      await card.locator('[data-q-save="on-call"]').uncheck();
      await shots(page, 'before-i-start', '[data-question]');
      await card.locator('[data-q-send]').click();
      // the answered card: saved as F… on Billing API · undo; the unticked one is not saved
      const done = page.locator('[data-question-answered]');
      await done.waitFor();
      expect(await done.locator('[data-q-done="owner"]').textContent()).toMatch(/saved as F\d+ on Billing API · undo/);
      expect(await done.locator('[data-q-done="on-call"]').textContent()).toContain('not saved as a fact (unticked)');
      expect(await page.locator('[data-needs-top] [data-sec=questions]').count()).toBe(1);
      const facts = (await w.call('/api/knowledge/node/service/billing')).facts.items.map((f: { text: string; source: { by: string; task?: string } }) => [f.text, f.source.by, f.source.task]);
      expect(facts).toEqual(expect.arrayContaining([['Owner: Dana Kim, lead of payments', 'anna', 'PAY-7'], ['Change window: Tue and Thu 10:00-16:00 UTC, tell #pay-ops', 'anna', 'PAY-7']]));
      await shots(page, 'answered-saved', '[data-question-answered]');
      await done.locator('[data-q-done="change-window"] [data-q-undo]').click();
      await page.waitForFunction(() => document.querySelector('[data-question-answered] [data-q-done="change-window"]')?.textContent?.includes('undone'));
      const after = (await w.call('/api/knowledge/node/service/billing')).facts.items.map((f: { text: string }) => f.text);
      expect(after).not.toContain('Change window: Tue and Thu 10:00-16:00 UTC, tell #pay-ops');

      // ---- the entity page: Gaps with the open question of PAY-8 and "+ Add fact"
      await page.goto(`${w.url}/#knowledge/node/service/billing`);
      await page.waitForSelector('[data-knode-gaps]');
      expect(await page.getAttribute('[data-knode-gaps]', 'data-knode-gaps')).toBe('1');
      expect(await page.textContent('[data-blk=knode-gaps], [data-knode-gaps]')).toContain('Which services read the billing webhook secret?');
      await shots(page, 'gaps-block', '[data-knode-gaps]');
      await page.click('[data-gap-add]');
      await page.fill('[data-gap-text]', 'The billing webhook secret is read by billing-api and billing-worker');
      await page.click('[data-gap-save]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-knode-fact]')].some((x) => x.textContent?.includes('billing-worker')));

      // ---- Knowledge → Overview: the Gaps tile
      await page.goto(`${w.url}/#knowledge`);
      await page.waitForSelector('[data-kpi=k-gaps]');
      expect(await page.textContent('[data-kpi=k-gaps]')).toMatch(/Gaps\s*1\s*of 4 asked/);
      await shots(page, 'gaps-tile', '[data-knowledge-tiles]');

      // ---- Settings → Knowledge → Allowed doc sites: none in force, the starter list unticked, a proposal that waits
      await page.goto(`${w.url}/#settings/knowledge`);
      await page.waitForSelector('[data-doc-sites]');
      expect(await page.textContent('[data-ds-now]')).toContain('none: fetch_doc is not offered');
      expect(await page.locator('[data-ds-starter]').count()).toBe(10);
      expect(await page.locator('[data-ds-starter]:checked').count()).toBe(0);
      await page.check('[data-ds-starter="kubernetes.io"]');
      await page.check('[data-ds-starter="docs.docker.com"]');
      await page.fill('[data-ds-own]', 'docs.example.com/guide');
      await page.click('[data-ds-propose]');
      await page.waitForSelector('[data-ds-pending]');
      const ds = await w.call('/api/knowledge/doc-sites');
      expect(ds.sites).toEqual([]);                       // nothing is on before a second person approves
      expect(ds.pending).toHaveLength(1);
      await shots(page, 'doc-sites', '[data-doc-sites]');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
