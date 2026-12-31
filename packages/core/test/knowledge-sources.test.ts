/**
 * Sources instead of typing (SPEC §5.6.18): a link on an allowed doc site, a repository file of a Service, an uploaded
 * .md/.txt; dop proposes the facts the source says (each with its quote, the link kept), code drops what the text does
 * not show; the daily re-read proposes a changed statement as a correction, archives a proposed fact the source no
 * longer says and lists a confirmed one with Retire / Keep; an unchanged source costs no call.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { KnowledgeSources, LEARN_DEFAULTS, ScriptedModel, clearDocCache, type DocGet, type DocsHost } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;

const PAGE1 = '# Billing runbook\n\nBilling deploys go through Argo CD from the main branch.\n\nRollback: run `argocd app rollback billing`.\n\nThe on-call rotation is in PagerDuty, team Payments.';
const PAGE2 = '# Billing runbook\n\nBilling deploys go through Argo CD from the release branch.\n\nThe on-call rotation is in PagerDuty, team Payments.';

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-src-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('  wip: 3\n', '  wip: 3\n  knowledge: { docSites: [docs.example.org] }\n'));
  writeFileSync(join(dir, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co, repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing, docsPath: docs/ }] }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const know = store.knowledge('acme');
  const w = { page: PAGE1, file: 'Deploy window: Tuesdays and Thursdays 10:00-12:00 UTC.', now: Date.now(), gets: 0, facts: [] as { text: string; quote: string }[] };
  const get: DocGet = async () => { w.gets++; return { status: 200, type: 'text/markdown', body: Buffer.from(w.page) }; };
  const host: DocsHost = { head: async () => 'c0ffee00', list: async (_r, _c, prefix) => [{ path: `${prefix}window.md`, size: w.file.length }], read: async () => Buffer.from(w.file) };
  const model = new ScriptedModel({ structured: { report: () => ({ facts: w.facts }) }, costUsd: 0.002 });
  const s = new KnowledgeSources({ store, know, catalogue: () => cat, workspace: 'acme', model, learner: { blocked: () => undefined, settings: () => LEARN_DEFAULTS }, hostFor: () => host, get, now: () => w.now });
  return { s, store, know, model, w };
}

describe('knowledge sources', () => {
  beforeEach(() => clearDocCache());

  it('a link: proposed facts with their quote and the link; a quote not in the page is dropped; refused sites and repos', async () => {
    const { s, know, w, store } = world();
    w.facts = [
      { text: 'Billing deploys go through Argo CD from the main branch.', quote: 'Billing deploys go through Argo CD from the main branch.' },
      { text: 'Roll billing back with argocd app rollback billing.', quote: 'Rollback: run argocd app rollback billing.' },
      { text: 'Billing runs in three regions.', quote: 'Billing runs in three regions' },
    ];
    const r = await s.add('dana', { node: 'service:billing', kind: 'url', url: 'https://docs.example.org/billing/runbook' });
    expect(r.source).toMatchObject({ kind: 'url', ref: 'https://docs.example.org/billing/runbook', where: 'Billing API', by: 'dana' });
    const after = await r.read;
    expect(after.lastRead).toMatchObject({ ok: true, proposed: 2, changed: 0, gone: 0, costUsd: 0.002 });
    const facts = know.listFacts({ nodes: ['service:billing'] });
    expect(facts.map((f) => [f.status, f.text]).sort()).toEqual([['proposed', 'Billing deploys go through Argo CD from the main branch.'], ['proposed', 'Roll billing back with argocd app rollback billing.']]);
    expect(facts[0]!.source).toMatchObject({ kind: 'import', by: 'dana', note: `src:${after.id}`, evidence: ['https://docs.example.org/billing/runbook', expect.any(String)] });
    const read = store.auditOf(['knowledge.source.read']).at(-1)!.data as { dropped: string[] };
    expect(read.dropped).toEqual(['Billing runs in three regions.: the quote is not in the source']);
    await expect(s.add('dana', { node: 'service:billing', kind: 'url', url: 'https://evil.example.com/x' })).rejects.toThrow(/not on the list|allowed|not one of/i);
    await expect(s.add('dana', { node: 'service:billing', kind: 'url', url: 'https://docs.example.org/billing/runbook' })).rejects.toThrow(/already/);
    await expect(s.add('dana', { node: 'service:billing', kind: 'repo', repo: 'acme/other', path: 'a.md' })).rejects.toThrow(/not one dop reads/);
    await expect(s.add('mcp:bot', { node: 'service:billing', kind: 'url', url: 'https://docs.example.org/a' })).rejects.toThrow(/may not add/);
    await expect(s.add('dana', { node: 'service:billing', kind: 'upload', name: 'x.pdf', text: 'a' })).rejects.toThrow(/Markdown or text/);
  });

  it('the daily re-read: unchanged costs nothing; changed → a correction; gone → proposed archived, confirmed listed; Retire / Keep', async () => {
    const { s, know, w, model } = world();
    w.facts = [
      { text: 'Billing deploys go through Argo CD from the main branch.', quote: 'Billing deploys go through Argo CD from the main branch.' },
      { text: 'Roll billing back with argocd app rollback billing.', quote: 'Rollback: run `argocd app rollback billing`.' },
      { text: 'The billing on-call rotation is in PagerDuty, team Payments.', quote: 'The on-call rotation is in PagerDuty, team Payments.' },
    ];
    const src = await (await s.add('dana', { node: 'service:billing', kind: 'url', url: 'https://docs.example.org/billing/runbook' })).read;
    const [deploy, rollback] = [know.listFacts({ nodes: ['service:billing'] }).find((f) => /main branch/.test(f.text))!, know.listFacts({ nodes: ['service:billing'] }).find((f) => /rollback/.test(f.text))!];
    know.decideFact(deploy.id, 'confirmed', 'dana');
    know.decideFact(rollback.id, 'confirmed', 'dana');
    const calls = model.log.length;
    w.now += 86_400_000;
    await s.tick();
    expect(model.log.length).toBe(calls); // the same text: no call
    // the page changes: the deploy branch is different, the rollback line is gone
    w.page = PAGE2;
    w.facts = [
      { text: 'Billing deploys go through Argo CD from the release branch.', quote: 'Billing deploys go through Argo CD from the release branch.' },
      { text: 'The billing on-call rotation is in PagerDuty, team Payments.', quote: 'The on-call rotation is in PagerDuty, team Payments.' },
    ];
    w.now += 86_400_000;
    await s.tick();
    const now = s.list('service:billing')[0]!;
    expect(now.lastRead).toMatchObject({ ok: true, proposed: 0, changed: 1, gone: 1 });
    const fix = know.listFacts({ nodes: ['service:billing'], status: ['proposed'] }).find((f) => /release branch/.test(f.text))!;
    expect(fix.replaces).toBe(deploy.id);
    expect(now.gone).toEqual([{ id: rollback.id, text: rollback.text }]);
    expect(() => s.gone('dana', src.id, { fact: rollback.id, action: 'nope' })).toThrow(/retire or keep/);
    expect(s.gone('dana', src.id, { fact: rollback.id, action: 'retire' }).gone).toEqual([]);
    expect(know.getFact(rollback.id)!.status).toBe('retired');
    expect(s.remove('dana', src.id)).toEqual({ removed: src.id });
    expect(s.list()).toEqual([]);
  });

  it('the quote is a ground of the fact: in doubt when the page drops it, cleared when it is back, kept on a person\'s word', async () => {
    const { s, know, w } = world();
    const F = { text: 'Roll billing back with argocd app rollback billing.', quote: 'Rollback: run `argocd app rollback billing`.' };
    w.facts = [F];
    const src = await (await s.add('dana', { node: 'service:billing', kind: 'url', url: 'https://docs.example.org/billing/runbook' })).read;
    const id = know.listFacts({ nodes: ['service:billing'] })[0]!.id;
    expect(know.getFact(id)!.source.claim).toMatchObject({ basis: [{ kind: 'source', source: src.id, ok: true }] });
    know.decideFact(id, 'confirmed', 'dana');
    const day = async (page: string, facts: typeof w.facts) => { w.page = page; w.facts = facts; w.now += 86_400_000; await s.tick(); return know.getFact(id)!; };
    expect(await day(PAGE2, [])).toMatchObject({ status: 'confirmed', source: { claim: { doubt: { why: 'docs.example.org/billing/runbook does not say it any more' } } } });
    expect((await day(PAGE1, [F])).source.claim!.doubt).toBeUndefined();
    expect((await day(PAGE2, [])).source.claim!.doubt).toBeDefined();
    s.gone('dana', src.id, { fact: id, action: 'keep' });
    expect(know.getFact(id)!.source.claim).toEqual({ basis: [], sure: { at: w.now, by: 'dana' } });
  });

  it('a repository file and an upload; a failed read is said; the model off is said', async () => {
    const { s, know, w } = world();
    w.facts = [{ text: 'Billing deploys only on Tuesdays and Thursdays, 10:00-12:00 UTC.', quote: 'Deploy window: Tuesdays and Thursdays 10:00-12:00 UTC.' }];
    const repo = await (await s.add('dana', { node: 'service:billing', kind: 'repo', repo: 'acme/billing', path: 'docs/window.md' })).read;
    expect(repo).toMatchObject({ kind: 'repo', ref: 'acme/billing:docs/window.md', title: 'acme/billing docs/window.md', lastRead: { ok: true, proposed: 1 } });
    expect(know.listFacts({ nodes: ['service:billing'] })[0]!.source.evidence?.[0]).toBe('acme/billing docs/window.md');
    w.facts = [{ text: 'Billing secrets live in Vault under kv/billing.', quote: 'Billing secrets live in Vault under kv/billing.' }];
    const up = await (await s.add('dana', { node: 'org:acme-co', kind: 'upload', name: 'notes.md', text: '# Notes\n\nBilling secrets live in Vault under kv/billing.' })).read;
    expect(up.lastRead).toMatchObject({ ok: true, proposed: 1 });
    expect(know.listFacts({ nodes: ['org:acme-co'] })[0]!.status).toBe('proposed');
    const missing = await (await s.add('dana', { node: 'service:billing', kind: 'repo', repo: 'acme/billing', path: 'docs/sub/none.md' })).read;
    expect(missing.lastRead).toMatchObject({ ok: false, why: 'docs/sub/none.md is not in acme/billing at c0ffee00' });
    const { store } = (s as unknown as { o: { store: RecordStateStore } }).o;
    const off = new KnowledgeSources({ store, know, catalogue: (s as unknown as { o: { catalogue: () => never } }).o.catalogue, workspace: 'acme', learner: { blocked: () => 'learning is off (spec.context.learning.enabled)', settings: () => LEARN_DEFAULTS }, now: () => w.now });
    const r = await (await off.add('dana', { node: 'service:billing', kind: 'upload', name: 'more.txt', text: 'Billing logs go to Loki.' })).read;
    expect(r.lastRead).toMatchObject({ ok: false, why: 'learning is off (spec.context.learning.enabled)' });
  });
});
