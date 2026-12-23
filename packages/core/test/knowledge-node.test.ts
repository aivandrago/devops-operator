import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, KnowledgeView, Operator, ScriptedModel, envsOf, groupOf, type StepContext } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co, owners: [lee] }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform, owners: [dana] }`,
  `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  description: Invoices and payments\n  repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing, docsPath: docs/ }]\n  environments: [prod, staging]\n  dependsOn: [ledger]`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
  `${H('Service', 'gateway')}spec: { title: Gateway, team: payments, dependsOn: [billing] }`,
  `${H('OrgUnit', 'globex-co', 'globex')}spec: { level: company, title: Globex }`,
  `${H('Service', 'billing', 'globex')}spec: { title: Globex Billing, team: globex-co }`,
].join('\n---\n');

const DAY = 86_400_000;
const ctx = (service: string): StepContext => ({ step: 'triage', role: 'triage', service, tokens: { instructions: 1, ticket: 1, knowledge: 1, tools: 0, history: 0, total: 3 }, budget: 2000, over: false, dropped: 0, items: [], tools: [], narrowed: [] });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-knode-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let now = Date.parse('2026-12-21T10:00:00Z');
  const store = new SqliteStateStore(':memory:', { now: () => now });
  const k = store.knowledge('acme');
  const anna = { kind: 'person' as const, by: 'anna' };
  const at = <T>(t: number, fn: () => T): T => { const keep = now; now = t; try { return fn(); } finally { now = keep; } };
  // a fact written long ago: stale (not changed for over 90 days)
  const old = at(now - 120 * DAY, () => k.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD.', status: 'confirmed', source: anna }));
  const f = {
    company: k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket.', status: 'confirmed', source: { ...anna, topic: 'rule' as const }, always: true }),
    team: k.addFact({ node: 'org:payments', text: 'Payments on-call is in #pay-oncall.', status: 'confirmed', source: anna }),
    old,
    runbook: k.addFact({ node: 'service:billing', text: 'To restart billing, roll one replica at a time with kubectl rollout restart.', status: 'confirmed', source: anna }),
    owner: k.addFact({ node: 'service:billing', text: 'Billing is owned by the payments team.', status: 'confirmed', source: anna }),
    prod: k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod has three replicas.', status: 'confirmed', source: anna }),
    staging: k.addFact({ node: 'service:billing', text: 'Billing staging resets every night.', status: 'confirmed', source: anna }),
    learned: k.addFact({ node: 'service:billing', text: 'Billing migrations take about four minutes.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.7, origin: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy', at: now - DAY } } }),
    ledger: k.addFact({ node: 'service:ledger', text: 'Ledger is append-only.', status: 'confirmed', source: anna }),
    retired: k.addFact({ node: 'service:billing', text: 'Billing runs on VMs.', status: 'confirmed', source: anna }),
  };
  k.decideFact(f.retired.id, 'retired', 'anna');
  k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Restart', text: 'kubectl rollout restart' }, { heading: 'Scale', text: 'kubectl scale' }] });
  k.setRepo({ service: 'billing', repo: 'gitea:acme/billing', commit: 'c1', at: now - DAY, ok: true, files: 1, chunks: 2, skipped: [], errors: [] });
  // a learned host and "billing runs-on it"
  k.upsertLearned({ kind: 'node', type: 'host', name: 'edge-1', title: 'edge-1', node: 'host:edge-1', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy', at: now - DAY }, by: 'learn' });
  k.upsertLearned({ kind: 'edge', type: 'edge', name: 'runs-on', title: 'billing runs-on edge-1', node: 'service:billing', target: 'host:edge-1', rel: 'runs-on', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy', at: now - DAY }, by: 'learn' });
  store.knowledge('globex').addFact({ node: 'service:billing', text: 'Globex billing is run by a vendor.', status: 'confirmed', source: anna });
  store.upsertTask({ key: 'PAY-1', workspace: 'acme', title: 'Slow deploy', state: 'Done' });
  store.upsertTask({ key: 'PAY-2', workspace: 'acme', title: 'Restart billing', state: 'Executing' });
  store.upsertTask({ key: 'GLX-1', workspace: 'globex', title: 'Other profile', state: 'Done' });
  at(now - 2 * DAY, () => store.audit({ task: 'PAY-2', actor: 'core', kind: 'step.context', data: ctx('billing') }));
  at(now - 2 * DAY, () => store.audit({ task: 'GLX-1', actor: 'core', kind: 'step.context', data: ctx('billing') }));
  const view = new KnowledgeView({ store, know: store.knowledge('acme'), catalogue: () => cat, workspace: 'acme', now: () => now });
  return { cat, store, view, f, now: () => now };
}

describe('the page of one entity of the knowledge tree', () => {
  it('a service: ancestors, children, related, every fact grouped, counts for the tiles; read-only', () => {
    const { view, f, store } = world();
    const before = store.knowledge('acme').getFact(f.runbook.id)!.reads;
    const v = view.node('service', 'billing');
    expect(v.entity).toMatchObject({ id: 'service:billing', kind: 'service', name: 'billing', title: 'Billing API', description: 'Invoices and payments', owners: ['dana'], environments: ['prod', 'staging'] });
    expect(v.entity.ownersFrom).toMatchObject({ id: 'org:payments' });
    expect(v.ancestors.map((a) => a.id)).toEqual(['org:acme-co', 'org:platform', 'org:payments']);
    expect(v.children.map((c) => c.id).sort()).toEqual(['service:billing/env:prod', 'service:billing/env:staging', 'service:billing/repo:gitea:acme/billing']);
    expect(v.related.map((r) => `${r.rel}:${r.dir}:${r.id}`).sort()).toEqual(['depends-on:out:service:ledger', 'needed-by:in:service:gateway', 'parent:out:org:payments', 'runs-on:out:host:edge-1']);
    // its own facts and those of its environments; the retired one and another profile's never
    const ids = v.facts.items.map((x) => x.id);
    expect(ids.sort((a, b) => a - b)).toEqual([f.old.id, f.runbook.id, f.owner.id, f.prod.id, f.staging.id, f.learned.id].sort((a, b) => a - b));
    expect(JSON.stringify(v)).not.toContain('Globex');
    expect(JSON.stringify(v)).not.toContain('runs on VMs');
    const g = (id: number) => v.facts.items.find((x) => x.id === id)!;
    expect(g(f.runbook.id).group).toBe('runbook');
    expect(g(f.owner.id).group).toBe('identity');
    expect(g(f.prod.id).group).toBe('environments');
    expect(g(f.prod.id).envs).toEqual(['prod']);
    expect(g(f.staging.id).envs).toEqual(['staging']);
    expect(g(f.learned.id)).toMatchObject({ group: 'learned', learned: true, confidence: 0.7, status: 'proposed', origin: { kind: 'task', ref: 'PAY-1', href: '#task/PAY-1' }, confirmedBy: null });
    expect(g(f.old.id).stale).toBe(true);
    expect(g(f.runbook.id)).toMatchObject({ stale: false, confirmedBy: 'anna', where: 'service billing' });
    // the groups in order, the rows in the order of their group
    expect(v.groups.map((x) => x.key)).toEqual(['identity', 'architecture', 'runbook', 'environments', 'decisions', 'learned']);
    const order = v.groups.map((x) => x.key);
    const seen = v.facts.items.map((x) => order.indexOf(x.group));
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    // the tiles
    expect(v.counts).toMatchObject({ facts: 6, confirmed: 5, proposed: 1, byPeople: 5, learned: 1, stale: 1, tasks: 2, people: 1, owners: 1 });
    expect(v.counts.docs).toMatchObject({ files: 1, chunks: 2, repos: 1, failed: 0, sources: 1 });
    expect(v.lastLearned).toBe(Date.parse('2026-12-21T10:00:00Z'));
    expect(v.tasks.map((t) => t.task).sort()).toEqual(['PAY-1', 'PAY-2']);
    expect(v.docs).toEqual([{ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', chunks: 2, tokens: expect.any(Number) }]);
    expect(v.envs.sort()).toEqual(['prod', 'staging']);
    // nothing was counted as read
    expect(store.knowledge('acme').getFact(f.runbook.id)!.reads).toBe(before);
  });

  it('a team: its own facts, then with everything below; counts below; ancestors and children', () => {
    const { view, f } = world();
    const t = view.node('team', 'payments');
    expect(t.entity).toMatchObject({ id: 'org:payments', kind: 'team', owners: ['dana'], ownersFrom: null });
    expect(t.ancestors.map((a) => a.title)).toEqual(['Acme', 'Platform']);
    expect(t.children.map((c) => c.id).sort()).toEqual(['service:billing', 'service:gateway', 'service:ledger']);
    expect(t.children.find((c) => c.id === 'service:billing')!.counts).toEqual({ confirmed: 5, proposed: 1, chunks: 2 });
    expect(t.facts.items.map((x) => x.id)).toEqual([f.team.id]);
    expect(t.facts.items[0]!.group).toBe('identity');
    expect(t.counts.below).toEqual({ confirmed: 7, proposed: 1, chunks: 2 });
    // its services' docs and tasks count for it
    expect(t.counts.docs.files).toBe(1);
    expect(t.counts.tasks).toBe(2);
    const below = view.node('team', 'payments', { below: true });
    expect(below.facts.all).toBe(8);
    expect(below.counts.facts).toBe(8);
    expect(below.facts.items.map((x) => x.where)).toContain('service ledger');
    // the company: its rule is a decision; by node id as well as by name
    const c = view.node('company', 'org:acme-co');
    expect(c.entity.id).toBe('org:acme-co');
    expect(c.ancestors).toEqual([]);
    expect(c.facts.items[0]).toMatchObject({ id: f.company.id, group: 'decisions', always: true, envs: ['prod'] });
  });

  it('filters, search, environment, paging; a host and an environment by id; unknown ones are 404', () => {
    const { view, f } = world();
    const q = (o: Parameters<typeof view.node>[2]) => view.node('service', 'billing', o).facts;
    expect(q({ filter: 'confirmed' }).items.map((x) => x.status)).not.toContain('proposed');
    expect(q({ filter: 'learned' }).items.map((x) => x.id)).toEqual([f.learned.id]);
    expect(q({ filter: 'proposed' }).items.map((x) => x.id)).toEqual([f.learned.id]);
    expect(q({ filter: 'stale' }).items.map((x) => x.id)).toEqual([f.old.id]);
    expect(q({ q: 'ARGO' }).items.map((x) => x.id)).toEqual([f.old.id]);
    expect(q({ q: 'replica three' }).items.map((x) => x.id)).toEqual([f.prod.id]);
    expect(q({ env: 'staging' }).items.map((x) => x.id)).toEqual([f.staging.id]);
    expect(q({ group: 'runbook' }).items.map((x) => x.id)).toEqual([f.runbook.id]);
    const p1 = q({ limit: 2 });
    expect(p1).toMatchObject({ total: 6, offset: 0, limit: 2, next: 2, all: 6 });
    const p3 = q({ limit: 2, offset: 4 });
    expect(p3.next).toBeNull();
    expect(new Set([...p1.items, ...q({ limit: 2, offset: 2 }).items, ...p3.items].map((x) => x.id)).size).toBe(6);
    // the groups count what the search kept
    expect(view.node('service', 'billing', { q: 'billing' }).groups.find((g) => g.key === 'runbook')!.count).toBe(1);
    // a learned host: "billing runs-on it" comes in; its findings and tasks come from the API
    const h = view.node('host', 'edge-1');
    expect(h.entity).toMatchObject({ id: 'host:edge-1', kind: 'host', learned: { confidence: 0.9 } });
    expect(h.related).toContainEqual(expect.objectContaining({ id: 'service:billing', rel: 'runs-on', dir: 'in' }));
    expect(h.lastLearned).not.toBeNull();
    const env = view.node('env', 'service:billing/env:prod');
    expect(env.ancestors.map((a) => a.id)).toEqual(['org:acme-co', 'org:platform', 'org:payments', 'service:billing']);
    expect(env.facts.items.map((x) => x.id)).toEqual([f.prod.id]);
    expect(env.envs).toEqual(['prod']);
    expect(() => view.node('service', 'nope')).toThrow(/no service nope/);
    expect(() => view.node('team', 'billing')).toThrow(/no team billing/);
    expect(() => view.node('planet', 'x')).toThrow(/kind is one of/);
  });

  it('groups and environments by the words of a fact', () => {
    const p = { kind: 'person' as const, by: 'x' };
    expect(groupOf({ text: 'Ask Dana, she owns it.', source: p, node: 'service:a' })).toBe('identity');
    expect(groupOf({ text: 'Never deploy on Fridays.', source: p, node: 'service:a' })).toBe('decisions');
    expect(groupOf({ text: 'It uses Postgres 16.', source: p, node: 'service:a' })).toBe('architecture');
    expect(groupOf({ text: 'Anything', source: { ...p, topic: 'howto' }, node: 'service:a' })).toBe('runbook');
    expect(groupOf({ text: 'Anything', source: { kind: 'agent', by: 'a', task: 'T-1' }, node: 'service:a' })).toBe('learned');
    expect(groupOf({ text: 'Anything', source: { kind: 'learned', by: 'a', task: 'T-1' }, node: 'service:a', status: 'proposed' })).toBe('learned');
    // confirmed by a person: grouped by what it says
    expect(groupOf({ text: 'Never deploy on Fridays.', source: { kind: 'learned', by: 'a', task: 'T-1' }, node: 'service:a', status: 'confirmed' })).toBe('decisions');
    expect(groupOf({ text: 'To restart it, run the deploy script.', source: { kind: 'agent', by: 'a', task: 'T-1' }, node: 'service:a', status: 'confirmed' })).toBe('runbook');
    expect(envsOf('prod and staging differ; dev is free', 'service:a', ['qa'])).toEqual(['prod', 'staging', 'dev']);
    expect(envsOf('the production database', 'service:a/env:eu', [])).toEqual(['eu', 'prod']);
    expect(envsOf('reproduce it', 'service:a', [])).toEqual([]);
  });

  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('GET /api/knowledge/node/<kind>/<id>: signed in, counts, include children, its open findings, bad input refused', async () => {
    const { store, cat, view } = world();
    // a finding about billing, one that names the host, a muted one, and one about nothing here
    store.upsertFinding({ workspace: 'acme', key: 'source:sec:billing-priv', kind: 'source', title: 'Privileged container in billing', figure: 50, data: { source: 'sec', subject: 'Deployment billing/api' }, proposal: 'Drop privileged.', hours: null });
    store.upsertFinding({ workspace: 'acme', key: 'source:sec:edge', kind: 'source', title: 'Kernel too old on edge-1', figure: 20, data: { source: 'sec' }, proposal: 'Upgrade.', hours: null });
    store.upsertFinding({ workspace: 'acme', key: 'source:sec:other', kind: 'source', title: 'Something on mars', figure: 20, data: { source: 'sec' }, proposal: 'x', hours: null });
    const dir = mkdtempSync(join(tmpdir(), 'dop-knode-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', ['platform-lead']);
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, knowledge: view } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const get = (path: string, auth = true) => fetch(`http://127.0.0.1:${port}${path}`, { headers: auth ? { Authorization: `Bearer ${t}` } : {} });
    expect((await get('/api/knowledge/node/service/billing', false)).status).toBe(401);
    const r = await get('/api/knowledge/node/service/billing');
    expect(r.status).toBe(200);
    const v = await r.json() as Record<string, any>;
    expect(v.entity.id).toBe('service:billing');
    expect(v.ancestors.map((a: { id: string }) => a.id)).toEqual(['org:acme-co', 'org:platform', 'org:payments']);
    expect(v.counts).toMatchObject({ facts: 6, confirmed: 5, learned: 1, findings: 1 });
    expect(v.findings.map((f: { key: string }) => f.key)).toEqual(['source:sec:billing-priv']);
    expect(v.findings[0].service).toBe('billing');
    const host = await (await get('/api/knowledge/node/host/edge-1')).json() as Record<string, any>;
    expect(host.findings.map((f: { key: string }) => f.key)).toEqual(['source:sec:edge']);
    // the team: without and with everything below; paging
    const team = await (await get('/api/knowledge/node/team/payments')).json() as Record<string, any>;
    expect(team.facts.all).toBe(1);
    expect(team.counts.findings).toBe(1);
    const all = await (await get('/api/knowledge/node/team/payments?below=1&limit=3')).json() as Record<string, any>;
    expect(all.facts).toMatchObject({ all: 8, total: 8, limit: 3, next: 3 });
    expect(all.query.below).toBe(true);
    const env = await (await get(`/api/knowledge/node/env/${encodeURIComponent('service:billing/env:prod')}`)).json() as Record<string, any>;
    expect(env.entity.id).toBe('service:billing/env:prod');
    // filters and paging are checked; unknown ones are 404
    expect((await get('/api/knowledge/node/service/billing?filter=nope')).status).toBe(400);
    expect((await get('/api/knowledge/node/service/billing?group=nope')).status).toBe(400);
    expect((await get('/api/knowledge/node/service/billing?offset=-1')).status).toBe(400);
    expect((await get('/api/knowledge/node/service/nope')).status).toBe(404);
    expect((await get('/api/knowledge/node/planet/x')).status).toBe(400);
    const st = await (await get('/api/knowledge/node/service/billing?filter=stale&q=argo')).json() as Record<string, any>;
    expect(st.facts.items.map((x: { text: string }) => x.text)).toEqual(['Billing deploys through Argo CD.']);
  });
});
