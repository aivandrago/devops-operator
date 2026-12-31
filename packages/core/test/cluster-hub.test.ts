import { createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { KnowledgeStore, type RecordStateStore } from '@devops-operator/state';
import { memConfig, memState, stateIn } from '../../state/test/stores.js';
import { AGENT_RESOURCES, ApiServer, ApiTokens, CLUSTER_PICTURE_MS, CLUSTER_REFUSED, ClusterHub, Operator, type ClusterError, type ClusterStore, ScriptedModel, Settings, agentRules, checkAgentPath, clusterCanonical, kubeTools, type Script } from '../src/index.js';
import { readTools } from '../src/read-tools.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** A fake DOP Cluster Agent: the identity seed from the manifest, a session key of its own, signed calls. */
class FakeAgent {
  cluster: string;
  identity: KeyObject;
  session?: KeyObject;
  constructor(manifest: string) {
    const secret = docs(manifest).find((d) => d.kind === 'Secret') as { stringData: { cluster: string; identity: string; url: string } };
    this.cluster = secret.stringData.cluster;
    this.identity = seedKey(secret.stringData.identity);
  }
  headers(call: string, body: string, key: 'identity' | 'session', at = Date.now(), nonce = randomBytes(16).toString('base64url')) {
    const k = key === 'identity' ? this.identity : this.session!;
    return { 'x-dca-cluster': this.cluster, 'x-dca-key': key, 'x-dca-time': String(at), 'x-dca-nonce': nonce, 'x-dca-sig': sign(null, clusterCanonical('POST', call, String(at), nonce, body), k).toString('base64url') };
  }
  newSession(): string {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.session = privateKey;
    return (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('base64url');
  }
}
const seedKey = (seed: string) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'base64url')]), format: 'der', type: 'pkcs8' });
const docs = (m: string) => m.split(/^---$/m).map((x) => x.replace(/^#.*$/gm, '').trim()).filter(Boolean).map((x) => JSON.parse(x) as { kind: string; [k: string]: any });

const inventory = { at: 1, hash: 'h1', kubernetes: 'v1.31.0', nodes: [{ name: 'node-1', ready: true, cpu: '4', memory: '8Gi', kubelet: 'v1.31.0' }, { name: 'node-2', ready: false, cpu: '4', memory: '8Gi', kubelet: 'v1.31.0' }],
  namespaces: ['default', 'kube-system', 'shop'], workloads: [{ kind: 'Deployment', namespace: 'shop', name: 'web', ready: 2, desired: 2, images: ['web:1'], app: 'web' }, { kind: 'Deployment', namespace: 'kube-system', name: 'coredns', ready: 1, desired: 1, images: ['coredns'] }],
  services: [{ namespace: 'shop', name: 'web', type: 'ClusterIP', ports: ['80/TCP'] }], ingresses: [{ namespace: 'shop', name: 'web', hosts: ['shop.example.com'] }], pods: { shop: 2, 'kube-system': 1 },
  notReady: [{ namespace: 'shop', name: 'worker-1', phase: 'Pending', reason: 'ImagePullBackOff', restarts: 0 }] };

type Audit = { actor: string; kind: string; data: Record<string, unknown> };
/** The store as the hub sees it, the audit rows of its writes also in `audit` (in order with the others). */
function recorded(store: ClusterStore, audit: Audit[]): ClusterStore {
  return {
    listClusters: (w) => store.listClusters(w),
    putCluster: (w, c, a) => { store.putCluster(w, c, a); if (a) audit.push(a as Audit); },
    getClusterPicture: (w, n) => store.getClusterPicture(w, n),
    putClusterPicture: (w, n, p) => store.putClusterPicture(w, n, p),
    importClusters: (w, c, p, a) => { const r = store.importClusters(w, c, p, a); if (r === 'imported') audit.push(a as Audit); return r; },
  };
}
function hub(o: { now?: () => number; know?: KnowledgeStore; store?: RecordStateStore; dir?: string } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'dop-clusters-'));
  const audit: Audit[] = [];
  const store = o.store ?? memState(o.now ? { now: o.now } : {});
  const h = new ClusterHub({ store: recorded(store, audit), path: join(dir, 'clusters.json'), workspace: 'acme', audit: (actor, kind, data) => { audit.push({ actor, kind, data }); store.audit({ actor, kind, data }); }, image: 'registry.example/dop-cluster-agent@sha256:abc', ...(o.know ? { know: () => o.know } : {}), ...(o.now ? { now: o.now } : {}) });
  return { h, audit, dir, store };
}

/** add → install → hello: a connected agent. */
function joined(h: ClusterHub, name = 'prod', ns: string[] = []) {
  const { code } = h.add(name, 'anna', ns);
  const manifest = h.install(code, '198.51.100.7', 'https://dop.example.com/w/acme');
  const a = new FakeAgent(manifest);
  const body = JSON.stringify({ agent: '0.1.0', kubernetes: 'v1.31.0', namespaces: ns, sessionKey: a.newSession(), platform: 'linux/amd64' });
  const c = h.verify('hello', a.headers('hello', body, 'identity'), Buffer.from(body));
  h.hello(c, JSON.parse(body));
  return { a, manifest, code };
}

describe('DOP Cluster Agent: dop side', () => {
  it('the same canonical text as the agent (Go TestCanonicalVector)', () => {
    expect(clusterCanonical('POST', 'poll', '1766221200000', 'bm9uY2U', '{}').toString()).toBe('dca1\nPOST\npoll\n1766221200000\nbm9uY2U\n44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  });

  it('a code works once and makes a manifest with no write verb, no Secret read, and an identity only the agent has', () => {
    const { h, audit, dir, store } = hub();
    const { code } = h.add('prod', 'anna');
    expect(code).toMatch(/^DCA-[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    const m = h.install(code.toLowerCase(), 'x', 'https://dop.example.com/w/acme');
    expect(() => h.install(code, 'x', 'https://dop.example.com/w/acme')).toThrow('unknown or was used already');
    const d = docs(m);
    expect(d.map((x) => x.kind)).toEqual(['Namespace', 'ServiceAccount', 'ClusterRole', 'ClusterRoleBinding', 'NetworkPolicy', 'Secret', 'Deployment']);
    // nothing connects to the agent: a NetworkPolicy with no ingress rule (SPEC §5.22.7)
    expect(d.find((x) => x.kind === 'NetworkPolicy')!.spec).toEqual({ podSelector: {}, policyTypes: ['Ingress'] });
    const roles = d.filter((x) => x.kind === 'ClusterRole' || x.kind === 'Role');
    for (const r of roles) for (const rule of r.rules as { resources: string[]; verbs: string[]; apiGroups: string[] }[]) {
      for (const v of rule.verbs) expect(['get', 'list', 'watch']).toContain(v);
      for (const res of rule.resources) { expect(res).not.toMatch(/secret|\*|exec|attach|portforward|proxy|token|serviceaccount/); if (res.includes('/')) expect(res).toBe('pods/log'); }
      expect(rule.apiGroups).not.toContain('*');
    }
    const dep = d.find((x) => x.kind === 'Deployment')!;
    const ctr = dep.spec.template.spec.containers[0];
    expect(ctr.image).toBe('registry.example/dop-cluster-agent@sha256:abc');
    expect(ctr.resources).toEqual({ requests: { cpu: '20m', memory: '64Mi' }, limits: { cpu: '200m', memory: '256Mi' } });
    expect(ctr.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
    // only the public half is kept, in the store (no file beside the profile)
    const seed = (d.find((x) => x.kind === 'Secret') as any).stringData.identity as string;
    const kept = JSON.stringify(store.profile.rows.t('clusters').all());
    expect(kept).toContain('"prod"');
    expect(kept).not.toContain(seed);
    expect(kept).not.toContain(code);
    expect(existsSync(join(dir, 'clusters.json'))).toBe(false);
    expect(audit.map((x) => x.kind)).toEqual(['cluster.code', 'cluster.installed', 'cluster.refused']);
  });

  it('the allow-list is the agent\'s own, kind for kind (internal/agent/allow.go), FinOps and Ward reports included', () => {
    const go = readFileSync(join(import.meta.dirname, '../../../cluster-agent/internal/agent/allow.go'), 'utf8');
    const block = /var Resources = \[\]Resource\{([\s\S]*?)\n\}/.exec(go)![1]!;
    const goList = [...block.matchAll(/\{"([^"]*)", "([^"]*)", "([^"]*)", (true|false)\}/g)].map((m) => `${m[1]}/${m[2]}/${m[3]}/${m[4]}`);
    expect(goList).toEqual(AGENT_RESOURCES.map((r) => `${r.group}/${r.version}/${r.plural}/${r.namespaced}`));
    for (const p of ['/apis/finops.hypersurgery.dev/v1alpha1/costreports?limit=500', '/apis/ward.hypersurgery.dev/v1alpha1/securityfindings', '/apis/ward.hypersurgery.dev/v1alpha1/securityreports/cluster']) expect(checkAgentPath(p, ['shop']).ok).toBe(true);
    expect(checkAgentPath('/apis/ward.hypersurgery.dev/v1alpha1/securityfindings?watch=true').ok).toBe(false);
    expect(checkAgentPath('/apis/finops.hypersurgery.dev/v1alpha1/namespaces/a/costreports').ok).toBe(false);
  });

  it('scoped to namespaces: a Role in each, the ClusterRole only for cluster-wide kinds', () => {
    const r = agentRules(true);
    expect(r.cluster.flatMap((x) => x.resources).sort()).toEqual(['namespaces', 'nodes', 'nodes', 'persistentvolumes', 'costreports', 'pricebooks', 'nodeinventories', 'securityreports', 'securityfindings'].sort());
    expect(r.cluster.find((x) => x.apiGroups[0] === 'ward.hypersurgery.dev')).toEqual({ apiGroups: ['ward.hypersurgery.dev'], resources: ['securityreports', 'securityfindings'], verbs: ['get', 'list', 'watch'] });
    expect(r.namespaced.flatMap((x) => x.resources)).toContain('pods/log');
    const { h } = hub();
    const { code } = h.add('shop', 'anna', ['shop', 'web']);
    const d = docs(h.install(code, 'x', 'https://d.example/w/acme'));
    expect(d.filter((x) => x.kind === 'Role').map((x) => x.metadata.namespace)).toEqual(['shop', 'web']);
    expect(d.find((x) => x.kind === 'Deployment')!.spec.template.spec.containers[0].env).toEqual([{ name: 'DCA_NAMESPACES', value: 'shop,web' }]);
  });

  it('signed calls only: wrong key, old time, a nonce twice are refused; removed is 410', () => {
    const { h } = hub();
    const { a } = joined(h);
    const body = '{}';
    const ok = a.headers('poll', body, 'session');
    expect(h.verify('poll', ok, Buffer.from(body)).name).toBe('prod');
    expect(() => h.verify('poll', ok, Buffer.from(body))).toThrow('nonce was used already');
    expect(() => h.verify('poll', a.headers('poll', body, 'session', Date.now() - 10 * 60_000), Buffer.from(body))).toThrow('5 minutes off');
    expect(() => h.verify('poll', a.headers('poll', body, 'identity'), Buffer.from(body))).toThrow('session key');
    expect(() => h.verify('poll', a.headers('poll', body, 'session'), Buffer.from('{"x":1}'))).toThrow('does not verify');
    const other = new FakeAgent(h.install(h.add('other', 'anna').code, 'x', 'u'));
    other.newSession();
    expect(() => h.verify('hello', { ...other.headers('hello', body, 'identity'), 'x-dca-cluster': a.cluster }, Buffer.from(body))).toThrow('does not verify');
    h.remove('prod', 'anna');
    try { h.verify('poll', a.headers('poll', body, 'session'), Buffer.from(body)); expect.unreachable(); } catch (e) { expect((e as { status: number }).status).toBe(410); }
  });

  it('a refused identity is 403 refused (the agent ends); a clock off, a nonce twice or a bad session signature stay 401 (it retries)', () => {
    const { h } = hub();
    const { a } = joined(h);
    const body = '{}';
    const status = (f: () => unknown) => { try { f(); return undefined; } catch (e) { const x = e as ClusterError; return `${x.status}${x.code ? ` ${x.code}` : ''}`; } };
    expect(status(() => h.verify('hello', { ...a.headers('hello', body, 'identity'), 'x-dca-cluster': 'c_ffffffffffffffff' }, Buffer.from(body)))).toBe('403 refused');
    expect(status(() => h.verify('poll', { ...a.headers('poll', body, 'session'), 'x-dca-cluster': 'c_ffffffffffffffff' }, Buffer.from(body)))).toBe('403 refused');
    const other = new FakeAgent(h.install(h.add('other', 'anna').code, 'x', 'u'));
    other.newSession();
    expect(status(() => h.verify('hello', { ...other.headers('hello', body, 'identity'), 'x-dca-cluster': a.cluster }, Buffer.from(body)))).toBe('403 refused');
    expect(status(() => h.verify('hello', a.headers('hello', body, 'identity', Date.now() - 10 * 60_000), Buffer.from(body)))).toBe('401');
    const once = a.headers('poll', body, 'session');
    h.verify('poll', once, Buffer.from(body));
    expect(status(() => h.verify('poll', once, Buffer.from(body)))).toBe('401');
    expect(status(() => h.verify('poll', a.headers('poll', body, 'session'), Buffer.from('{"x":1}')))).toBe('401');
    expect(CLUSTER_REFUSED).toBe('refused');
  });

  it('a query goes to the agent at its poll, comes back with the report, and is audited; refused paths never leave core', async () => {
    const { h, audit } = hub();
    const { a } = joined(h, 'prod');
    const c = h.verify('poll', a.headers('poll', '{}', 'session'), Buffer.from('{}'));
    const q = h.query('prod', '/api/v1/namespaces/shop/pods/web-1/log?tailLines=5', { by: 'agent', task: 'T-1' });
    const w = await h.poll(c, undefined, 1000);
    expect(w.queries).toEqual([{ id: expect.stringMatching(/^c_[0-9a-f]{16}:/), path: '/api/v1/namespaces/shop/pods/web-1/log?tailLines=5' }]);
    h.report(c, { results: [{ id: w.queries[0]!.id, answer: { status: 200, type: 'text/plain', body: 'line 1\npassword=hunter2hunter2\n' }, ms: 3 }] });
    const r = await q;
    expect(r.status).toBe(200);
    expect(String(r.body)).toContain('line 1');
    expect(String(r.body)).not.toContain('hunter2');
    expect(audit.filter((x) => x.kind === 'cluster.query').at(-1)).toMatchObject({ actor: 'agent', data: { cluster: 'prod', verb: 'logs', resource: 'pods', namespace: 'shop', task: 'T-1', status: 200 } });
    for (const p of ['/api/v1/secrets', '/api/v1/namespaces/a/secrets/x', '/api/v1/namespaces/a/pods/b/exec', '/api/v1/pods?watch=true', '/apis/rbac.authorization.k8s.io/v1/roles']) {
      await expect(h.query('prod', p, { by: 'agent' })).rejects.toThrow('may not read this');
    }
    expect(audit.filter((x) => x.kind === 'cluster.refused' && x.data.by === 'core')).toHaveLength(5);
    // the agent's own refusal is passed on and audited
    const q2 = h.query('prod', '/api/v1/pods', { by: 'agent' });
    const w2 = await h.poll(c, undefined, 1000);
    h.report(c, { results: [{ id: w2.queries[0]!.id, refused: 'refused: this agent reads only the namespaces shop: name one', ms: 0 }] });
    await expect(q2).rejects.toThrow('the cluster agent refused');
    expect(audit.at(-1)).toMatchObject({ kind: 'cluster.refused', data: { by: 'agent' } });
  });

  it('a cluster that is waiting or silent answers no query; an answer for another cluster is dropped', async () => {
    let now = Date.now();
    const { h } = hub({ now: () => now });
    h.add('later', 'anna');
    await expect(h.query('later', '/api/v1/nodes')).rejects.toThrow('has not connected yet');
    joined(h, 'prod');
    now += 4 * 60_000;
    await expect(h.query('prod', '/api/v1/nodes')).rejects.toThrow('is silent');
    expect(checkAgentPath('/api/v1/namespaces/shop/pods', ['shop'])).toMatchObject({ ok: true, verb: 'list' });
    expect(checkAgentPath('/api/v1/pods', ['shop'])).toMatchObject({ ok: false });
  });

  it('the inventory makes the Fleet cluster and feeds the knowledge graph: nodes accepted, workloads to review', () => {
    const store = memState();
    const know = store.knowledge('acme');
    const { h } = hub({ know });
    const { a } = joined(h, 'prod');
    const c = h.verify('report', a.headers('report', '{}', 'session'), Buffer.from('{}'));
    h.report(c, { inventory, events: [{ uid: 'e1', at: new Date().toISOString(), type: 'Warning', reason: 'BackOff', kind: 'Pod', namespace: 'shop', name: 'worker-1', message: 'Back-off pulling image token=abcdefghijkl' }] });
    const [f] = h.fleet();
    expect(f).toMatchObject({ name: 'prod', read: true, state: 'fault', why: 'a node is not ready' });
    expect(f!.nodes.map((n) => [n.name, n.state])).toEqual([['node-1', 'ok'], ['node-2', 'error']]);
    expect(f!.agent.warnings[0]!.message).not.toContain('abcdefghijkl');
    expect(f!.agent.counts).toMatchObject({ nodes: 2, ready: 1, workloads: 2, notReady: 1, warnings: 1 });
    const learned = know.listLearned();
    const by = (n: string) => learned.find((x) => x.node === n && x.kind === 'node');
    expect(by('cluster:prod')).toMatchObject({ status: 'accepted' });
    expect(by('host:node-1')).toMatchObject({ status: 'accepted' });
    expect(by('service:web')).toMatchObject({ status: 'review' });
    expect(by('service:coredns')).toBeUndefined();
    expect(learned.find((x) => x.kind === 'edge' && x.rel === 'part-of' && x.node === 'host:node-2')).toMatchObject({ target: 'cluster:prod', status: 'accepted' });
    expect(learned.find((x) => x.kind === 'edge' && x.rel === 'runs-on')).toMatchObject({ node: 'service:web', target: 'cluster:prod', status: 'review' });
    // the same picture again adds nothing
    const n = know.listLearned().length;
    h.report(c, { inventory });
    expect(know.listLearned().length).toBe(n);
  });

  it('the read tools reach another cluster through it, with a cluster argument when an agent has two', async () => {
    const { h } = hub();
    const { a } = joined(h, 'prod');
    const c = h.verify('poll', a.headers('poll', '{}', 'session'), Buffer.from('{}'));
    const servers = { own: { type: 'kubernetes' as const, tools: [{ name: 'get', tier: 'R' as const }] }, prod: { type: 'kubernetes' as const, cluster: 'prod', tools: [{ name: 'get', tier: 'R' as const }] } };
    const own = { get: async () => ({ status: 200, body: { items: [{ metadata: { name: 'own-node' } }] } }), mergePatch: async () => ({ status: 500, body: null }) };
    const tools = readTools({ model: 'x', tools: [{ server: 'own' }, { server: 'prod' }] } as never, servers as never, { kube: own, clusters: h }, (s) => s, { by: 'agent', task: 'T-2' });
    const list = tools.find((t) => t.name === 'k8s_list')!;
    expect(list.schema.required).toContain('cluster');
    expect(tools.map((t) => t.name)).toEqual(['k8s_list', 'k8s_get', 'k8s_describe', 'k8s_logs', 'k8s_events']);
    expect((await list.run({ kind: 'node', cluster: 'own' })).text).toContain('own-node');
    const pending = list.run({ kind: 'node', cluster: 'prod' });
    const w = await h.poll(c, undefined, 1000);
    expect(w.queries[0]!.path).toBe('/api/v1/nodes?limit=500');
    h.report(c, { results: [{ id: w.queries[0]!.id, answer: { status: 200, type: 'application/json', body: JSON.stringify({ items: [{ metadata: { name: 'far-node' } }] }) } }] });
    expect((await pending).text).toContain('far-node');
    expect((await list.run({ kind: 'node', cluster: 'nope' })).isError).toBe(true);
    // one server, no argument
    const one = kubeTools({ server: 'prod', kube: h.kube('prod'), redact: (s) => s, remote: true });
    expect(one.find((t) => t.name === 'k8s_get')!.schema.required).toEqual(['kind', 'name']);
  });
});

// ---------------------------------------------------------------- over HTTP
const script: Script = {};
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('DOP Cluster Agent: the API', () => {
  it('a person makes the code; the install URL answers the manifest once; hello, poll, report and Fleet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-clapi-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    const store = memState();
    const config = memConfig();
    let op: Operator | undefined;
    const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c),
      operator: { resumeSource: (n, by) => op!.resumeSource(n, by), waitingOnSources: () => op!.waitingOnSources() } });
    op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel(script), workspace: 'acme', owner: 'test' });
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const token = tokens.add('anna', ['platform-lead']);
    const clusters = new ClusterHub({ store, path: join(dir, 'clusters.json'), workspace: 'acme', audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
    api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens, clusters, pollMs: 20 });
    const { port } = await api.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const add = await fetch(`${base}/api/clusters`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'prod' }) });
    expect(add.status).toBe(200);
    const made = await add.json() as { code: string; command: string };
    expect(made.command).toBe(`kubectl apply -f http://127.0.0.1:${port}/w/acme/api/cluster-agent/v1/install/${made.code}`);
    expect((await fetch(`${base}/api/clusters`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"x"}' })).status).toBe(401);
    const inst = await fetch(made.command.split(' ').pop()!);
    expect(inst.status).toBe(200);
    expect(inst.headers.get('content-type')).toContain('yaml');
    const manifest = await inst.text();
    expect((await fetch(made.command.split(' ').pop()!)).status).toBe(410);
    const a = new FakeAgent(manifest);
    const call = (c: string, body: string, key: 'identity' | 'session') => fetch(`${base}/w/acme/api/cluster-agent/v1/${c}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...a.headers(c, body, key) }, body });
    const hb = JSON.stringify({ agent: '0.1.0', sessionKey: a.newSession(), namespaces: [] });
    const hello = await call('hello', hb, 'identity');
    expect(hello.status).toBe(200);
    expect(await hello.json()).toMatchObject({ name: 'prod', inventorySec: 60 });
    expect((await call('report', JSON.stringify({ inventory }), 'session')).status).toBe(200);
    const fl = await (await fetch(`${base}/api/fleet/clusters`, { headers: { Authorization: `Bearer ${token}` } })).json() as { clusters: { name: string; agent?: { state: string } }[] };
    expect(fl.clusters.find((x) => x.name === 'prod')!.agent!.state).toBe('connected');
    expect((await call('poll', '{}', 'identity')).status).toBe(401);
    // the agent's own words: 403 with code refused for an id this dop does not know (the agent ends on it)
    const unknown = await fetch(`${base}/w/acme/api/cluster-agent/v1/hello`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...a.headers('hello', hb, 'identity'), 'x-dca-cluster': 'c_ffffffffffffffff' }, body: hb });
    expect(unknown.status).toBe(403);
    expect(await unknown.json()).toMatchObject({ code: 'refused', error: expect.stringContaining('unknown cluster') });
    const del = await fetch(`${base}/api/clusters/prod`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    expect(del.status).toBe(200);
    expect((await call('poll', '{}', 'session')).status).toBe(410);
    expect(store.auditRows(0, 100).map((r) => r.kind).filter((k) => k.startsWith('cluster.'))).toEqual(expect.arrayContaining(['cluster.code', 'cluster.installed', 'cluster.connected', 'cluster.key', 'cluster.removed']));
  });
});

describe('DOP Cluster Agent: an agent URL of its own', () => {
  it('a cluster with no way out gets the tunnel address; plain HTTP only to private addresses', () => {
    const { h } = hub();
    expect(() => h.add('iso', 'anna', [], 'http://203.0.113.5:8770')).toThrow('private address');
    expect(() => h.add('iso', 'anna', [], 'ftp://x')).toThrow('url:');
    const { code } = h.add('iso', 'anna', [], 'http://10.200.0.2:8770/w/acme/');
    const d = docs(h.install(code, 'x', 'https://dop.example.com/w/acme'));
    expect((d.find((x) => x.kind === 'Secret') as any).stringData.url).toBe('http://10.200.0.2:8770/w/acme');
    expect(d.find((x) => x.kind === 'Deployment')!.spec.template.spec.containers[0].env).toContainEqual({ name: 'DCA_ALLOW_HTTP', value: '1' });
    const two = docs(h.install(h.add('pub', 'anna').code, 'x', 'https://dop.example.com/w/acme'));
    expect((two.find((x) => x.kind === 'Secret') as any).stringData.url).toBe('https://dop.example.com/w/acme');
    expect(JSON.stringify(two)).not.toContain('DCA_ALLOW_HTTP');
  });
});

describe('DOP Cluster Agent: the clusters in the store (schema 29)', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'dop-clstore-'));
  const kinds = (s: RecordStateStore) => s.auditRows(1, 1000).map((r) => r.kind).filter((k) => k.startsWith('cluster.'));
  /** The files a build before this one left beside the profile: clusters.json and clusters/<name>.json, from a joined hub. */
  function oldFiles(dir: string): { a: FakeAgent; record: Record<string, unknown> } {
    const { h, store } = hub();
    const { a } = joined(h, 'prod', ['shop']);
    h.add('later', 'anna');
    const records = store.listClusters('acme').map((r) => JSON.parse(r.record) as Record<string, unknown>);
    writeFileSync(join(dir, 'clusters.json'), JSON.stringify(records, null, 1), { mode: 0o600 });
    mkdirSync(join(dir, 'clusters'));
    writeFileSync(join(dir, 'clusters', 'prod.json'), JSON.stringify({ inventory, events: [] }), { mode: 0o600 });
    writeFileSync(join(dir, 'clusters', 'broken.json'), '{', { mode: 0o600 });
    return { a, record: records.find((r) => r.name === 'prod')! };
  }
  const hello = (h: ClusterHub, a: FakeAgent) => {
    const body = JSON.stringify({ agent: '0.1.1', namespaces: ['shop'], sessionKey: a.newSession() });
    return h.hello(h.verify('hello', a.headers('hello', body, 'identity'), Buffer.from(body)), JSON.parse(body));
  };

  it('register, install, hello, rotate and revoke are store writes with their audit rows; a restart reads them back', () => {
    const root = tmp();
    const s = stateIn(root);
    const { h, dir } = hub({ store: s });
    const { a } = joined(h, 'prod');
    const row = () => s.listClusters('acme').find((r) => r.name === 'prod')!;
    expect(JSON.parse(row().record)).toMatchObject({ name: 'prod', identity: expect.any(String), session: { key: expect.any(String) }, firstHello: expect.any(Number) });
    expect(kinds(s)).toEqual(['cluster.code', 'cluster.installed', 'cluster.key', 'cluster.connected']);
    h.rotateSession('prod', 'anna');
    hello(h, a);
    expect(kinds(s).slice(-2)).toEqual(['cluster.key', 'cluster.key']);
    // a new code for the cluster (a new identity): the record and its audit row in one write
    h.add('prod', 'anna', ['shop']);
    expect(JSON.parse(row().record)).toMatchObject({ namespaces: ['shop'], code: { hash: expect.any(String) } });
    h.remove('prod', 'anna');
    expect(JSON.parse(row().record)).toMatchObject({ removed: expect.any(Number), removedBy: 'anna' });
    expect(kinds(s).slice(-2)).toEqual(['cluster.code', 'cluster.removed']);
    expect(readdirSync(dir)).toEqual([]);
    s.close();
    // the next start: the same clusters, from the store
    const s2 = stateIn(root);
    const { h: h2 } = hub({ store: s2, dir });
    expect(h2.names()).toEqual([]);
    expect(() => h2.verify('poll', a.headers('poll', '{}', 'session'), Buffer.from('{}'))).toThrow('removed in dop');
    s2.close();
  });

  it('a write the store refuses (a lost lease) is not kept in memory either', () => {
    const { h, store } = hub();
    h.add('prod', 'anna');
    const kv = store.profile.kv as { txn: (...a: unknown[]) => unknown };
    const txn = kv.txn;
    kv.txn = () => { throw Object.assign(new Error('KURWA_NOT_WRITER: another process holds the writer lease of this namespace'), { code: 'KURWA_NOT_WRITER' }); };
    expect(() => h.add('second', 'anna')).toThrow();
    expect(() => h.remove('prod', 'anna')).toThrow();
    kv.txn = txn;
    expect(h.names()).toEqual(['prod']);
    expect(store.listClusters('acme').map((r) => r.name)).toEqual(['prod']);
    expect(kinds(store)).toEqual(['cluster.code']);
  });

  it('the picture is written at most once a minute and at close', () => {
    let now = Date.now();
    const { h, store } = hub({ now: () => now });
    const { a } = joined(h, 'prod');
    const c = h.verify('report', a.headers('report', '{}', 'session', now), Buffer.from('{}'));
    h.report(c, { inventory });
    const pic = () => JSON.parse(store.getClusterPicture('acme', 'prod')!) as { inventory: { hash: string } };
    expect(pic().inventory.hash).toBe('h1');
    now += 10_000;
    h.report(c, { inventory: { ...inventory, hash: 'h2' } });
    expect(pic().inventory.hash).toBe('h1');
    expect(h.detail('prod')!.inventory!.hash).toBe('h2');
    now += CLUSTER_PICTURE_MS;
    h.report(c, { inventory: { ...inventory, hash: 'h3' } });
    expect(pic().inventory.hash).toBe('h3');
    now += 1000;
    h.report(c, { inventory: { ...inventory, hash: 'h4' } });
    h.close();
    expect(pic().inventory.hash).toBe('h4');
  });

  it('the files from before: taken in once in one transaction, kept read only as *.imported-<date>; the agent goes on with no new image', () => {
    const root = tmp(), dir = tmp();
    const { a, record } = oldFiles(dir);
    const s = stateIn(root);
    const { h } = hub({ store: s, dir });
    expect(h.names().sort()).toEqual(['later', 'prod']);
    expect(JSON.parse(s.listClusters('acme').find((r) => r.name === 'prod')!.record)).toEqual(record);
    expect(h.detail('prod')!.inventory!.hash).toBe('h1');
    expect(s.getClusterPicture('acme', 'broken')).toBeUndefined();
    const day = new Date().toISOString().slice(0, 10);
    expect(readdirSync(dir).sort()).toEqual([`clusters.imported-${day}`, `clusters.json.imported-${day}`]);
    expect(statSync(join(dir, `clusters.json.imported-${day}`)).mode & 0o777).toBe(0o400);
    expect(readdirSync(join(dir, `clusters.imported-${day}`)).sort()).toEqual(['broken.json', 'prod.json']);
    expect(s.auditRows(1, 100).filter((r) => r.kind === 'cluster.imported').map((r) => r.data)).toEqual([{ from: 'clusters.json', clusters: 2, live: 2, pictures: 1 }]);
    // the installed agent: its identity from the files still says hello, polls and reports
    expect(hello(h, a)).toMatchObject({ name: 'prod' });
    expect(h.report(h.verify('report', a.headers('report', '{}', 'session'), Buffer.from('{}')), {})).toEqual({ ok: true });
    s.close();
    // a restart: nothing to take in, nothing done twice
    const s2 = stateIn(root);
    const { h: h2 } = hub({ store: s2, dir });
    expect(h2.names().sort()).toEqual(['later', 'prod']);
    expect(s2.auditRows(1, 100).filter((r) => r.kind === 'cluster.imported')).toHaveLength(1);
    expect(readdirSync(dir)).toHaveLength(2);
    s2.close();
  });

  it('idempotent: the store has the clusters already (stopped after the commit, before the rename): its copy stands, the file is kept', () => {
    const root = tmp(), dir = tmp();
    oldFiles(dir);
    const s = stateIn(root);
    hub({ store: s, dir });
    const day = new Date().toISOString().slice(0, 10);
    // the file back as it was, with another name in it
    const text = readFileSync(join(dir, `clusters.json.imported-${day}`), 'utf8');
    chmodSync(join(dir, `clusters.json.imported-${day}`), 0o600);
    writeFileSync(join(dir, 'clusters.json'), text.replace('"later"', '"changed"'));
    const { h } = hub({ store: s, dir });
    expect(h.names().sort()).toEqual(['later', 'prod']);
    expect(s.auditRows(1, 100).filter((r) => r.kind === 'cluster.imported')).toHaveLength(1);
    expect(existsSync(join(dir, 'clusters.json'))).toBe(false);
    expect(readdirSync(dir).filter((n) => n.startsWith(`clusters.json.imported-${day}`))).toHaveLength(2);
    s.close();
  });

  it('a reader, or a writer without its lease, takes nothing in: it reads the file and leaves it', () => {
    const dir = tmp();
    oldFiles(dir);
    const s = memState();
    Object.defineProperty(s.profile, 'readOnly', { value: 'a reader (test)', configurable: true });
    const { h } = hub({ store: s, dir });
    expect(h.names().sort()).toEqual(['later', 'prod']);
    expect(s.listClusters('acme')).toEqual([]);
    expect(existsSync(join(dir, 'clusters.json'))).toBe(true);
    const w = memState();
    const p = w.profile as { leaseHeld(): boolean };
    p.leaseHeld = () => false;
    hub({ store: w, dir });
    expect(w.listClusters('acme')).toEqual([]);
    expect(existsSync(join(dir, 'clusters.json'))).toBe(true);
    expect(kinds(w)).toEqual([]);
  });

  it('the lease lost in the middle of the import: nothing in the store, the files stay, the next start takes them in', () => {
    const root = tmp(), dir = tmp();
    oldFiles(dir);
    const s = stateIn(root);
    const kv = s.profile.kv as { txn: (...a: unknown[]) => unknown };
    const txn = kv.txn;
    kv.txn = () => { throw Object.assign(new Error('KURWA_NOT_WRITER: another process holds the writer lease of this namespace'), { code: 'KURWA_NOT_WRITER' }); };
    const log: string[] = [];
    const h = new ClusterHub({ store: s, path: join(dir, 'clusters.json'), workspace: 'acme', audit: () => undefined, log: (x) => log.push(x) });
    kv.txn = txn;
    expect(log.join('\n')).toMatch(/was not taken into the store .*the files stay/);
    expect(h.names().sort()).toEqual(['later', 'prod']);
    expect(s.listClusters('acme')).toEqual([]);
    expect(s.getClusterPicture('acme', 'prod')).toBeUndefined();
    expect(kinds(s)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(['clusters', 'clusters.json']);
    s.close();
    const s2 = stateIn(root);
    const { h: h2 } = hub({ store: s2, dir });
    expect(h2.names().sort()).toEqual(['later', 'prod']);
    expect(kinds(s2)).toEqual(['cluster.imported']);
    expect(existsSync(join(dir, 'clusters.json'))).toBe(false);
    s2.close();
  });
});
