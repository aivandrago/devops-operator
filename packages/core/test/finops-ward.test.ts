import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, costsOf, infraCost, Operator, OPERATORS, readerManifest, ScriptedModel, securityOf, SourceReader, unseen, type KubeApi } from '../src/index.js';

// ------------------------------------------------------------------ sample objects, as the operators write them
export const costReport = (o: { priced?: boolean; total?: string; idle?: string; namespaces?: [string, string][]; savings?: number } = {}) => ({
  apiVersion: 'finops.hypersurgery.dev/v1alpha1', kind: 'CostReport', metadata: { name: 'monthly' },
  spec: { period: '720h' },
  status: {
    currency: 'EUR', fxRate: '0.934230', fxSource: 'ecb/2026-12-18', usageSource: 'metrics.k8s.io', lastSample: '2026-12-20T14:38:30Z', samples: 7,
    rate: { compute: o.total ?? '0.00', storage: '0.00', loadBalancer: '0.00', idle: o.idle ?? '0.00', total: o.total ?? '0.00' },
    period: { compute: '0.10', storage: '0.00', loadBalancer: '0.00', idle: '0.02', total: '0.10' },
    coverage: { nodes: 2, pricedBundled: 0, pricedPriceBook: o.priced ? 2 : 0, unpriced: o.priced ? 0 : 2 },
    namespaces: (o.namespaces ?? [['shop', '0.00'], ['web', '0.00'], ['(idle)', o.idle ?? '0.00']]).map(([name, monthly]) => ({ name, monthly, period: '0.00' })),
    groups: [{ dimension: 'team', name: 'payments', monthly: '1.00', period: '0.00' }],
    nodes: [{ name: 'node-a', provider: 'k3s', instanceType: 'k3s', lifecycle: 'on-demand', bareMetal: false, source: o.priced ? 'pricebook/rent/a' : 'unpriced', monthly: '0.00', allocatedPercent: 40 }],
    savings: Array.from({ length: o.savings ?? 0 }, (_, i) => ({ kind: 'right-size', target: `Deployment shop/api-${i}`, monthly: '12.50', risk: 'low', approver: 'team', reason: 'requests 4x usage' })),
    conditions: [{ type: 'Ready', status: 'True', reason: 'Sampled', message: 'nodes 2, pods 16' }],
  },
});
export const securityReport = (score: number, counts: Partial<Record<'critical' | 'high' | 'medium' | 'low' | 'info', number>> = {}) => ({
  apiVersion: 'ward.hypersurgery.dev/v1alpha1', kind: 'SecurityReport', metadata: { name: 'cluster' },
  report: { generatedAt: '2026-12-20T14:40:32Z', scanDuration: '2ms', checks: 23, score, counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0, suppressed: 0, total: 0, ...counts }, byCategory: { rbac: 2, workload: 3 } },
});
export const securityFinding = (name: string, severity: string, rank: number, o: { message?: string; exposure?: string; suppressed?: boolean; check?: string } = {}) => ({
  apiVersion: 'ward.hypersurgery.dev/v1alpha1', kind: 'SecurityFinding', metadata: { name },
  report: {
    checkID: o.check ?? 'WL-001', title: 'Privileged container', category: 'workload', severity, rank, priority: 100 - rank,
    subject: { apiVersion: 'apps/v1', kind: 'DaemonSet', namespace: 'tuning', name: 'agent' }, message: o.message ?? 'container agent runs privileged',
    evidence: [{ path: 'spec.template.spec.containers[0].securityContext.privileged', value: 'true' }],
    reachability: { exposure: { level: o.exposure ?? 'node', value: '0.60' }, privilege: { level: 'node', value: '1.00' }, access: { level: 'some', value: '0.35' }, score: '0.210' },
    remediation: 'Drop privileged; grant only the capabilities it needs.', controls: ['CIS-5.2.2'], suppressed: o.suppressed ?? false,
    firstSeen: '2026-12-20T14:03:19Z', lastSeen: '2026-12-20T14:33:29Z',
  },
});

const src = (name: string, type: string, more: string) => `---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: ${name}, workspace: acme }\nspec: { type: ${type}${more} }\n`;
function cat(...docs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fw-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'sources.yaml'), docs.join(''));
  const c = loadCatalogue(dir);
  expect(c.invalid.filter((e) => e.kind === 'Source')).toEqual([]);
  return c;
}
/** A cluster with these objects by plural (404 for the rest); `paths` records every GET. */
function cluster(o: Record<string, object[] | number>) {
  const paths: string[] = [];
  const kube: KubeApi = {
    get: async (p) => {
      paths.push(p);
      const plural = p.split('?')[0]!.split('/').pop()!;
      const v = o[plural];
      if (v === undefined) return { status: 404, body: {} };
      if (typeof v === 'number') return { status: v, body: {} };
      return { status: 200, body: { items: v } };
    },
    mergePatch: async () => { throw new Error('reading never writes'); },
  };
  return { kube, paths };
}
/** Clusters joined through the DOP Cluster Agent: by name, each a fake cluster. */
function agents(map: Record<string, ReturnType<typeof cluster> | 'silent'>) {
  const asked: { name: string; quiet?: boolean }[] = [];
  return {
    asked,
    hub: {
      has: (n: string) => n in map,
      kube: (n: string, _who?: { by: string }, quiet?: boolean): KubeApi => {
        asked.push({ name: n, ...(quiet ? { quiet } : {}) });
        const c = map[n]!;
        if (c === 'silent') return { get: async () => { throw new Error(`the agent of cluster ${n} is silent (last call 9 min ago)`); }, mergePatch: async () => { throw new Error('read-only'); } };
        return c.kube;
      },
    },
  };
}

function reader(c: ReturnType<typeof cat>, o: { kube?: KubeApi; clusters?: ReturnType<typeof agents>['hub']; own?: string } = {}) {
  const store = new SqliteStateStore(':memory:');
  let now = Date.parse('2026-12-20T15:00:00Z');
  const know = store.knowledge('acme');
  const r = new SourceReader({ store, catalogue: () => c, workspace: 'acme', now: () => now, know: () => know, ...(o.kube ? { kube: o.kube } : {}), ...(o.clusters ? { clusters: o.clusters } : {}), ...(o.own ? { ownCluster: o.own } : {}) });
  return { r, store, know, open: () => store.listFindings({ workspace: 'acme', status: 'open' }), later: (ms = 6 * 60_000) => { now += ms; }, now: () => now };
}

describe('FinOps Operator as a source', () => {
  it('reads the figures as they are: currency, rate, idle, coverage; nothing converted', () => {
    const [c] = costsOf({ costreports: [costReport({ priced: true, total: '412.30', idle: '120.00', savings: 2 })] });
    expect(c).toMatchObject({ report: 'monthly', currency: 'EUR', fxSource: 'ecb/2026-12-18', priced: true, monthly: { total: 412.3, idle: 120 }, coverage: { nodes: 2, priced: 2, unpriced: 0 } });
    expect(c!.namespaces.map((n) => [n.name, n.monthly])).toEqual([['shop', 0], ['web', 0], ['(idle)', 120]]);
    expect(c!.savings).toHaveLength(2);
    // a report the controller has not sampled yet says nothing
    expect(costsOf({ costreports: [{ metadata: { name: 'new' }, spec: {} }] })).toEqual([]);
  });

  it('workloads with their requests and usage when the report lists them; none (v0.1) is an empty list; long lists are capped', () => {
    const r = costReport({ priced: true, total: '412.30' });
    expect(costsOf({ costreports: [r] })[0]!.workloads).toEqual([]);
    const withW = { ...r, status: { ...r.status, workloads: [
      { namespace: 'shop', kind: 'Deployment', name: 'api', node: 'node-a', pods: 3, monthly: '40.50', cpu: { request: '2.000', usage: '0.300' }, memory: { request: '4.0', usage: '1.25' } },
      { namespace: 'shop', kind: 'StatefulSet', name: 'db', monthly: 12, cpu: { request: '1' }, memory: {} },
      { namespace: 'x', kind: 'Pod' } ] } };
    const w = costsOf({ costreports: [withW] })[0]!.workloads;
    expect(w[0]).toEqual({ namespace: 'shop', kind: 'Deployment', name: 'api', node: 'node-a', pods: 3, monthly: 40.5, cpu: { request: 2, usage: 0.3 }, memory: { request: 4, usage: 1.25 } });
    expect(w[1]).toMatchObject({ name: 'db', node: '', monthly: 12, cpu: { request: 1, usage: null }, memory: { request: null, usage: null } });
    expect(w).toHaveLength(2); // a workload without a name is dropped
    const many = { ...r, status: { ...r.status, nodes: Array.from({ length: 1200 }, (_, i) => ({ name: `n${i}`, monthly: '1.00', source: 'bundled' })),
      workloads: Array.from({ length: 6000 }, (_, i) => ({ namespace: `ns${i % 40}`, kind: 'Deployment', name: `w${i}`, monthly: '1.00' })) } };
    const big = costsOf({ costreports: [many] })[0]!;
    expect([big.nodes.length, big.workloads.length]).toEqual([1000, 5000]);
  });

  it('own cluster: unpriced nodes, idle share and savings become findings; the setup note says why amounts are 0', async () => {
    const o: Record<string, object[]> = { costreports: [costReport()], pricebooks: [], nodeinventories: [] };
    const w = reader(cat(src('cost', 'finops', ', inCluster: true')), { kube: cluster(o).kube });
    expect(await w.r.tick()).toEqual([]);
    expect(w.open().map((f) => f.title)).toEqual(['2 nodes of 2 have no price: its cost is not known']);
    expect(w.open()[0]!.data).toMatchObject({ severity: 'medium', currency: 'EUR', source: 'cost' });
    expect(w.r.state('cost')!.note).toBe('no node has a price yet: every amount is 0 until a PriceBook prices them');
    o.costreports = [costReport({ priced: true, total: '400.00', idle: '240.00', savings: 3 })];
    w.later(); await w.r.tick();
    // one finding a savings candidate (each can be muted, ticketed or fixed by itself); the idle share is dop's own reading
    expect(w.open().map((f) => f.title).sort()).toEqual(['240.00 EUR of 400.00 EUR a month is idle capacity (60%)',
      'Right-size Deployment shop/api-0: 12.50 EUR a month', 'Right-size Deployment shop/api-1: 12.50 EUR a month', 'Right-size Deployment shop/api-2: 12.50 EUR a month']);
    expect(w.open().find((f) => f.key.endsWith(':idle'))!.data).toMatchObject({ severity: 'high', derived: 'dop', share: 60, topNamespace: 'shop' });
    const rs = w.open().find((f) => f.key.endsWith(':saving:right-size:Deployment shop/api-0'))!;
    expect(rs.data).toMatchObject({ by: 'finops', saving: 'right-size', target: 'Deployment shop/api-0', risk: 'low', severity: 'low' });
    expect(rs.proposal).toMatch(/usage plus 30% headroom \(requests 4x usage\)/);
    // under 10% idle is not worth a look
    o.costreports = [costReport({ priced: true, total: '400.00', idle: '20.00' })];
    w.later(); await w.r.tick();
    expect(w.open().map((f) => f.title)).toEqual([]);
    expect(w.r.state('cost')!.note).toBeUndefined();
    expect(w.r.state('cost')!.points!.map((p) => [p.name, p.cluster, p.state])).toEqual([['Cost (FinOps)', 'own', 'ok']]);
  });

  it('asks for get and list of its kinds only', () => {
    const m = readerManifest();
    expect(m).toContain('apiGroups: [finops.hypersurgery.dev], resources: [costreports, pricebooks, nodeinventories], verbs: [get, list]');
    expect(m).toContain('apiGroups: [ward.hypersurgery.dev], resources: [securityreports, securityfindings], verbs: [get, list]');
    expect(OPERATORS.filter((o) => o.agent).map((o) => o.type)).toEqual(['finops', 'ward']);
  });
});

describe('Ward Operator as a source', () => {
  it('score and counts; findings medium and up become findings with Ward\'s rank, suppressed and low ones do not', () => {
    const l = { securityreports: [securityReport(68, { critical: 1, high: 1, medium: 1, low: 2, info: 1 })],
      securityfindings: [securityFinding('wl-1', 'critical', 1), securityFinding('rb-2', 'high', 2, { check: 'RBAC-001' }), securityFinding('n-3', 'medium', 3), securityFinding('i-4', 'low', 4), securityFinding('s-5', 'high', 0, { suppressed: true })] };
    const s = securityOf(l)!;
    expect(s).toMatchObject({ score: 68, checks: 23, counts: { critical: 1, high: 1, medium: 1, low: 2 } });
    expect(s.findings.map((f) => f.name)).toEqual(['wl-1', 'rb-2', 'n-3', 'i-4', 's-5']);
    // the subject in parts too, for the grouped page (cluster → node or namespace → workload)
    expect(s.findings[0]!.where).toEqual({ kind: 'DaemonSet', namespace: 'tuning', name: 'agent' });
    expect(s.findings[0]!.subject).toBe('DaemonSet tuning/agent');
  });

  it('own and another cluster through its agent: findings per cluster, new/changed only, score history and a fact per cluster', async () => {
    const own: Record<string, object[]> = { securityreports: [securityReport(68, { critical: 1, low: 1 })], securityfindings: [securityFinding('wl-1', 'critical', 1), securityFinding('i-2', 'low', 2)] };
    const pool = cluster({ securityreports: [securityReport(86, { high: 1 })], securityfindings: [securityFinding('rb-1', 'high', 1, { check: 'RBAC-005', message: 'may create pods/exec' })] });
    const a = agents({ pool });
    const w = reader(cat(src('ward', 'ward', ', inCluster: true, clusters: [pool]')), { kube: cluster(own).kube, clusters: a.hub, own: 'dop' });
    expect(await w.r.tick()).toEqual([]);
    expect(a.asked.every((x) => x.name === 'pool' && x.quiet)).toBe(true);
    expect(pool.paths).toEqual(['/apis/ward.hypersurgery.dev/v1alpha1/securityreports?limit=500', '/apis/ward.hypersurgery.dev/v1alpha1/securityfindings?limit=500']);
    const titles = () => w.open().map((f) => f.title).sort();
    expect(titles()).toEqual(['Critical: Privileged container · DaemonSet tuning/agent', 'High: Privileged container · DaemonSet tuning/agent in cluster pool']);
    const pf = w.open().find((f) => f.data.cluster === 'pool')!;
    expect(pf.data).toMatchObject({ severity: 'high', level: 'high', rank: 1, checkID: 'RBAC-005', ward: 'rb-1', source: 'ward' });
    expect(w.open().every((f) => unseen(f))).toBe(true);
    // the map: one scope per cluster, the pool under its own name
    expect(w.r.state('ward')!.points!.map((p) => [p.cluster, p.name, p.state, p.facts[0]![1]])).toEqual([['own', 'Security (Ward)', 'symptom', '68/100'], ['pool', 'Security (Ward)', 'symptom', '86/100']]);
    // the history: one row a cluster
    const rows = () => w.store.auditOf(['source.score']).map((r) => r.data as { cluster: string; score: number });
    expect(rows().map((x) => [x.cluster, x.score])).toEqual([['dop', 68], ['pool', 86]]);
    // the knowledge: a confirmed fact on each cluster
    const facts = () => w.know.listFacts({ nodes: ['cluster:dop', 'cluster:pool'], status: ['confirmed'] }).map((f) => f.text).sort();
    expect(facts()).toEqual([
      'Security score of cluster dop is 68/100 (Ward Operator, 2026-12-20): 1 critical, 0 high, 0 medium, 1 low findings over 23 checks.',
      'Security score of cluster pool is 86/100 (Ward Operator, 2026-12-20): 0 critical, 1 high, 0 medium, 0 low findings over 23 checks.',
    ]);

    // a person marks the own one seen; the next read keeps it seen (same signature), the rank may move
    const f0 = w.open().find((f) => !f.data.cluster)!;
    w.store.upsertFinding({ ...f0, data: { ...f0.data, seenAt: w.now() } });
    own.securityfindings = [securityFinding('wl-1', 'critical', 2), securityFinding('new-1', 'high', 1, { check: 'NET-002' })];
    own.securityreports = [securityReport(60, { critical: 1, high: 1 })];
    w.later(); await w.r.tick();
    const byWard = (n: string) => w.open().find((f) => f.data.ward === n)!;
    expect(unseen(byWard('wl-1'))).toBe(false);
    expect(byWard('wl-1').data.rank).toBe(2);
    expect(unseen(byWard('new-1'))).toBe(true);
    // the message changes: it is "changed" again
    own.securityfindings = [securityFinding('wl-1', 'critical', 2, { message: 'container agent runs privileged and with hostPID' }), securityFinding('new-1', 'high', 1, { check: 'NET-002' })];
    w.later(); await w.r.tick();
    expect(unseen(byWard('wl-1'))).toBe(true);
    // the score changed: a new row and the fact replaced (the old one retired)
    expect(rows().map((x) => [x.cluster, x.score])).toEqual([['dop', 68], ['pool', 86], ['dop', 60]]);
    expect(facts()[0]).toContain('cluster dop is 60/100');
    expect(w.know.listFacts({ nodes: ['cluster:dop'], status: ['retired'] })).toHaveLength(1);
    // the pool's agent goes silent: its findings stay, its point turns grey with the reason
    const a2 = agents({ pool: 'silent' });
    const w2 = reader(cat(src('ward', 'ward', ', clusters: [pool, gone]')), { clusters: a2.hub });
    const errs = await w2.r.tick();
    expect(errs).toEqual(['ward (pool): the agent of cluster pool is silent (last call 9 min ago)', 'ward (gone): no cluster gone is joined through the DOP Cluster Agent (Settings → Infrastructure → Servers & clusters → + Add cluster)']);
    expect(w2.r.state('ward')!.points!.map((p) => [p.cluster, p.state])).toEqual([['unread:pool', 'unread'], ['unread:gone', 'unread']]);
    expect(w2.r.state('ward')!.ok).toBe(false);
  });

  it('an agent of 0.1.0 that does not know the kinds yet: the note says to update it', async () => {
    const old: KubeApi = { get: async () => { throw new Error('the cluster agent refused: securityreports (ward.hypersurgery.dev/v1alpha1) is not on the agent\'s list of readable kinds'); }, mergePatch: async () => { throw new Error(); } };
    const w = reader(cat(src('ward', 'ward', ', clusters: [pool]')), { clusters: { has: () => true, kube: () => old } });
    expect((await w.r.tick())[0]).toContain('update the DOP Cluster Agent of this cluster to 0.1.1 or later');
  });

  it('a remote-only source keeps its findings when the source is read again, and a cluster removed from it takes its findings', async () => {
    const pool = cluster({ securityreports: [securityReport(80, { high: 1 })], securityfindings: [securityFinding('rb-1', 'high', 1)] });
    let c = cat(src('ward', 'ward', ', clusters: [pool]'));
    const store = new SqliteStateStore(':memory:');
    let now = 1_000_000;
    const r = new SourceReader({ store, catalogue: () => c, workspace: 'acme', now: () => now, clusters: agents({ pool }).hub });
    await r.tick();
    expect(store.listFindings({ workspace: 'acme', status: 'open' })).toHaveLength(1);
    now += 6 * 60_000; await r.tick();
    expect(store.listFindings({ workspace: 'acme', status: 'open' })).toHaveLength(1);
    expect(r.state('ward')).toMatchObject({ ok: true, findings: 1, objects: 2 });
    c = cat(src('ward', 'ward', ', clusters: [other]'));
    await r.tick();
    expect(store.listFindings({ workspace: 'acme', status: 'open' })).toHaveLength(0);
  });
});

describe('infrastructure cost for the Spend page and the Canvas', () => {
  it('by cluster and by Service (its namespaces in its cluster), in the report currency, marked as infra', () => {
    const lists = { costreports: [costReport({ priced: true, total: '400.00', idle: '100.00', namespaces: [['shop', '200.00'], ['web', '50.50'], ['(idle)', '100.00']] })] };
    const v = infraCost([{ source: 'cost', cluster: 'dop', own: true, at: 1, lists }, { source: 'cost', cluster: 'pool', own: false, at: 1, lists: { costreports: [costReport()] } }],
      [{ name: 'shop', namespaces: ['shop', 'web'] }, { name: 'tuning', cluster: 'pool', namespaces: ['shop'] }, { name: 'docs' }], 'dop');
    expect(v).toMatchObject({ kind: 'infra', present: true, currencies: ['EUR'] });
    expect(v.clusters.map((c) => [c.cluster, c.priced, c.monthly])).toEqual([['dop', true, 400], ['pool', false, 0]]);
    expect(v.services).toEqual([{ service: 'shop', cluster: 'dop', currency: 'EUR', monthly: 250.5, namespaces: ['shop', 'web'] }, { service: 'tuning', cluster: 'pool', currency: 'EUR', monthly: 0, namespaces: ['shop'] }]);
    expect(infraCost([], [], 'dop')).toEqual({ kind: 'infra', present: false, currencies: [], clusters: [], services: [] });
  });
});

describe('the API: costs, the Inbox security section, seen and the fix task, Fleet', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  async function world() {
    const own: Record<string, object[]> = {
      securityreports: [securityReport(68, { critical: 1, medium: 1 })],
      securityfindings: [securityFinding('wl-1', 'critical', 2), securityFinding('ns-1', 'medium', 3, { check: 'WL-008' }), securityFinding('lo-1', 'low', 1)],
      costreports: [costReport({ priced: true, total: '400.00', idle: '100.00' })],
    };
    const pool = cluster({ securityreports: [securityReport(86, { high: 1 })], securityfindings: [securityFinding('rb-1', 'high', 1, { check: 'RBAC-005' })], costreports: [costReport()] });
    const c = cat(src('sec', 'ward', ', inCluster: true, clusters: [pool]'), src('cost', 'finops', ', inCluster: true, clusters: [pool]'));
    const dir = mkdtempSync(join(tmpdir(), 'dop-fw-api-'));
    let now = Date.parse('2026-12-20T15:00:00Z');
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const sources = new SourceReader({ store, catalogue: () => c, workspace: 'acme', now: () => now, kube: cluster(own).kube, clusters: agents({ pool }).hub, ownCluster: 'dop' });
    const op = new Operator({ store, catalogue: c, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', ['platform-lead']);
    api = new ApiServer({ store, operator: op, catalogue: c, workspace: 'acme', tokens, sources, now: () => now } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${t}`, 'X-DOP': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: await r.json() as any };
    };
    await sources.tick();
    return { store, sources, call, own, later: (ms = 6 * 60_000) => { now += ms; } };
  }

  it('lists page with limit and cursor (findings, tasks, the bell); without a limit the full answer as before; bad limits are refused', async () => {
    const w = await world();
    const full = (await w.call('/api/findings')).json;
    expect(full.total).toBeUndefined();
    expect(full.findings.length).toBeGreaterThanOrEqual(3);
    const p1 = (await w.call('/api/findings?limit=2')).json;
    expect(p1.findings.map((f: any) => f.id)).toEqual(full.findings.slice(0, 2).map((f: any) => f.id));
    expect([p1.total, p1.next]).toEqual([full.findings.length, '2']);
    const rest = (await w.call(`/api/findings?limit=1000&cursor=${p1.next}`)).json;
    expect(rest.findings.map((f: any) => f.id)).toEqual(full.findings.slice(2).map((f: any) => f.id));
    expect(rest.next).toBeNull();
    for (const bad of ['limit=0', 'limit=1001', 'limit=x', 'limit=5&cursor=-1']) expect((await w.call(`/api/findings?${bad}`)).status, bad).toBe(400);
    expect(Array.isArray((await w.call('/api/tasks')).json)).toBe(true);
    expect((await w.call('/api/tasks?limit=5')).json).toEqual({ tasks: [], total: 0, next: null });
    const bell = (await w.call('/api/prod?limit=1')).json;
    expect(bell.more).toEqual({ problems: expect.any(Number), muted: expect.any(Number) });
    expect(bell.problems.length).toBeLessThanOrEqual(1);
    // the servers: a page, and a search by name or alias, counted whole
    const sv = (await w.call('/api/fleet/servers')).json;
    expect(sv.total).toBeUndefined();
    if (sv.servers.length) {
      const one = (await w.call('/api/fleet/servers?limit=1')).json;
      expect([one.servers.map((x: any) => x.name), one.total, one.next]).toEqual([[sv.servers[0].name], sv.servers.length, sv.servers.length > 1 ? '1' : null]);
      const q = sv.servers[0].name.slice(0, 4).toUpperCase();
      const hit = (await w.call(`/api/fleet/servers?q=${encodeURIComponent(q)}`)).json;
      expect(hit.servers.every((x: any) => [x.name, ...x.aliases].some((n: string) => n.toLowerCase().includes(q.toLowerCase())))).toBe(true);
      expect(hit.total).toBe(hit.servers.length);
    }
    expect((await w.call('/api/fleet/servers?q=no-such-server-anywhere')).json).toMatchObject({ servers: [], total: 0, next: null });
    expect((await w.call('/api/fleet/servers?limit=0')).status).toBe(400);
  });

  it('GET /api/costs is infrastructure cost per cluster, never model spend', async () => {
    const w = await world();
    const r = await w.call('/api/costs');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ kind: 'infra', present: true, currencies: ['EUR'] });
    expect(r.json.clusters.map((x: any) => [x.cluster, x.own, x.priced, x.monthly])).toEqual([['dop', true, true, 400], ['pool', false, false, 0]]);
  });

  it('the Inbox lists new Ward findings critical first then by rank; seen hides them until they change; a task only for critical or high, once', async () => {
    const w = await world();
    let ib = (await w.call('/api/inbox')).json;
    expect(ib.security.map((x: any) => [x.level, x.rank, x.cluster, x.isNew, x.canTask])).toEqual([['critical', 2, null, true, true], ['high', 1, 'pool', true, true], ['medium', 3, null, true, false]]);
    const [crit, high, med] = ib.security;
    // a medium one opens no task
    expect((await w.call(`/api/findings/${med.id}/task`, {})).status).toBe(409);
    const t = await w.call(`/api/findings/${crit.id}/task`, {});
    expect(t.status).toBe(200);
    expect(t.json.task).toBe('SEC-1');
    const task = w.store.getTask('SEC-1')!;
    expect(task.title).toContain('Security fix: WL-001');
    expect(w.store.listTasks({ workspace: 'acme' }).length).toBe(1);
    expect((await w.call(`/api/findings/${crit.id}/task`, {})).status).toBe(409);
    expect(w.store.auditOf(['finding.task'])).toHaveLength(1);
    // the task marks it seen; "Seen" on another; then "all" for the rest of the source
    expect((await w.call(`/api/findings/${high.id}/seen`, {})).json).toEqual({ seen: 1 });
    ib = (await w.call('/api/inbox')).json;
    expect(ib.security.map((x: any) => x.id)).toEqual([med.id]);
    expect((await w.call(`/api/findings/${med.id}/seen`, { all: true })).json).toEqual({ seen: 1 });
    expect((await w.call('/api/inbox')).json.security).toEqual([]);
    // it changes: back in the Inbox as changed, not new
    w.own.securityfindings = [securityFinding('wl-1', 'critical', 2, { message: 'now with hostPID too' }), securityFinding('ns-1', 'medium', 3, { check: 'WL-008' })];
    w.later(); await w.sources.tick();
    ib = (await w.call('/api/inbox')).json;
    expect(ib.security.map((x: any) => [x.id, x.isNew, x.task])).toEqual([[crit.id, false, 'SEC-1']]);
    // a finding not of Ward is refused
    expect((await w.call('/api/findings/999999/seen', {})).status).toBe(404);
  });

  it('the ward and finops dashboards have one panel a cluster; Fleet carries the score with its trend and the cost', async () => {
    const w = await world();
    const d = (await w.call('/api/operators/sec/dashboard')).json;
    expect(d.dashboard.kind).toBe('ward');
    expect(d.dashboard.clusters.map((x: any) => [x.cluster, x.own, x.security.score, x.trend.length])).toEqual([['dop', true, 68, 1], ['pool', false, 86, 1]]);
    const f = (await w.call('/api/operators/cost/dashboard')).json;
    expect(f.dashboard.clusters.map((x: any) => [x.cluster, x.cost.priced])).toEqual([['dop', true], ['pool', false]]);
    // the cost's history (the tile's trend): one reading a cluster so far, in its currency
    expect(f.dashboard.clusters.map((x: any) => x.trend.map((p: any) => [p.monthly, p.idle, p.currency]))).toEqual([[[400, 100, 'EUR']], [[0, 0, 'EUR']]]);
    const fl = (await w.call('/api/fleet/clusters')).json.clusters;
    const own = fl.find((x: any) => x.name === 'own');
    expect(own.security).toMatchObject({ source: 'sec', score: 68 });
    expect(own.cost).toMatchObject({ source: 'cost', currency: 'EUR', priced: true, monthly: 400 });
    const pl = fl.find((x: any) => x.name === 'pool');
    expect(pl.security.score).toBe(86);
    expect(pl.cost).toMatchObject({ priced: false, unpriced: 2 });
  });
});
