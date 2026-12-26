import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, KnowledgeView, Operator, ScriptedModel, type StepContext } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform, owners: [dana] }`,
  `${H('OrgUnit', 'storefront')}spec: { level: team, title: Storefront, parent: platform }`,
  `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing, docsPath: docs/ }]\n  environments: [prod]\n  dependsOn: [ledger]`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments, repos: [{ host: gitea, credential: gitea-docs, repo: acme/ledger, docsPath: docs/ }] }`,
  `${H('Service', 'shop')}spec: { title: Shop, team: storefront }`,
  // another profile with a service of the same name: never on acme's map
  `${H('OrgUnit', 'globex-co', 'globex')}spec: { level: company, title: Globex }`,
  `${H('Service', 'billing', 'globex')}spec: { title: Globex Billing, team: globex-co }`,
].join('\n---\n');

const DAY = 86_400_000;
const ctx = (service: string | null): StepContext => ({ step: 'triage', role: 'triage', service, tokens: { instructions: 1, ticket: 1, knowledge: 1, tools: 0, history: 0, total: 3 }, budget: 2000, over: false, dropped: 0, items: [], tools: [], narrowed: [] });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kmap-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let now = Date.parse('2026-12-18T10:00:00Z');
  const store = new SqliteStateStore(':memory:', { now: () => now });
  const k = store.knowledge('acme');
  const anna = { kind: 'person' as const, by: 'anna' };
  const f = {
    company: k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket.', status: 'confirmed', source: anna, always: true }),
    billing1: k.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD.', status: 'confirmed', source: anna }),
    billing2: k.addFact({ node: 'service:billing', text: 'Billing restarts one replica at a time.', status: 'confirmed', source: anna, always: true }),
    prod: k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod has three replicas.', status: 'confirmed', source: anna }),
    billing3: k.addFact({ node: 'service:billing', text: 'Billing logs go to Loki.', status: 'confirmed', source: anna }),
    proposed: k.addFact({ node: 'service:billing', text: 'Billing takes four minutes to roll.', status: 'proposed', source: { kind: 'agent', by: 'x' } }),
    expired: k.addFact({ node: 'service:ledger', text: 'Ledger freeze until Monday.', status: 'confirmed', source: anna, expires: now - 1000 }),
  };
  k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Restart', text: 'kubectl rollout restart' }, { heading: 'Scale', text: 'kubectl scale' }] });
  k.setRepo({ service: 'billing', repo: 'gitea:acme/billing', commit: 'c1', at: now - 3 * DAY, ok: true, files: 1, chunks: 2, skipped: [], errors: [] });
  store.knowledge('globex').addFact({ node: 'service:billing', text: 'Globex billing is run by a vendor.', status: 'confirmed', source: anna, always: true });
  store.knowledge('acme');
  // steps of tasks that used billing: two in the last week, one 20 days ago, one too old; another profile's task does not count
  const step = (task: string, ws: string, at: number, service: string | null) => {
    if (!store.getTask(task)) store.upsertTask({ key: task, workspace: ws, title: `${task} title`, state: 'Done' });
    const keep = now; now = at; store.audit({ task, actor: 'core', kind: 'step.context', data: ctx(service) }); now = keep;
  };
  step('PAY-1', 'acme', now - 1 * DAY, 'billing');
  step('PAY-1', 'acme', now - 1 * DAY + 60_000, 'billing');
  step('PAY-2', 'acme', now - 20 * DAY, 'billing');
  step('PAY-3', 'acme', now - 40 * DAY, 'billing');
  step('LED-1', 'acme', now - 2 * DAY, 'ledger');
  step('OPS-1', 'acme', now - 2 * DAY, null);
  step('GLX-1', 'globex', now - 1 * DAY, 'billing');
  const view = new KnowledgeView({ store, know: store.knowledge('acme'), catalogue: () => cat, workspace: 'acme', now: () => now });
  return { cat, store, view, f, now: () => now };
}

describe('the knowledge map', () => {
  it('every node with counts and its best facts, the tree and dependsOn as edges, docs import and use per service', () => {
    const { view, f, now } = world();
    const m = view.map();
    const ids = m.nodes.map((n) => n.id).sort();
    expect(ids).toEqual(['org:acme-co', 'org:payments', 'org:platform', 'org:storefront', 'service:billing', 'service:billing/env:prod', 'service:billing/repo:gitea:acme/billing', 'service:ledger', 'service:ledger/repo:gitea:acme/ledger', 'service:shop'].sort());
    const n = (id: string) => m.nodes.find((x) => x.id === id) as Record<string, any>;
    // the tree's parent links and the dependency
    expect(m.edges.filter((e) => e.kind === 'depends')).toEqual([{ from: 'service:billing', to: 'service:ledger', kind: 'depends' }]);
    expect(m.edges).toContainEqual({ from: 'org:payments', to: 'service:billing', kind: 'parent' });
    expect(m.edges).toContainEqual({ from: 'service:billing', to: 'service:billing/env:prod', kind: 'parent' });
    expect(m.edges.filter((e) => e.kind === 'parent').length).toBe(9);
    // counts: billing's subtree has 4 confirmed, 1 proposed, 2 chunks; the company counts everything below
    expect(n('service:billing').total).toEqual({ confirmed: 4, proposed: 1, chunks: 2 });
    expect(n('org:acme-co').own).toEqual({ confirmed: 1, proposed: 0, chunks: 0 });
    expect(n('org:acme-co').total).toEqual({ confirmed: 6, proposed: 1, chunks: 2 });   // the expired ledger fact is still counted, as on the tree
    expect(n('org:storefront').total).toEqual({ confirmed: 0, proposed: 0, chunks: 0 });
    expect(n('org:payments').owners).toEqual(['dana']);
    expect(m.waiting).toBe(1);
    // the best three: always-given first, then the newest; never a proposed or an expired one
    expect(n('service:billing').top.map((x: { id: number }) => x.id)).toEqual([f.billing2.id, f.billing3.id, f.prod.id]);
    expect(n('service:ledger').top).toEqual([]);
    expect(n('org:acme-co').top).toEqual([{ id: f.company.id, text: 'Every prod change needs a ticket.', always: true }]);
    // dependencies both ways
    expect(n('service:billing').dependsOn).toEqual([{ name: 'ledger', known: true }]);
    expect(n('service:ledger').neededBy).toEqual(['billing']);
    // docs: billing imported 3 days ago, ledger never; the repository node has its own import
    expect(n('service:billing').docs).toEqual({ repos: 1, synced: 1, failed: 0, oldest: now() - 3 * DAY, newest: now() - 3 * DAY });
    expect(n('service:ledger').docs).toEqual({ repos: 1, synced: 0, failed: 0, oldest: null, newest: null });
    expect(n('service:shop').docs.repos).toBe(0);
    expect(n('service:billing/repo:gitea:acme/billing').docs).toMatchObject({ ok: true, files: 1, chunks: 2 });
    // use: billing 2 calls in 7 days, 3 in 30 (two tasks); the old one and the other profile's task do not count
    expect(n('service:billing').used).toEqual({ calls7: 2, calls30: 3, tasks30: 2, last: now() - DAY + 60_000 });
    expect(n('service:billing').tasks.map((t: { task: string; steps: number }) => [t.task, t.steps])).toEqual([['PAY-1', 2], ['PAY-2', 1]]);
    expect(n('service:billing').tasks[0].title).toBe('PAY-1 title');
    expect(n('service:ledger').used).toMatchObject({ calls7: 1, calls30: 1, tasks30: 1 });
    expect(n('service:shop').used).toEqual({ calls7: 0, calls30: 0, tasks30: 0, last: null });
    // nothing of the other profile: not its fact, not its task, not its service
    const all = JSON.stringify(m);
    expect(all).not.toContain('Globex');
    expect(all).not.toContain('GLX-1');
    expect(all).not.toContain('vendor');
    // reading the map counts nothing as read
    expect(view.map().nodes.length).toBe(m.nodes.length);
  });

  it('the Tree\'s marks per node: learned, expired, starter facts with a blank, failed docs imports (a service: its subtree)', () => {
    const { view, store, now } = world();
    const k = store.knowledge('acme');
    k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod keeps 30 days of logs.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.7 } });
    k.addFact({ node: 'org:payments', text: 'Payments on-call is [to fill: where].', status: 'proposed', source: { kind: 'import', by: 'template' } });
    k.setRepo({ service: 'ledger', repo: 'gitea:acme/ledger', commit: 'c2', at: now(), ok: false, files: 0, chunks: 0, skipped: [], errors: ['denied'] });
    const n = (id: string) => view.view().nodes.find((x) => x.id === id)!;
    // billing: the agent's proposal and the learned one on its environment
    expect(n('service:billing').marks).toEqual({ learned: 2, expired: 0, blanks: 0, failed: 0 });
    expect(n('service:billing/env:prod').marks).toEqual({ learned: 1, expired: 0, blanks: 0, failed: 0 });
    expect(n('service:ledger').marks).toEqual({ learned: 0, expired: 1, blanks: 0, failed: 1 });
    expect(n('org:payments').marks).toEqual({ learned: 0, expired: 0, blanks: 1, failed: 0 });
    expect(n('org:acme-co').marks).toEqual({ learned: 0, expired: 0, blanks: 0, failed: 0 });
  });

  it('another profile has its own map: its tree only, none of acme\'s facts or use', () => {
    const { store, cat, now } = world();
    const g = new KnowledgeView({ store, know: store.knowledge('globex'), catalogue: () => cat, workspace: 'globex', now });
    const m = g.map();
    expect(m.nodes.map((n) => n.id).sort()).toEqual(['org:globex-co', 'service:billing']);
    const billing = m.nodes.find((n) => n.id === 'service:billing') as Record<string, any>;
    expect(billing.title).toBe('Globex Billing');
    expect(billing.top.map((x: { text: string }) => x.text)).toEqual(['Globex billing is run by a vendor.']);
    expect(billing.used).toMatchObject({ calls7: 1, calls30: 1, tasks30: 1 });
    expect(billing.tasks.map((t: { task: string }) => t.task)).toEqual(['GLX-1']);
    expect(JSON.stringify(m)).not.toContain('Argo CD');
    store.knowledge('acme');
  });

  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('GET /api/knowledge/map: signed in only, read-only; 404 where no knowledge is kept', async () => {
    const { store, cat, view } = world();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kmap-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', ['platform-lead']);
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const get = async (auth: boolean) => fetch(`http://127.0.0.1:${port}/api/knowledge/map`, { headers: auth ? { Authorization: `Bearer ${t}` } : {} });
    expect((await get(false)).status).toBe(401);
    const r = await get(true);
    expect(r.status).toBe(200);
    const m = await r.json() as { nodes: { id: string }[]; edges: unknown[]; waiting: number };
    expect(m.nodes.length).toBe(10);
    expect(m.waiting).toBe(1);
    expect(JSON.stringify(m)).not.toContain('Globex');
    await api.close();
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens } as ConstructorParameters<typeof ApiServer>[0]);
    const p2 = (await api.listen(0)).port;
    expect((await fetch(`http://127.0.0.1:${p2}/api/knowledge/map`, { headers: { Authorization: `Bearer ${t}` } })).status).toBe(404);
  });
});
