import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { OPERATORS, pointsOf, readerManifest, SourceReader, type KubeApi } from '../src/index.js';

const src = (type: string, more = '') => `---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: ${type}-cluster, workspace: acme }\nspec: { type: ${type}, inCluster: true${more} }\n`;
function cat(...docs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-src-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'sources.yaml'), docs.join(''));
  const c = loadCatalogue(dir);
  expect(c.invalid.filter((e) => e.kind === 'Source')).toEqual([]);
  return c;
}
/** A cluster with these objects by plural; a plural that is missing answers 404. */
function cluster(o: Record<string, object[] | number>) {
  const paths: string[] = [];
  const kube: KubeApi = {
    get: async (p) => {
      paths.push(p);
      const plural = p.split('?')[0]!.split('/').pop()!;
      const v = o[plural];
      if (v === undefined) return { status: 404, body: {} };
      if (typeof v === 'number') return { status: v, body: {} };
      const from = Number(/continue=(\d+)/.exec(p)?.[1] ?? 0);   // two a page
      return { status: 200, body: { items: v.slice(from, from + 2), metadata: from + 2 < v.length ? { continue: String(from + 2) } : {} } };
    },
    mergePatch: async () => { throw new Error('reading never writes'); },
  };
  return { kube, paths };
}
const rule = (name: string, types: string[], activations = 0) => ({ metadata: { name, namespace: 'shop' }, status: { findings: types.map((type) => ({ type, severity: 'warning', message: '' })), quality: { activations } } });

function reader(c: ReturnType<typeof cat>, kube?: KubeApi) {
  const store = new SqliteStateStore(':memory:');
  let now = 1_000_000;
  let current = c;
  const r = new SourceReader({ store, catalogue: () => current, workspace: 'acme', now: () => now, ...(kube ? { kube } : {}) });
  return { r, store, open: () => store.listFindings({ workspace: 'acme', status: 'open' }).map((f) => f.title).sort(), later: () => { now += 6 * 60_000; }, use: (x: ReturnType<typeof cat>) => { current = x; } };
}

describe('the other operators', () => {
  it('Alert Operator: groups rules by what is wrong, reads every page, and closes what is fixed', async () => {
    const o: Record<string, object[]> = { alertscopes: [{ metadata: { name: 'main' } }], alertrules: [rule('cpu', ['Noisy', 'NoRunbook'], 40), rule('disk', ['Flapping'], 90), rule('ok', []), rule('dead', ['DeadQuery']), rule('mine', ['Unowned'])] };
    const w = reader(cat(src('alert')), cluster(o).kube);
    expect(await w.r.tick()).toEqual([]);
    expect(w.open()).toEqual(['1 alert rule may never warn anybody', '2 alert rules are noise', '2 alert rules without an owner, a runbook or a severity']);
    expect(w.store.listFindings({ workspace: 'acme' }).find((f) => f.key.endsWith(':noise'))!.data.rules).toEqual(['shop/disk: Flapping, fired 90×', 'shop/cpu: Noisy, fired 40×']);
    expect(w.r.state('alert-cluster')).toMatchObject({ ok: true, objects: 6, findings: 3 });
    o.alertrules = [rule('ok', [])];
    await w.r.tick();
    expect(w.open()).toHaveLength(3);      // not due yet
    w.later(); await w.r.tick();
    expect(w.open()).toEqual([]);
  });

  it('SKT: symptoms, an experiment that waits for a yes, and a proven win', async () => {
    const exp = (name: string, phase: string, verdict?: string) => ({ metadata: { name }, spec: { policy: 'api', parameters: [{ key: 'net.core.somaxconn', from: '128', to: '4096' }] }, status: { phase, ...(verdict ? { verdict } : {}) } });
    const w = reader(cat(src('skt')), cluster({ tuningpolicies: [{ metadata: { name: 'api' }, spec: { mode: 'observe' }, status: { nodes: 3, nodesWithoutAgent: 1, symptoms: [{ detector: 'listen-queue', nodes: 2 }] } }], tuningexperiments: [exp('a', 'AwaitingApproval'), exp('b', 'Done', 'improved'), exp('c', 'RolledBack', 'regressed'), exp('d', 'Proposed')] }).kube);
    await w.r.tick();
    expect(w.open()).toEqual(['Kernel limit "listen-queue" holds back 2 nodes of api', 'Proven better: net.core.somaxconn: 128 → 4096', 'SKT waits for your yes: a (try it on one node)']);
    expect(w.r.state('skt-cluster')!.note).toContain('1 node of 3 in api report nothing');
  });

  it('Subnet Operator: full subnets, overlaps and resources nobody owns', async () => {
    const sn = (name: string, pct: number | undefined, missingTags: string[] = []) => ({ metadata: { name }, status: { name, utilizationPercent: pct, availableIPs: 3, missingTags } });
    const w = reader(cat(src('subnet')), cluster({ networkscopes: [{ metadata: { name: 's' }, status: { unmanaged: 2 } }], networks: [{ metadata: { name: 'n' }, status: { name: 'prod', overlapsWith: ['1/eu/vpc-2'] } }], subnets: [sn('a', 97), sn('b', 80), sn('c', undefined, ['owner'])] }).kube);
    await w.r.tick();
    expect(w.open()).toEqual(['1 network shares address ranges with another one', '3 network resources nobody has taken responsibility for', 'Subnet a is 97% used']);
  });

  it('a failed look keeps the old findings and says why once; off takes them away', async () => {
    const o: Record<string, object[] | number> = { alertscopes: [], alertrules: [rule('cpu', ['Noisy'])] };
    const w = reader(cat(src('alert')), cluster(o).kube);
    await w.r.tick();
    expect(w.r.state('alert-cluster')!.note).toBe('installed, but it has no AlertScope yet');
    o.alertscopes = [{ metadata: { name: 'main' } }]; w.later(); await w.r.tick();
    expect(w.r.state('alert-cluster')!.note).toContain('the operator has not looked');
    o.alertrules = 403; w.later();
    expect((await w.r.tick())[0]).toContain('core may not read alertrules');
    w.later();
    expect(await w.r.tick()).toEqual([]);
    expect(w.open()).toHaveLength(1);
    w.use(cat(src('alert', ', enabled: false')));
    await w.r.tick();                        // a switch counts at once
    expect(w.open()).toEqual([]);
    expect(w.r.state('alert-cluster')).toBeUndefined();
  });

  it('says what is installed, and that nothing is known outside a cluster', async () => {
    const w = reader(cat(src('skt')));
    expect(await w.r.installed('skt')).toBeUndefined();
    expect((await w.r.tick())[0]).toContain('does not run in a Kubernetes cluster');
    const here = reader(cat(src('skt')), { get: async (p) => ({ status: p.includes('skt.') ? 200 : 404, body: {} }), mergePatch: async () => { throw new Error(); } });
    expect([await here.r.installed('skt'), await here.r.installed('alert')]).toEqual([true, false]);
  });

  it('asks for read rights only, and for exactly the objects it reads', () => {
    const m = readerManifest();
    expect([...m.matchAll(/verbs: \[(.*?)\]/g)].map((x) => x[1])).toEqual(OPERATORS.map(() => 'get, list'));
    for (const o of OPERATORS) expect(m).toContain(`apiGroups: [${o.group}], resources: [${o.plurals.join(', ')}]`);
  });
});

describe('the map of the Fleet', () => {
  it('nodes of the own cluster, scopes, plain machines and clusters it cannot read', async () => {
    const now = Date.parse('2026-12-17T22:00:00Z');
    const nts = (n: string, last: string, degraded = false) => ({ metadata: { name: n }, status: { kernel: '6.8.0', cni: 'flannel', agentVersion: 'v1', lastSample: last,
      conditions: [{ type: 'Applied', status: 'True', message: '1 value(s) held' }, { type: 'Degraded', status: degraded ? 'True' : 'False', message: degraded ? 'cannot write' : '' }] } });
    const p = pointsOf('skt', 'skt-cluster', { tuningpolicies: [{ metadata: { name: 'api' }, status: { symptoms: [{ detector: 'listen-queue', nodes: 1 }] } }], tuningexperiments: [],
      nodetuningstates: [nts('a', '2026-12-17T21:59:00Z'), nts('b', '2026-12-17T21:00:00Z'), nts('c', '2026-12-17T21:59:30Z', true)] }, now);
    expect(p.map((x) => [x.name, x.kind, x.state, x.cluster])).toEqual([['a', 'node', 'ok', 'own'], ['b', 'node', 'silent', 'own'], ['c', 'node', 'error', 'own']]);
    expect(Object.fromEntries(p[0]!.facts)).toMatchObject({ Kernel: '6.8.0', Held: '1 value(s) held', 'Pool symptoms': 'listen-queue' });
    const a = pointsOf('alert', 'alerts', { alertscopes: [{ metadata: { name: 'main' }, status: { findingsTotal: 4, rules: { total: 4, loaded: 4 }, conditions: [{ type: 'Ready', status: 'True', message: '4 rules' }] } }], alertrules: [] }, now);
    expect(a).toMatchObject([{ name: 'main', kind: 'scope', operator: 'alert', state: 'symptom' }]);
  });

  it('a cluster without node states is still read, and named clusters show grey', async () => {
    const w = reader(cat(src('skt', ', clusters: [eks-staging]')), cluster({ tuningpolicies: [], tuningexperiments: [] }).kube);
    await w.r.tick();
    const pts = w.r.state('skt-cluster')!.points!;
    expect(pts.map((x) => [x.name, x.state])).toEqual([['eks-staging', 'unread']]);
    expect(pts[0]!.facts[0]![1]).toContain('does not read other clusters yet');
  });
});
