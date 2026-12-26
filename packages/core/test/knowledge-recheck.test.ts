/**
 * Recheck instead of asking (SPEC §5.6.19): before a question about a learned proposal or a fact untouched for 90 days,
 * dop reads docs, sources and the cluster (read only). Same → stamped (a proposal confirmed by `recheck`, so nobody is
 * asked); different → a correction proposed; not found → asked as before, not looked at again for 7 days. Code drops a
 * verdict whose quote is not in its evidence; a day has a cap; the kill switch stops it.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { LEARN_DEFAULTS, RECHECK_PER_DAY, Recheck, ScriptedModel, clusterReader, docsReader, syncRepo, type DocsHost, type RecheckReader } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const DAY = 86_400_000;

function world(o: { checks?: (prompt: string) => unknown[]; blocked?: string; readers?: RecheckReader[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-recheck-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: acme-co, namespaces: [billing] }`,
  ].join('\n---\n'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const w = { now: Date.now() };
  const evidence: RecheckReader = { name: 'fake', read: async () => [{ by: 'docs acme/billing docs/deploy.md', text: 'Billing deploys go through Argo CD.\nBilling runs 3 replicas in prod.' }] };
  const model = new ScriptedModel({ structured: { report: (req) => ({ checks: o.checks ? o.checks(req.prompt) : [] }) }, costUsd: 0.003 });
  const r = new Recheck({ store, know, catalogue: () => cat, workspace: 'acme', readers: o.readers ?? [evidence], model, learner: { blocked: () => o.blocked, settings: () => LEARN_DEFAULTS }, now: () => w.now });
  return { r, store, know, model, w };
}

describe('recheck instead of asking', () => {
  it('same → a proposal confirmed by recheck and stamped; different → a correction proposed; unknown → asked as before', async () => {
    const ids: Record<string, number> = {};
    const t = world({ checks: () => [
      { fact: `F${ids.argo}`, verdict: 'same', evidence: ['E1'], quote: 'Billing deploys go through Argo CD.' },
      { fact: `F${ids.replicas}`, verdict: 'different', evidence: ['E1'], quote: 'Billing runs 3 replicas in prod.', correction: 'Billing runs 3 replicas in prod.' },
      { fact: `F${ids.owner}`, verdict: 'same', evidence: ['E1'], quote: 'Billing is owned by Payments.' },
    ] });
    const learned = (text: string) => t.know.addFact({ node: 'service:billing', text, status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.6 } }).id;
    ids.argo = learned('Billing is deployed with Argo CD.');
    ids.owner = learned('Billing is owned by the Payments team.');
    // a confirmed fact nobody touched for 100 days
    ids.replicas = t.know.addFact({ node: 'service:billing', text: 'Billing runs 2 replicas in prod.', status: 'confirmed', source: { kind: 'person', by: 'anna' } }).id;
    t.store.db.prepare('UPDATE knowledge_facts SET updated = ? WHERE id = ?').run(t.w.now - 100 * DAY, ids.replicas);
    expect(t.r.candidates().map((f) => f.id)).toEqual([ids.owner, ids.argo, ids.replicas]);
    const res = await t.r.run('dana');
    expect(res).toMatchObject({ checked: 3, same: 1, different: 1, unknown: 1, costUsd: 0.003 });
    expect(t.know.getFact(ids.argo)).toMatchObject({ status: 'confirmed', decidedBy: 'recheck' });
    expect(t.know.getFact(ids.owner)!.status).toBe('proposed'); // its quote is not in the evidence: unknown, asked as before
    const fix = t.know.listFacts({ status: ['proposed'] }).find((f) => f.replaces === ids.replicas)!;
    expect(fix).toMatchObject({ text: 'Billing runs 3 replicas in prod.', source: { kind: 'learned', by: 'recheck' } });
    expect(t.know.getFact(ids.replicas)!.status).toBe('confirmed');
    expect(t.r.stamp(ids.argo)).toMatchObject({ verdict: 'same', by: ['docs acme/billing docs/deploy.md'], quote: 'Billing deploys go through Argo CD.' });
    expect(t.r.stamp(ids.replicas)).toMatchObject({ verdict: 'different', correction: fix.id });
    // not looked at again for 7 days; the correction itself is not a candidate (it replaces a fact)
    expect(t.r.candidates().map((f) => f.id)).toEqual([]);
    t.w.now += 8 * DAY;
    expect(t.r.candidates().map((f) => f.id)).toEqual([ids.owner, ids.replicas]);
    expect(t.store.auditOf(['knowledge.recheck']).at(-1)).toMatchObject({ actor: 'dana', data: { checked: 3 } });
  });

  it('no evidence: no call; the kill switch and the day cap stop it', async () => {
    const t = world({ readers: [{ name: 'empty', read: async () => [] }] });
    t.know.addFact({ node: 'service:billing', text: 'Billing logs go to Loki.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.5 } });
    expect(await t.r.run()).toMatchObject({ checked: 1, unknown: 1, costUsd: 0 });
    expect(t.model.log.length).toBe(0);
    const off = world({ blocked: 'the kill switch is on' });
    off.know.addFact({ node: 'service:billing', text: 'Billing logs go to Loki.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.5 } });
    expect(await off.r.run()).toMatchObject({ checked: 0, why: 'the kill switch is on' });
    for (let i = 0; i < RECHECK_PER_DAY; i++) t.store.audit({ actor: 'dop', kind: 'knowledge.checked', data: { workspace: 'acme', fact: 1000 + i, verdict: 'unknown', by: [], run: 1 } });
    expect((await t.r.run()).why).toMatch(/a day/);
  });

  it('the readers: imported docs by search, the cluster\'s Deployments of the service\'s namespaces', async () => {
    const t = world();
    const host: DocsHost = { head: async () => 'c1', list: async () => [{ path: 'docs/deploy.md', size: 60 }], read: async () => Buffer.from('# Deploy\n\nBilling deploys go through Argo CD from the main branch, every weekday.') };
    await syncRepo({ know: t.know, service: 'billing', spec: { host: 'gitea', credential: 'gitea-token', repo: 'acme/billing', docsPath: 'docs/' }, host, limits: { maxFiles: 10, maxFileKb: 64 }, now: () => t.w.now });
    const f = t.know.addFact({ node: 'service:billing', text: 'Billing deploys with Argo CD.', status: 'proposed', source: { kind: 'learned', by: 'learn' } });
    const docs = await docsReader(t.know).read('service:billing', [f]);
    expect(docs[0]).toMatchObject({ by: 'docs acme/billing docs/deploy.md' });
    expect(docs[0]!.text).toContain('Argo CD');
    const paths: string[] = [];
    const kube = { get: async (p: string) => { paths.push(p); return { status: 200, body: { items: [{ metadata: { name: 'billing-api' }, spec: { replicas: 3, template: { spec: { containers: [{ image: 'registry.example/billing:1.4' }] } } } }] } }; } };
    const ev = await clusterReader(kube, () => ['billing']).read('service:billing', [f]);
    expect(paths).toEqual(['/apis/apps/v1/namespaces/billing/deployments']);
    expect(ev).toEqual([{ by: 'cluster namespace billing', text: 'Deployment billing-api in namespace billing: 3 replicas, images registry.example/billing:1.4' }]);
  });
});
