/**
 * Quick answers on findings in a real browser (SPEC §5.11.6): Not current, Expected (a reason), Not needed (on its
 * target or everywhere, with where the real fix is for a URL probe), each with Undo; several at once with the count to
 * confirm; Suggest marks one with a line of why and applies nothing; the Muted tab lists every mute with Unmute. A real
 * core over memState, sample data only. Haze and Dusk at 1440 and 390 px. Runs only with DOP_PLAYWRIGHT=<path to
 * playwright-core>; DOP_SHOTS=<dir> writes the screenshots.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ApiServer, ApiTokens, FindingMutes, FindingSuggester, KnowledgeView, Operator, ScriptedModel } from '@devops-operator/core';
import { memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;

describe.skipIf(!PW)('quick answers on findings', () => {
  it('Not current, Expected, Not needed with Undo; bulk with the count; Suggest marks one; the Muted tab with Unmute', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fq-'));
    cpSync(EXAMPLES, join(dir, 'cat'), { recursive: true });
    writeFileSync(join(dir, 'cat', 'fq.yaml'), [
      `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
      `${H('Service', 'ops')}spec: { title: Ops, repos: [{ host: gitea, credential: gitea-docs, repo: acme/ops }] }`,
      `${H('Service', 'crm')}spec: { title: CRM, repos: [{ host: gitea, credential: gitea-docs, repo: acme/crm }] }`,
    ].join('\n---\n'));
    const cat = () => loadCatalogue(join(dir, 'cat'));
    const store = memState();
    const know = store.knowledge('acme');
    know.addFact({ node: 'service:crm', text: 'crm.example.com was decommissioned on 2026-12-29: the admin panel replaced the CRM.', status: 'confirmed', source: { kind: 'person', by: 'ann' } });
    know.putFile({ service: 'ops', repo: 'gitea:acme/ops', path: 'monitoring/scrape.yml', sha: 's1', commit: 'c1', bytes: 80, chunks: [{ heading: 'blackbox', text: "- job_name: blackbox\n  static_configs:\n    - targets: ['https://crm.example.com/health', 'https://shop.example.com/health']", node: 'service:ops' }] });
    const alert = (key: string, title: string, data: Record<string, unknown>) => store.upsertFinding({ workspace: 'acme', kind: 'alert', key, title, figure: 4, hours: null, data: { source: 'mon', severity: 'warning', state: 'firing', ...data }, proposal: `${title}.` }).finding;
    const probe = alert('alert:mon:p1', 'ProbeFailed: https://crm.example.com/health', { alert: 'ProbeFailed', fingerprint: 'p1', labels: { alertname: 'ProbeFailed', job: 'blackbox', instance: 'https://crm.example.com/health' } });
    const disk = (host: string) => alert(`alert:mon:d-${host}`, `DiskSpaceHigh on ${host}: disk 91% full`, { alert: 'DiskSpaceHigh', host, fingerprint: `d-${host}`, labels: { host, instance: host } });
    const d1 = disk('web-1'), d2 = disk('web-2'), d3 = disk('db-1'), lab = disk('lab-1');

    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann', ['platform-lead']);
    const catalogue = cat();
    const op = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', owner: 't' });
    const knowledge = new KnowledgeView({ store, know, catalogue: () => catalogue, workspace: 'acme' });
    const findingSuggester = new FindingSuggester({ store, workspace: 'acme', search: (t, l) => knowledge.search(t, l) });
    const api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, knowledge, findingSuggester, ui: (p) => uiFile(p) });
    const { port } = await api.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const mutes = new FindingMutes({ store, workspace: 'acme', now: Date.now });
    const open = () => store.listFindings({ workspace: 'acme', status: 'open' }).filter((f) => !mutes.active(f)).map((f) => f.id);
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-itab]', { timeout: 30_000 });
      await page.evaluate(() => { location.hash = '#inbox/findings'; });
      await page.click('[data-fold-toggle=proposals]');
      const bar = (id: number) => `[data-fquick="${id}"]`;
      await page.waitForSelector(bar(probe.id));
      // every open finding: the three answers and Suggest, in the reply card's button row
      expect(await page.$$eval(`${bar(probe.id)} button`, (bs) => bs.map((x) => x.textContent))).toEqual(['Not current', 'Expected', 'Not needed', 'Suggest']);
      expect(await page.$$eval('[data-fquick]', (els) => els.length)).toBe(5);
      expect(await page.getAttribute(`${bar(probe.id)} [data-quick=expected]`, 'title')).toMatch(/muted for good with a short reason/);

      // ---- Suggest: marks Not needed from the knowledge's fact; nothing is applied
      await page.click(`${bar(probe.id)} [data-quick-suggest]`);
      await page.waitForSelector(`${bar(probe.id)} [data-quick=not-needed][data-suggested]`);
      expect(await page.textContent(`${bar(probe.id)} [data-quick-why]`)).toMatch(/Suggested: Not needed · the knowledge says: “crm.example.com was decommissioned/);
      expect(open()).toContain(probe.id);
      expect(store.listMutes('acme')).toEqual([]);
      if (SHOTS) await shots(page, 'suggest', `${bar(probe.id)}`);

      // ---- Not needed on the probe: the real fix is the probe in monitoring/scrape.yml, with Create ticket
      await page.click(`${bar(probe.id)} [data-quick=not-needed]`);
      await page.waitForSelector('[data-quick-fix="monitoring/scrape.yml"]');
      expect(await page.textContent('[data-quick-hint]')).toMatch(/remove the probe in acme\/ops: monitoring\/scrape\.yml/);
      expect(await page.textContent('[data-quick-scope=target]')).toBe('On https://crm.example.com/health (1)');
      expect(await page.isVisible('[data-quick-ticket]')).toBe(true);
      if (SHOTS) await shots(page, 'not-needed-hint', '[data-quick-form=not-needed]');
      await page.click('[data-quick-go=not-needed]');
      await page.waitForSelector('#toast:has-text("Not needed: alert ProbeFailed on https://crm.example.com/health")');
      expect(open()).not.toContain(probe.id);
      // Undo: back
      await page.click('#toast button:has-text("Undo")');
      await page.waitForSelector('#toast:has-text("Undone: 1 unmuted")');
      expect(store.listMutes('acme')).toEqual([]);
      await page.waitForSelector(bar(probe.id));

      // ---- Expected: the reason is required
      await page.click(`${bar(lab.id)} [data-quick=expected]`);
      await page.click('[data-quick-go=expected]');
      expect(await page.textContent('[data-quick-form=expected] .ferr')).toMatch(/Say in a few words why/);
      await page.fill('[data-quick-reason=expected]', 'the load test box fills its disk on purpose');
      await page.click('[data-quick-go=expected]');
      await page.waitForSelector('#toast:has-text("Expected: 1 muted for good")');
      expect(store.getMute('acme', lab.key)).toMatchObject({ mode: 'forever', fp: 'quick:expected', reason: 'the load test box fills its disk on purpose', by: 'ann' });

      // ---- Not current: one click, resolved now
      await page.waitForSelector(bar(d3.id));
      await page.click(`${bar(d3.id)} [data-quick=not-current]`);
      await page.waitForSelector('#toast:has-text("Not current: 1 resolved")');
      expect(store.getFinding(d3.id)!.status).toBe('resolved');

      // ---- several at once: tick two, Not needed everywhere, the count to confirm, one Undo
      await page.waitForSelector(`[data-fsel="${d1.id}"]`);
      await page.check(`[data-fsel="${d1.id}"]`);
      await page.check(`[data-fsel="${d2.id}"]`);
      await page.click('[data-bulk-quick=not-needed]');
      expect(await page.textContent('[data-quick-form=not-needed] [data-quick-count]')).toBe('2 findings selected.');
      await page.click('[data-quick-form=not-needed] [data-quick-scope=everywhere]');
      if (SHOTS) await shots(page, 'bulk', '[data-quick-form=not-needed]');
      await page.click('[data-quick-go=not-needed]:has-text("Stop raising 2")');
      await page.waitForSelector('#toast:has-text("Not needed: alert DiskSpaceHigh everywhere (2 findings)")');
      expect(store.getMute('acme', 'scope:am:DiskSpaceHigh@*')).toMatchObject({ fp: 'quick:not-needed', by: 'ann' });
      expect(open()).toEqual([probe.id]);
      // bulk Not current asks with the count
      await page.waitForSelector(`[data-fsel="${probe.id}"]`);
      await page.check(`[data-fsel="${probe.id}"]`);
      await page.click('[data-bulk-quick=not-current]');
      expect(await page.textContent('[data-quick-form=not-current] [data-quick-count]')).toMatch(/^Resolve 1 finding as not current\?/);
      await page.click('[data-quick-form=not-current] [data-quick-cancel]');
      expect(store.getFinding(probe.id)!.status).toBe('open');

      // ---- the Muted tab: the rule mute as one row with how many it holds, Expected with its reason on hover; Unmute
      await page.evaluate(() => { location.hash = '#inbox/findings?view=muted'; });
      await page.waitForSelector('[data-muted-list=muted-tab] [data-muted]');
      expect(await page.textContent('[data-fd-view=muted]')).toBe('Muted2');
      const rule = '[data-muted="scope:am:DiskSpaceHigh@*"]';
      expect(await page.textContent(`${rule} .mt`)).toBe('Not needed alert DiskSpaceHigh everywhere · holds 2 open findings');
      expect(await page.getAttribute(`[data-muted="${lab.key}"]`, 'title')).toBe('“the load test box fills its disk on purpose” · ann');
      expect(await page.textContent(`[data-muted="${lab.key}"] [data-quick-pill]`)).toBe('Expected');
      if (SHOTS) await shots(page, 'muted', '[data-muted-list=muted-tab]');
      await page.click(`${rule} [data-unmute]`);
      await page.waitForSelector('#toast:has-text("Unmuted: its findings are back in the list")');
      expect(store.getMute('acme', 'scope:am:DiskSpaceHigh@*')).toBeUndefined();
      expect(open().sort()).toEqual([probe.id, d1.id, d2.id].sort());
      expect(store.auditOf(['finding.not-needed', 'finding.expected', 'finding.not-current']).map((r) => [r.kind, r.actor])).toEqual([
        ['finding.not-needed', 'ann'], ['finding.expected', 'ann'], ['finding.not-current', 'ann'], ['finding.not-needed', 'ann']]);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await api.close();
    }
  }, 120_000);
});

/** Haze and Dusk at 1440 and 390, the part under test in view; back to Haze at 1440 after. */
async function shots(page: import('playwright-core').Page, name: string, sel: string): Promise<void> {
  await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.classList.remove('on'); });
  for (const theme of ['haze', 'dark']) {
    await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.setAttribute('data-theme', t); }, theme);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      // the phone's chat sheet stays closed in the pictures (the page is what they show)
      const x = await page.$('[data-chatpanel=side] .x');
      if (width === 390 && x && await x.isVisible()) { await x.evaluate((e) => (e as HTMLElement).click()); await page.waitForTimeout(300); }
      const el = await page.$(sel);
      if (el) await el.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: join(SHOTS!, `${name}-${width}-${theme === 'dark' ? 'dusk' : 'haze'}.png`) });
    }
  }
  await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); document.documentElement.setAttribute('data-theme', 'haze'); });
  await page.setViewportSize({ width: 1440, height: 1000 });
}
