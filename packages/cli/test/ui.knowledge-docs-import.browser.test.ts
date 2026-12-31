/**
 * Knowledge → Import of a person's own documents in a real browser (docs/knowledge-export.md, "Your own Markdown"):
 * a hand-written Markdown with front-matter is labelled as such (no digest warning, no "From ?"), shows its cost before
 * the model reads it, then the extraction preview (new, duplicate, each with file › heading); the import is one batch
 * with the file kept as a document on its node, and Undo; a zip with folders plans them as nodes, or all on one node;
 * an export with nothing in it says so instead of an empty plan.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps the previews (Haze, 1440).
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp, zip } from '@devops-operator/core';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const GHP = `ghp\x5f${'A1b2C3d4'.repeat(5)}`;
const KB = `---\ntitle: DevOps KB & handoff\nowner: ops\n---\n# DevOps KB & handoff\n\nWhat the next person needs.\n\n## Deploys\n\nBilling deploys go through Argo CD from the main branch.\nDeploy windows are Tuesdays and Thursdays.\n\n## Access\n\nThe old bastion token was ${GHP}; it is revoked.\n`;

async function world(o: { tree?: string[]; sourceFacts?: unknown[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kd-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), (o.tree ?? [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments }`,
  ]).map((x) => x.replace(/^KIND (\S+) (\S+)\n/, (_, k: string, n: string) => H(k, n))).join('\n---\n'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { kind: 'task', title: 'x', summary: 'x' }, sourceFacts: o.sourceFacts ?? [
    { text: 'Billing deploys go through Argo CD from the main branch.', quote: 'Billing deploys go through Argo CD from the main branch.' },
    { text: 'Deploy windows are Tuesdays and Thursdays.', quote: 'Deploy windows are Tuesdays and Thursdays.' },
  ], costUsd: 0.004 }));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  st.knowledge('acme').addFact({ node: 'org:acme-co', text: 'Deploy windows are Tuesdays and Thursdays only.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const errs: string[] = [];
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--model', `scripted:${script}`, '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: (s) => errs.push(s) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}): ${errs.join('\n')}`)));
  });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { dir, url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('knowledge import of your own documents in the browser', () => {
  it('a hand-written Markdown: labelled, cost first, extraction preview, one batch with the document, Undo; a zip with folders; an empty export', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(90_000);
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`${w.url}/`);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);

      // the owner's case: his own Markdown, front-matter and all
      const md = join(w.dir, 'DevOps KB & handoff.md');
      writeFileSync(md, KB);
      await page.goto(`${w.url}/#knowledge/transfer/import`);
      await page.waitForSelector('[data-kx-file]');
      expect(await page.getAttribute('[data-kx-file]', 'accept')).toContain('.markdown');
      await page.setInputFiles('[data-kx-file]', md);
      await page.click('[data-kx-planbtn]');
      await page.waitForSelector('[data-kx-plan][data-kx-kind=documents]');
      expect(await page.textContent('[data-kx-foreign]')).toBe('Your own Markdown (not a dop export)');
      const head = await page.textContent('[data-kx-plan] .row');
      expect(head).toContain('DevOps KB & handoff.md');
      expect(head).toContain('into acme');
      expect(head).not.toContain('?');
      expect(await page.$('[data-kx-edited]')).toBeNull();
      expect(await page.textContent('[data-kx-docfile="DevOps KB & handoff.md"]')).toContain('Acme');
      expect(await page.getAttribute('[data-kx-ai]', 'data-kx-ai')).toBe('on');
      expect(await page.textContent('[data-kx-extract]')).toBe('Extract facts (at most $0.10)');
      expect(await page.textContent('[data-kx-apply=documents]')).toBe('Store 1 file as documents only');
      expect((await (await ctx.request.get(`${w.url}/api/knowledge/imports`)).json()).imports).toEqual([]);
      await shot(page, 'kb-import-own-md-plan-1440-haze');

      // the extraction preview: one new, one much like a fact here; each with the file and heading it rests on
      await page.click('[data-kx-extract]');
      await page.waitForSelector('[data-kx-ai=extracted]');
      expect(await page.getAttribute('[data-kx-fact=D1]', 'data-plan')).toBe('new');
      expect(await page.textContent('[data-kx-fact=D1] [data-kx-source]')).toContain('DevOps KB & handoff.md › DevOps KB & handoff > Deploys');
      expect(await page.getAttribute('[data-kx-fact=D2]', 'data-plan')).toBe('duplicate');
      expect(await page.textContent('[data-kx-fact=D2]')).toContain('Deploy windows are Tuesdays and Thursdays only.');
      expect(await page.textContent('[data-kx-apply=facts]')).toBe('Import 1 fact and 1 document');
      await shot(page, 'kb-import-own-md-extracted-1440-haze');
      await page.click('[data-kx-apply=facts]');
      await page.waitForSelector('[data-kx-done="I1"]');
      expect(await page.textContent('[data-kx-done="I1"]')).toContain('1 document');
      const props = JSON.stringify(await (await ctx.request.get(`${w.url}/api/knowledge/proposals`)).json());
      expect(props).toContain('Billing deploys go through Argo CD from the main branch.');
      // the file is a document on its node (the secret masked in it: the core tests)
      await page.goto(`${w.url}/#knowledge/node/company/acme-co?tab=docs`);
      await page.waitForSelector('[data-kdoc="import:I1/DevOps KB & handoff.md"]');
      await shot(page, 'kb-import-node-docs-1440-haze');
      // Undo takes the fact and the document back
      await page.goto(`${w.url}/#knowledge/transfer/import`);
      await page.waitForSelector('[data-kx-batch="I1"] [data-kx-undo]');
      expect(await page.textContent('[data-kx-batch="I1"]')).toContain('from file DevOps KB & handoff.md');
      await page.click('[data-kx-batch="I1"] [data-kx-undo]');
      await page.waitForFunction(() => !document.querySelector('[data-kx-batch="I1"] [data-kx-undo]'));
      expect(JSON.stringify(await (await ctx.request.get(`${w.url}/api/knowledge/proposals`)).json())).not.toContain('Billing deploys go through Argo CD from the main branch.');

      // a zip with folders, in one top folder: Payments is the team here, Guides a new node; or all on one node
      const z = join(w.dir, 'ops-kb.zip');
      writeFileSync(z, zip([{ path: 'ops-kb/Payments/runbook.md', text: '# Runbook\r\n\r\nRestart one pod at a time.\r\n' }, { path: 'ops-kb/Guides/onboarding.md', text: '# Onboarding\n\nAccess comes through the request form.' }, { path: 'ops-kb/logo.png', text: 'x' }]));
      await page.setInputFiles('[data-kx-file]', z);
      await page.click('[data-kx-planbtn]');
      await page.waitForSelector('[data-kx-folder=Guides]');
      expect(await page.textContent('[data-kx-foreign]')).toBe('Your own documents (not a dop export)');
      expect(await page.getAttribute('[data-kx-folder=Payments]', 'data-action')).toBe('use');
      expect(await page.getAttribute('[data-kx-folder=Guides]', 'data-action')).toBe('create');
      expect(await page.textContent('[data-kx-skipped]')).toContain('Not taken (1)');
      await shot(page, 'kb-import-zip-folders-1440-haze');
      await page.check('[data-kx-layout-opt=one]');
      await page.waitForFunction(() => !document.querySelector('[data-kx-folder]'));
      expect(await page.textContent('[data-kx-docfile="Guides/onboarding.md"]')).toContain('Acme');

      // a dop export with nothing in it: said, Import off
      const empty = join(w.dir, 'empty.json');
      writeFileSync(empty, JSON.stringify({ schema: 'dop.knowledge/v1', profile: 'acme', exportedAt: '2026-12-01T00:00:00Z', exportedBy: 'anna', scope: null, history: false, nodes: [], facts: [], learned: [], masked: [], digest: '' }));
      await page.setInputFiles('[data-kx-file]', empty);
      await page.click('[data-kx-planbtn]');
      await page.waitForSelector('[data-kx-nothing]');
      expect(await page.textContent('[data-kx-nothing]')).toContain('No dop facts or nodes in this file');
      expect(await page.isDisabled('[data-kx-apply]')).toBe(true);
      expect(await page.textContent('[data-kx-from]')).toBe('dop export of acme, into acme');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 300_000);

  it('services and teams found in the text: New parts found in the plan, the switch, the import, the Tree, Review learned knowledge', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const line = (t: string, about?: Record<string, string>) => ({ text: t, quote: t, ...(about ? { about } : {}) });
    const w = await world({
      tree: [
        'KIND OrgUnit acme-co\nspec: { level: company, title: Acme }',
        'KIND OrgUnit engineering\nspec: { level: department, title: Engineering, parent: acme-co }',
        'KIND OrgUnit platform\nspec: { level: team, title: Platform, parent: engineering }',
        'KIND Service billing\nspec: { title: Billing API, team: platform }',
      ],
      sourceFacts: [
        line('Billing deploys go through Argo CD from the main branch.', { kind: 'service', name: 'billing' }),
        line('Billing has a release freeze on Fridays after 15:00.', { kind: 'service', name: 'Billing API' }),
        line('The payments service is owned by the SRE team.', { kind: 'service', name: 'Payments', in: 'SRE' }),
        line('Payments retries card charges three times before it gives up.', { kind: 'service', name: 'payments' }),
        line('The SRE team is on call in PagerDuty around the clock.', { kind: 'team', name: 'SRE', in: 'Engineering' }),
        line('SRE reviews every production change before it ships.', { kind: 'team', name: 'sre' }),
        line('Every change needs a ticket in the tracker.'),
      ],
    });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(90_000);
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`${w.url}/`);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const md = join(w.dir, 'ops-handoff.md');
      writeFileSync(md, ['# Ops handoff', '', 'Notes from the last on-call week.', '',
        '## Billing', '', 'Billing deploys go through Argo CD from the main branch.', 'Billing has a release freeze on Fridays after 15:00.', '',
        '## Payments', '', 'The payments service is owned by the SRE team.', 'Payments retries card charges three times before it gives up.', '',
        '## SRE', '', 'The SRE team is on call in PagerDuty around the clock.', 'SRE reviews every production change before it ships.', '',
        '## General', '', 'Every change needs a ticket in the tracker.', ''].join('\n'));
      await page.goto(`${w.url}/#knowledge/transfer/import`);
      await page.setInputFiles('[data-kx-file]', md);
      await page.click('[data-kx-planbtn]');
      await page.waitForSelector('[data-kx-plan][data-kx-kind=documents]');
      expect(await page.getAttribute('[data-kx-find]', 'data-kx-find')).toBe('on');
      await page.click('[data-kx-extract]');
      await page.waitForSelector('[data-kx-parts]');
      expect(await page.textContent('[data-kx-parts] h3')).toBe('New parts found (2)');
      expect(await page.getAttribute('[data-kx-part="service:payments"] [data-kx-part-facts]', 'data-kx-part-facts')).toBe('2');
      expect(await page.textContent('[data-kx-part="service:payments"]')).toContain('Payments retries card charges three times');
      expect(await page.textContent('[data-kx-part="team:sre"]')).toContain('ops-handoff.md#Ops handoff > SRE');
      expect(await page.textContent('[data-kx-on-node="service:billing"]')).toContain('+2 facts');
      expect(await page.textContent('[data-kx-count=parts]')).toBe('2 new parts to review');
      await shot(page, 'kb-import-new-parts-1440-haze');
      // the switch off: as before, every fact on the file's node; on again: the parts are back (no second read)
      await page.click('[data-kx-find-sw]');
      await page.waitForFunction(() => !document.querySelector('[data-kx-parts]'));
      expect(await page.textContent('[data-kx-on-node="org:acme-co"]')).toContain('+7 facts');
      await page.click('[data-kx-find-sw]');
      await page.waitForSelector('[data-kx-parts]');
      await page.click('[data-kx-apply=facts]');
      await page.waitForSelector('[data-kx-done="I1"]');
      expect(await page.textContent('[data-kx-done="I1"]')).toContain('2 new parts to review');
      // the Tree: billing has its facts to review; the new parts wait for a person
      await page.goto(`${w.url}/#knowledge/tree/service:billing`);
      await page.waitForSelector('[data-ktree]');
      await page.waitForTimeout(400);
      await shot(page, 'kb-import-tree-after-1440-haze');
      // Review learned knowledge: the two new parts, with the file and heading they come from
      const learned = await (await ctx.request.get(`${w.url}/api/knowledge/learned`)).json() as { review: { ref: string; kind: string; title?: string }[] };
      const pay = learned.review.find((x) => x.kind !== 'fact' && /payments/i.test(x.title ?? ''))!;
      expect(pay).toBeTruthy();
      expect(learned.review.some((x) => x.kind !== 'fact' && /SRE/.test(x.title ?? ''))).toBe(true);
      await page.goto(`${w.url}/#knowledge/review/details/${pay.ref}`);
      await page.waitForSelector(`[data-rv-item="${pay.ref}"]`);
      expect(await page.textContent(`[data-rv-item="${pay.ref}"]`)).toContain('Payments');
      await page.waitForTimeout(300);
      await shot(page, 'kb-import-review-learned-1440-haze');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 300_000);
});
