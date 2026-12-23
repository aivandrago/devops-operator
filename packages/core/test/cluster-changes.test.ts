import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decideChange } from '@devops-operator/policy';
import { loadCatalogue, type Changes } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ChatService, Operator, ScriptedModel, clusterChangesManifest, configTier, rolloutState, type KubeApi } from '../src/index.js';

const NOW = Date.parse('2026-12-17T13:00:00Z');
const DEP = '/apis/apps/v1/namespaces/shop/deployments/web';
const STG = '/apis/apps/v1/namespaces/shop-staging/deployments/web';

const deployment = (ns: string) => ({
  metadata: { name: 'web', namespace: ns, uid: `uid-${ns}`, generation: 7, annotations: { 'deployment.kubernetes.io/revision': '3' } },
  spec: { replicas: 3, selector: { matchLabels: { app: 'web' } }, template: { metadata: { labels: { app: 'web' }, annotations: {} }, spec: { containers: [{ name: 'web', image: 'shop/web:1.3' }] } } },
  status: { observedGeneration: 7, replicas: 3, updatedReplicas: 3, readyReplicas: 3, availableReplicas: 3 },
});
const rs = (ns: string, revision: number, image: string, owner = `uid-${ns}`) => ({
  metadata: { name: `web-${revision}`, uid: `rs-${revision}`, annotations: { 'deployment.kubernetes.io/revision': String(revision) }, ownerReferences: [{ uid: owner }] },
  spec: { template: { metadata: { labels: { app: 'web', 'pod-template-hash': `h${revision}` } }, spec: { containers: [{ name: 'web', image }] } } },
});

/** A fake API server: GET returns the objects; a real PATCH raises the generation, and the rollout finishes after `lag` looks. */
function fakeCluster(o: { lag?: number; never?: boolean } = {}) {
  const calls: { method: string; path: string; type?: string; body?: unknown }[] = [];
  const objs: Record<string, any> = { [DEP]: deployment('shop'), [STG]: deployment('shop-staging') };
  const sets: Record<string, any> = { shop: [rs('shop', 3, 'shop/web:1.3'), rs('shop', 2, 'shop/web:1.2'), rs('shop', 1, 'shop/web:1.1'), rs('shop', 9, 'other:9', 'uid-other')] };
  let lag = 0;
  const patch = (type: string) => async (path: string, body: unknown) => {
    calls.push({ method: 'PATCH', path, type, body });
    if (path.includes('dryRun=All')) return { status: 200, body: {} };
    const obj = objs[path.replace(/\/scale$/, '')];
    if (!obj) return { status: 404, body: { message: 'not found' } };
    obj.metadata.generation += 1;
    if (path.endsWith('/scale')) obj.spec.replicas = (body as { spec: { replicas: number } }).spec.replicas;
    lag = o.lag ?? 1;
    return { status: 200, body: obj };
  };
  const kube: KubeApi = {
    get: async (path) => {
      calls.push({ method: 'GET', path });
      const ns = /namespaces\/([^/]+)\/replicasets/.exec(path)?.[1];
      if (ns) return { status: 200, body: { items: sets[ns] ?? [] } };
      const obj = objs[path];
      if (!obj) return { status: 404, body: { message: `${path} not found` } };
      if (lag > 0 || o.never) { lag--; return { status: 200, body: { ...obj, status: { ...obj.status, observedGeneration: obj.metadata.generation, updatedReplicas: 1 } } }; }
      const n = obj.spec.replicas;
      obj.status = { observedGeneration: obj.metadata.generation, replicas: n, updatedReplicas: n, readyReplicas: n, availableReplicas: n };
      return { status: 200, body: structuredClone(obj) };
    },
    mergePatch: patch('merge'),
    jsonPatch: patch('json'),
  };
  return { kube, calls, writes: () => calls.filter((c) => c.method === 'PATCH' && !c.path.includes('dryRun')), dry: () => calls.filter((c) => c.method === 'PATCH' && c.path.includes('dryRun')) };
}

const CHANGES = `  changes:
    namespaces:
      - { namespace: shop-staging, environment: staging, production: false }
      - { namespace: shop, environment: prod }
    replicas: { min: 1, max: 6 }
`;

function world(o: { autonomy?: 'dry-run' | 'auto'; changes?: boolean; lag?: number; never?: boolean; edit?: (dir: string) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-changes-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  if (o.changes !== false) writeFileSync(join(dir, 'tools/cluster.yaml'), readFileSync(join(dir, 'tools/cluster.yaml'), 'utf8') + CHANGES);
  if (o.autonomy === 'auto') writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:', 'spec:\n  autonomy: auto\n  environments:'));
  o.edit?.(dir);
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const c = fakeCluster(o);
  const model = new ScriptedModel({ structured: {} });
  let clock = NOW;
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 'test', reads: { kube: c.kube },
    changeRun: { now: () => clock, sleep: async (ms) => { clock += ms; }, pollMs: 5_000, timeoutMs: 60_000 } });
  return { dir, cat, store, op, model, ...c };
}

describe('the policy for cluster changes', () => {
  const changes: Changes = { namespaces: [{ namespace: 'shop-staging', environment: 'staging', production: false }, { namespace: 'shop', environment: 'prod', objects: ['deployment/web*'] }], replicas: { min: 1, max: 6 } };
  it('gives W0 to restart and scale outside production, W1 in production and to every roll back', () => {
    expect(decideChange(changes, { action: 'rollout-restart', kind: 'deployment', namespace: 'shop-staging', name: 'web' })).toMatchObject({ ok: true, tier: 'W0', env: 'staging' });
    expect(decideChange(changes, { action: 'scale', kind: 'statefulset', namespace: 'shop-staging', name: 'db', replicas: 2 })).toMatchObject({ ok: true, tier: 'W0' });
    expect(decideChange(changes, { action: 'rollout-restart', kind: 'deployment', namespace: 'shop', name: 'web' })).toMatchObject({ ok: true, tier: 'W1', env: 'prod' });
    expect(decideChange(changes, { action: 'rollout-undo', kind: 'deployment', namespace: 'shop-staging', name: 'web' })).toMatchObject({ ok: true, tier: 'W1' });
    // production unless said otherwise
    expect(decideChange({ namespaces: [{ namespace: 'x', environment: 'dev' }] }, { action: 'rollout-restart', kind: 'daemonset', namespace: 'x', name: 'agent' })).toMatchObject({ ok: true, tier: 'W1' });
  });
  it('refuses what is not listed, cluster-wide, out of bounds or not possible', () => {
    const no = (c: Parameters<typeof decideChange>[1], why: RegExp) => { const d = decideChange(changes, c); expect(d.ok).toBe(false); expect((d as { reason: string }).reason).toMatch(why); };
    no({ action: 'rollout-restart', kind: 'deployment', namespace: 'kube-system', name: 'coredns' }, /not one where changes are allowed/);
    no({ action: 'rollout-restart', kind: 'deployment', namespace: '', name: 'web' }, /nothing cluster-wide/);
    no({ action: 'rollout-restart', kind: 'deployment', namespace: 'shop', name: 'api' }, /not among the objects/);
    no({ action: 'rollout-restart', kind: 'node', namespace: 'shop', name: 'web' }, /only a deployment/);
    no({ action: 'delete', kind: 'deployment', namespace: 'shop', name: 'web' }, /not a change core makes/);
    no({ action: 'rollout-undo', kind: 'statefulset', namespace: 'shop-staging', name: 'db' }, /only a deployment can be rolled back/);
    no({ action: 'scale', kind: 'daemonset', namespace: 'shop-staging', name: 'agent', replicas: 2 }, /cannot be scaled/);
    no({ action: 'scale', kind: 'deployment', namespace: 'shop-staging', name: 'web', replicas: 7 }, /outside the allowed 1–6/);
    no({ action: 'scale', kind: 'deployment', namespace: 'shop-staging', name: 'web', replicas: 0 }, /outside/);
    no({ action: 'scale', kind: 'deployment', namespace: 'shop-staging', name: 'web', replicas: 1.5 }, /whole number/);
    no({ action: 'rollout-restart', kind: 'deployment', namespace: 'shop/../x', name: 'web' }, /nothing cluster-wide/);
    expect(decideChange(undefined, { action: 'rollout-restart', kind: 'deployment', namespace: 'shop', name: 'web' })).toMatchObject({ ok: false, reason: expect.stringContaining('no spec.changes') });
  });
  it('a new or other list of namespaces is a config change for a second person', () => {
    const srv = (changes?: unknown) => ({ spec: { type: 'kubernetes', tools: [{ name: 'list', tier: 'R' }], ...(changes ? { changes } : {}) } });
    expect(configTier('ToolServer', srv(), srv({ namespaces: [{ namespace: 'a', environment: 'dev' }] })).tier).toBe('W1');
    expect(configTier('ToolServer', undefined, srv({ namespaces: [{ namespace: 'a', environment: 'dev' }] })).tier).toBe('W1');
    expect(configTier('ToolServer', srv({ namespaces: [{ namespace: 'a', environment: 'dev' }] }), srv({ namespaces: [{ namespace: 'a', environment: 'dev' }] })).tier).toBe('now');
  });
  it('the Role is per namespace, with get and patch on workloads and list on replicasets only', () => {
    const m = clusterChangesManifest(['shop', 'shop-staging']);
    expect(m).not.toMatch(/ClusterRole|secrets|configmaps|\*|delete|create|update/);
    expect(m.match(/kind: Role\n/g)).toHaveLength(2);
    expect([...m.matchAll(/verbs: \[(.*?)\]/g)].map((x) => x[1])).toEqual(['get, patch', 'get, patch', 'get, list', 'get, patch', 'get, patch', 'get, list']);
  });
  it('reads a rollout as kubectl does', () => {
    expect(rolloutState('deployment', { metadata: { generation: 2 }, spec: { replicas: 2 }, status: { observedGeneration: 1 } }).done).toBe(false);
    expect(rolloutState('deployment', { metadata: { generation: 2 }, spec: { replicas: 2 }, status: { observedGeneration: 2, replicas: 3, updatedReplicas: 2, availableReplicas: 2 } }).text).toContain('old pods');
    expect(rolloutState('deployment', { metadata: { generation: 2 }, spec: { replicas: 2 }, status: { observedGeneration: 2, conditions: [{ type: 'Progressing', reason: 'ProgressDeadlineExceeded' }] } }).failed).toBe(true);
    expect(rolloutState('statefulset', { metadata: { generation: 1 }, spec: { replicas: 2 }, status: { observedGeneration: 1, replicas: 2, readyReplicas: 2, currentRevision: 'a', updateRevision: 'b' } }).done).toBe(false);
    expect(rolloutState('daemonset', { metadata: { generation: 1 }, status: { observedGeneration: 1, desiredNumberScheduled: 3, updatedNumberScheduled: 3, numberAvailable: 3 } }).done).toBe(true);
  });
});

describe('cluster changes as approved steps', () => {
  it('restart (W0, staging): proposed, approved, dry run, the patch, the check; the exact bodies are audited', async () => {
    const w = world({ autonomy: 'auto' });
    const p = await w.op.proposeChange('anna', { action: 'rollout-restart', kind: 'deployment', namespace: 'shop-staging', name: 'web', why: 'stuck connections' });
    expect(p).toMatchObject({ tier: 'W0', fourEyes: false, approvers: ['platform-lead'] });
    expect(p.change.diff).toEqual(['deployment shop-staging/web: every pod is replaced, as its rollout strategy says (3 of 3 pods ready now)', 'pod template annotation kubectl.kubernetes.io/restartedAt: none → the time of the change']);
    expect(w.writes()).toEqual([]);
    // proposed, so a person approves even a W0 change that would run by itself
    expect(await w.op.run(p.key)).toMatchObject({ state: 'AwaitingApproval', step: 'change' });
    expect(w.dry()).toEqual([]);
    w.op.approve(p.key, 'change', 'carol', 'approved', undefined, ['platform-lead']);
    expect(await w.op.run(p.key)).toMatchObject({ state: 'Done' });
    const body = { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': '2026-12-17T13:00:00.000Z' } } } } };
    const patches = w.calls.filter((c) => c.method === 'PATCH');
    expect(patches).toEqual([{ method: 'PATCH', path: `${STG}?dryRun=All`, type: 'merge', body }, { method: 'PATCH', path: STG, type: 'merge', body }]);
    // the check after: looked again until the rollout was done
    expect(w.calls.slice(w.calls.indexOf(patches[1]!) + 1).map((c) => c.path)).toEqual([STG, STG]);
    const row = w.store.auditOf(['cluster.changed'], { task: p.key })[0]!.data as { ok: boolean; text: string; sent: unknown };
    expect(row).toMatchObject({ ok: true, sent: { path: STG, type: 'merge', body } });
    expect(row.text).toContain('Rollout done: 3 of 3 pods updated and available');
    expect(w.store.getSteps(p.key)[0]).toMatchObject({ state: 'done' });
    expect(w.model.log).toEqual([]);
  });

  it('scale in production is W1: never the one who asked, only an approver, then the scale subresource', async () => {
    const w = world({ autonomy: 'auto' });
    await expect(w.op.proposeChange('anna', { action: 'scale', kind: 'deployment', namespace: 'shop', name: 'web', replicas: 9 })).rejects.toThrow('outside the allowed 1–6');
    await expect(w.op.proposeChange('anna', { action: 'scale', kind: 'deployment', namespace: 'shop', name: 'web', replicas: 3 })).rejects.toThrow('already has 3 replicas');
    const p = await w.op.proposeChange('anna', { action: 'scale', kind: 'deployment', namespace: 'shop', name: 'web', replicas: 5 });
    expect(p).toMatchObject({ tier: 'W1', fourEyes: true, approvers: ['platform-lead'] });
    expect(p.change.diff).toEqual(['deployment shop/web: replicas 3 → 5']);
    expect(await w.op.run(p.key)).toMatchObject({ state: 'AwaitingApproval', fourEyes: true });
    expect(() => w.op.approve(p.key, 'change', 'anna', 'approved', undefined, ['platform-lead'])).toThrow('four eyes');
    expect(() => w.op.approve(p.key, 'change', 'bob', 'approved')).toThrow('not an approver');
    expect(await w.op.run(p.key)).toMatchObject({ state: 'AwaitingApproval' });
    expect(w.calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    w.op.approve(p.key, 'change', 'carol', 'approved', 'ok', ['platform-lead']);
    expect(await w.op.run(p.key)).toMatchObject({ state: 'Done' });
    expect(w.calls.filter((c) => c.method === 'PATCH')).toEqual([
      { method: 'PATCH', path: `${DEP}/scale?dryRun=All`, type: 'merge', body: { spec: { replicas: 5 } } },
      { method: 'PATCH', path: `${DEP}/scale`, type: 'merge', body: { spec: { replicas: 5 } } },
    ]);
    expect(w.store.auditOf(['approval.requested'], { task: p.key })[0]!.data).toMatchObject({ tier: 'W1', fourEyes: true, diff: ['deployment shop/web: replicas 3 → 5'] });
  });

  it('roll back: to the previous revision of this deployment only, the template without its hash, as a JSON patch', async () => {
    const w = world({ autonomy: 'auto' });
    const p = await w.op.proposeChange('anna', { action: 'rollout-undo', kind: 'deployment', namespace: 'shop', name: 'web' });
    expect(p.tier).toBe('W1');
    expect(p.change).toMatchObject({ toRevision: 2, diff: ['deployment shop/web: revision 3 → the pod template of revision 2 (as kubectl rollout undo)', 'container web: shop/web:1.3 → shop/web:1.2'] });
    await w.op.run(p.key);
    w.op.approve(p.key, 'change', 'carol', 'approved', undefined, ['platform-lead']);
    expect(await w.op.run(p.key)).toMatchObject({ state: 'Done' });
    const ops = [{ op: 'test', path: '/metadata/uid', value: 'uid-shop' }, { op: 'replace', path: '/spec/template', value: { metadata: { labels: { app: 'web' } }, spec: { containers: [{ name: 'web', image: 'shop/web:1.2' }] } } }];
    expect(w.calls.filter((c) => c.method === 'PATCH')).toEqual([
      { method: 'PATCH', path: `${DEP}?dryRun=All`, type: 'json', body: ops },
      { method: 'PATCH', path: DEP, type: 'json', body: ops },
    ]);
    expect(w.calls.find((c) => c.path.includes('replicasets'))!.path).toBe('/apis/apps/v1/namespaces/shop/replicasets?limit=500&labelSelector=app%3Dweb');
  });

  it('refuses outside the allowed namespaces, and again at the time of the change when the list has changed since', async () => {
    const w = world({ autonomy: 'auto' });
    await expect(w.op.proposeChange('anna', { action: 'rollout-restart', kind: 'deployment', namespace: 'kube-system', name: 'coredns' })).rejects.toThrow('not one where changes are allowed');
    const p = await w.op.proposeChange('anna', { action: 'rollout-restart', kind: 'deployment', namespace: 'shop-staging', name: 'web' });
    await w.op.run(p.key);
    w.op.approve(p.key, 'change', 'carol', 'approved', undefined, ['platform-lead']);
    // somebody takes shop-staging off the list before it runs
    writeFileSync(join(w.dir, 'tools/cluster.yaml'), readFileSync(join(w.dir, 'tools/cluster.yaml'), 'utf8').replace('      - { namespace: shop-staging, environment: staging, production: false }\n', ''));
    w.op.reload(loadCatalogue(w.dir));
    const out = await w.op.run(p.key);
    expect(out).toMatchObject({ state: 'Blocked' });
    expect((out as { reason: string }).reason).toContain('namespace shop-staging is not one where changes are allowed');
    expect(w.calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    expect(w.store.auditOf(['cluster.refused'], { task: p.key })).toHaveLength(1);
  });

  it('in dry-run autonomy only the server-side dry run is sent, and its result shown', async () => {
    const w = world();
    const p = await w.op.proposeChange('anna', { action: 'scale', kind: 'deployment', namespace: 'shop-staging', name: 'web', replicas: 2 });
    expect(await w.op.run(p.key)).toMatchObject({ state: 'AwaitingApproval' });
    w.op.approve(p.key, 'change', 'carol', 'approved', undefined, ['platform-lead']);
    expect(await w.op.run(p.key)).toMatchObject({ state: 'Done', report: { summary: expect.stringContaining('Dry run, nothing was written') } });
    expect(w.writes()).toEqual([]);
    expect(w.dry()).toEqual([{ method: 'PATCH', path: `${STG}/scale?dryRun=All`, type: 'merge', body: { spec: { replicas: 2 } } }]);
    expect(w.store.getSteps(p.key)[0]).toMatchObject({ state: 'skipped', result: { text: expect.stringContaining('dry-run: the API accepted it, nothing was written') } });
    expect(w.store.auditOf(['cluster.dry-run'], { task: p.key })).toHaveLength(1);
  });

  it('a rollout that does not finish in time blocks the task with what it saw; the kill switch stops a change before it is sent', async () => {
    const w = world({ autonomy: 'auto', never: true });
    const p = await w.op.proposeChange('anna', { action: 'rollout-restart', kind: 'deployment', namespace: 'shop-staging', name: 'web' });
    await w.op.run(p.key);
    w.op.approve(p.key, 'change', 'carol', 'approved', undefined, ['platform-lead']);
    const out = await w.op.run(p.key);
    expect(out).toMatchObject({ state: 'Blocked' });
    expect((out as { reason: string }).reason).toMatch(/changed, but not done after 60 s: 1 of 3 pods updated/);
    expect(w.writes()).toHaveLength(1);

    const k = world({ autonomy: 'auto' });
    const q = await k.op.proposeChange('anna', { action: 'rollout-restart', kind: 'deployment', namespace: 'shop-staging', name: 'web' });
    await k.op.run(q.key);
    k.op.approve(q.key, 'change', 'carol', 'approved', undefined, ['platform-lead']);
    k.store.addDeny('workspace:acme', 'kill switch');
    expect(await k.op.run(q.key)).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('kill switch') });
    expect(k.calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  });

  it('a playbook step with a change: filled in from the ticket, planned against the cluster, its tier raised to the change', async () => {
    const pb = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: p7-restart }
spec:
  title: Restart a workload
  agent: task-default
  inputs: [{ name: namespace, required: true }, { name: name, required: true }]
  steps:
    - { id: restart, do: "restart it", tier: W0, change: { action: rollout-restart, kind: deployment, namespace: "{{namespace}}", name: "{{name}}" } }
`;
    const w = world({ autonomy: 'auto', edit: (d) => writeFileSync(join(d, 'playbooks/p7-restart.yaml'), pb) });
    const model = new ScriptedModel({ structured: {
      triage: () => ({ summary: 'restart', playbook: 'p7-restart', environment: 'staging', inputs: [{ name: 'namespace', value: 'shop' }, { name: 'name', value: 'web' }], questions: [], tags: [] }),
      plan: () => ({ steps: [{ id: 'restart', detail: 'now' }], risks: [], rollback: 'none' }),
      report: () => ({ outcome: 'done', summary: 'restarted', links: [] }),
    } });
    const op = new Operator({ store: w.store, catalogue: w.cat, model, workspace: 'acme', owner: 'test', reads: { kube: w.kube }, changeRun: { now: () => NOW, sleep: async () => {}, timeoutMs: 60_000 } });
    op.intake({ key: 'PLAT-9', title: 'restart web in shop', requester: 'dana' });
    expect(await op.run('PLAT-9')).toMatchObject({ state: 'AwaitingApproval', step: 'restart', fourEyes: true });
    const step = w.store.getPlan('PLAT-9')!.steps[0]!;
    // shop is production: the W0 of the playbook becomes W1
    expect(step).toMatchObject({ tier: 'W1', change: { namespace: 'shop', name: 'web', env: 'prod' } });
    expect(step.do).toContain('restart it: now: deployment shop/web: every pod is replaced');
    op.approve('PLAT-9', 'restart', 'carol', 'approved', undefined, ['platform-lead']);
    expect(await op.run('PLAT-9')).toMatchObject({ state: 'Done' });
    expect(w.writes().map((c) => c.path)).toEqual([DEP]);
    // the agent never ran: core made the change
    expect(model.log.map((l) => l.role)).toEqual(['triage', 'plan', 'report']);

    // a change the ticket does not allow fails before anybody is asked
    op.intake({ key: 'PLAT-10', title: 'restart in kube-system', requester: 'dana' });
    const m2 = new ScriptedModel({ structured: {
      triage: () => ({ summary: 'restart', playbook: 'p7-restart', environment: 'staging', inputs: [{ name: 'namespace', value: 'kube-system' }, { name: 'name', value: 'coredns' }], questions: [], tags: [] }),
      plan: () => ({ steps: [{ id: 'restart', detail: '' }], risks: [], rollback: 'none' }),
    } });
    const op2 = new Operator({ store: w.store, catalogue: w.cat, model: m2, workspace: 'acme', owner: 'test', reads: { kube: w.kube } });
    expect(await op2.run('PLAT-10')).toMatchObject({ state: 'Blocked', reason: expect.stringContaining('kube-system is not one where changes are allowed') });
    expect(w.store.auditOf(['approval.requested'], { task: 'PLAT-10' })).toEqual([]);
  });
});

describe('the chat proposes, never changes', () => {
  const chatWorld = (changes = true) => {
    const w = world({ autonomy: 'auto', changes });
    const proposals: string[] = [];
    const model = new ScriptedModel({ structured: {}, agent: () => ({ calls: [{ tool: 'propose_change', input: { action: 'rollout-restart', kind: 'Deployment', namespace: 'shop', name: 'web', why: 'it leaks memory' } }, { tool: 'propose_change', input: { action: 'scale', kind: 'deployment', namespace: 'kube-system', name: 'coredns', replicas: '3', why: 'x' } }], text: 'I proposed a restart.' }) });
    const chat = new ChatService({ store: w.store, workspace: 'acme', catalogue: () => w.cat, model, reads: { kube: w.kube },
      propose: async (by, input) => { const r = await w.op.proposeChange(by, input); proposals.push(r.key); return r; } });
    return { ...w, chat, proposals, chatModel: model };
  };
  it('a proposal from the chat is a task that waits for a second person; nothing is sent to the cluster', async () => {
    const w = chatWorld();
    const { id } = w.chat.ask('anna', 'web leaks memory, restart it please');
    await w.chat.idle();
    const answer = w.chat.get(id, 'anna').messages[1]!.text;
    expect(answer).toContain(`Proposed as task ${w.proposals[0]} (W1). It waits for approval by platform-lead, not by anna; nothing has changed yet.`);
    expect(answer).toContain('refused: namespace kube-system is not one where changes are allowed');
    expect(w.proposals).toHaveLength(1);
    expect(w.store.getTask(w.proposals[0]!)).toMatchObject({ state: 'Planned', requester: 'anna', tier: 'W1', env: 'prod' });
    expect(w.store.auditOf(['chat.proposed'])).toHaveLength(1);
    expect(await w.op.run(w.proposals[0]!)).toMatchObject({ state: 'AwaitingApproval' });
    expect(() => w.op.approve(w.proposals[0]!, 'change', 'anna', 'approved', undefined, ['platform-lead'])).toThrow('four eyes');
    expect(w.calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  });
  it('a change proposed in the chat of a task is linked back to that task', async () => {
    const w = chatWorld();
    w.store.upsertTask({ key: 'PLAT-3', workspace: 'acme', title: 'web is slow', state: 'Blocked' });
    const { id } = w.chat.ask('anna', 'restart web for this one', undefined, 'task:PLAT-3');
    await w.chat.idle();
    const key = w.proposals[0]!;
    expect(w.store.auditOf(['chat.proposed'], { task: 'PLAT-3' })[0]!.data).toMatchObject({ chat: id, context: 'task:PLAT-3', task: key });
    expect(w.store.auditOf(['chat.from'], { task: key })[0]!.data).toMatchObject({ chat: id, context: 'task:PLAT-3' });
    expect(String((w.store.auditOf(['ticket'], { task: key })[0]!.data as { body: string }).body)).toContain('Proposed in the chat about PLAT-3 web is slow.');
    expect(w.store.getTask(key)).toMatchObject({ state: 'Planned', requester: 'anna' });
  });
  it('without a server that allows changes, the chat has no way to propose', async () => {
    const w = chatWorld(false);
    const { id } = w.chat.ask('anna', 'restart web');
    await w.chat.idle();
    expect(w.chat.get(id, 'anna').messages[1]!.text).not.toContain('Proposed');
    expect(w.proposals).toEqual([]);
    expect(w.store.listTasks()).toEqual([]);
  });
});
