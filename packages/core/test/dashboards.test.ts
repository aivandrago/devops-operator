import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decideSettingsChange } from '@devops-operator/policy';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, Operator, ScriptedModel, SourceReader, alertDashboard, keyArea, makeSettingsChange, operatorDashboard, planSettings, settingsChangesManifest,
  settingsView, soloState, specDiff, sktDashboard, subnetDashboard, type Lists, type Machine,
} from '../src/index.js';
import { fakeOperatorCluster, operatorObjects } from './fixtures/operator-objects.js';

const NOW = Date.now();
const lists = (): Lists => operatorObjects(NOW) as Lists;
const machine: Machine = {
  node: 'web-1', mode: 'auto', improvement: 42, disabled: false, version: 'v0.5', kernel: '6.8.0', at: NOW,
  held: [{ key: 'net.core.somaxconn', phase: 'kept', value: '8192', original: '4096', gain: 42 }, { key: 'block/vda/queue/scheduler', phase: 'trial', value: 'none', original: 'mq-deadline' }],
  rolledBack: [{ key: 'vm.dirty_bytes', gain: -3 }], symptoms: [{ detector: 'block-queue', device: 'vda' }], suggested: [],
};
const CHANGES = `  changes:
    namespaces:
      - { namespace: hypersurgery, environment: prod }
      - { namespace: alert-operator-system, environment: prod, objects: ['deployment/alert-*'] }
`;

describe('the dashboards are made only of what the objects say', () => {
  it('SKT: measured gains per resource, default and tuned values, symptoms, experiments and machines', () => {
    const d = sktDashboard(lists(), [machine], [{ node: 'web-1', events: [{ at: NOW - 60_000, reason: 'Kept', message: 'net.core.somaxconn = 8192' }], gauge: [{ at: NOW - 120_000, improvement: 10 }, { at: NOW - 60_000, improvement: 42 }] }]);
    // the network gauge: the best measured result, the experiment's 21.4% (CI 17.9–25.1), not the running canary
    const net = d.gains.find((g) => g.area === 'net')!;
    expect(net.best).toMatchObject({ from: 'net.core.somaxconn', delta: 42, where: 'machine web-1', more: 1 });
    expect(d.gains.find((g) => g.area === 'net')!.live).toBe('api-listen-queue-2');
    const exp = sktDashboard(lists()).gains.find((g) => g.area === 'net')!.best!;
    expect(exp).toMatchObject({ from: 'api-listen-queue-1', delta: 21.4, ci: [17.9, 25.1], what: 'p99 latency: 61.8 ms → 48.6 ms', where: 'policy api' });
    // no measurement, no number: a resource without a result says why
    expect(d.gains.find((g) => g.area === 'fs')).toMatchObject({ best: null, why: 'No symptom reported: nothing to tune' });
    expect(d.gains.find((g) => g.area === 'io')).toMatchObject({ best: null });
    expect(d.tiles).toEqual({ nodes: 3, machines: 1, noBtf: 1, withSymptoms: 3, improved: 2, rolledBack: 1, waiting: 1, canary: { name: 'api-listen-queue-2', delta: -6, ci: [-9, -2.5] } });
    // the default value comes from the snapshot, the gain from the experiment's verdict
    const a = d.nodes.find((n) => n.name === 'node-a')!;
    expect(a.applied).toEqual([expect.objectContaining({ key: 'net.core.somaxconn', value: '8192', original: '4096', gain: 21.4, experiment: 'api-listen-queue-1' })]);
    expect(a.policy).toBe('api');
    expect(d.nodes.find((n) => n.name === 'web-1')!.applied[1]).toMatchObject({ key: 'block/vda/queue/scheduler', original: 'mq-deadline', gain: null, phase: 'trial' });
    expect(d.detectors.find((x) => x.id === 'listen-queue')).toMatchObject({ nodes: ['node-b', 'node-c'], pools: [{ policy: 'api', nodes: 2 }] });
    expect(d.detectors.find((x) => x.id === 'block-queue')!.nodes).toEqual(['web-1']);
    expect(d.running).toMatchObject({ name: 'api-listen-queue-2', canaryNodes: ['node-b'], symptom: { before: '14', after: '0' } });
    expect(d.experiments.map((x) => [x.name, x.phase, x.verdict])).toEqual([['api-listen-queue-1', 'Done', 'improved'], ['api-listen-queue-2', 'Canary', ''], ['api-conntrack-1', 'AwaitingApproval', '']]);
    expect(d.events[0]).toMatchObject({ text: 'web-1: Kept: net.core.somaxconn = 8192', level: 'ok' });
    expect(d.history).toEqual([{ node: 'web-1', points: [{ at: NOW - 120_000, improvement: 10 }, { at: NOW - 60_000, improvement: 42 }] }]);
    expect(d.historyMachines).toBe(1);
    // 500 machines: only the 12 that gain least now are sent, the count is whole
    const many = Array.from({ length: 500 }, (_, i) => ({ node: `m-${String(i).padStart(3, '0')}`, events: [], gauge: [{ at: NOW, improvement: (i * 37) % 500 }] }));
    const big = sktDashboard(lists(), [], many);
    expect(big.historyMachines).toBe(500);
    expect(big.history.map((x) => x.points[0]!.improvement)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(d.kubeEvents).toBeNull();
    expect(keyArea('queue/scheduler')).toBe('io');
    expect(keyArea('fs.inotify.max_user_watches')).toBe('fs');
  });

  it('SKT with nothing read: empty panels, never a number', () => {
    const d = operatorDashboard('skt', undefined);
    expect(d.type).toBe('skt');
    if (d.type !== 'skt') return;
    expect(d.tiles).toMatchObject({ nodes: 0, machines: 0, noBtf: null, canary: null });
    expect(d.gains.every((g) => g.best === null)).toBe(true);
    expect(d.nodes).toEqual([]);
  });

  it('Alert Operator: scopes, tiles, findings by type, teams and the noisiest rules', () => {
    const d = alertDashboard(lists());
    expect(d.scopes).toEqual([expect.objectContaining({ name: 'main', prometheus: 'http://prometheus.monitoring.svc:9090', window: '30d', effectiveWindow: '15d', total: 4, loaded: 3, notLoaded: 1, findings: 5, ready: { ok: true, reason: 'Synced', message: '4 rules, 5 findings' } })]);
    expect(d.tiles).toEqual({ rules: 4, loaded: 3, notLoaded: 1, critical: 1, findings: 5, withFindings: 4, clean: 0 });
    expect(d.findings.filter((f) => f.rules)).toEqual([{ type: 'NotLoaded', severity: 'critical', rules: 1 }, { type: 'Noisy', severity: 'warning', rules: 1 }, { type: 'Unowned', severity: 'warning', rules: 2 }, { type: 'NoRunbook', severity: 'info', rules: 1 }]);
    expect(d.teams).toEqual([{ team: 'payments', rules: 2, findings: 2 }, { team: '<none>', rules: 2, findings: 3 }]);
    expect(d.noisy.map((x) => [x.alert, x.activations])).toEqual([['HighLatency', 120], ['ShopErrors', 2]]);
    expect(d.rules[0]).toMatchObject({ alert: 'DiskFull', loaded: false, notLoadedReason: expect.stringContaining('ruleSelector'), activations: null });
    expect(d.daily).toBeNull();
    expect(d.silences).toBeNull();
  });

  it('Subnet Operator: the inventory as its own dashboard sums it, and what is not read stays null', () => {
    const l = lists();
    const d = subnetDashboard(l);
    expect(d.tiles).toEqual({ subnets: 3, free: 360, hot: 1, missing: 1, overlapping: 1, peered: 0, down: 1 });
    expect(d.envs.map((e) => [e.env, Math.round(e.used * 100)])).toEqual([['prod', 58], ['stage', 40]]);
    expect(d.fullest[0]).toMatchObject({ id: 'subnet-01', owner: 'payments' });
    expect(d.unmanaged.map((u) => [u.kind, u.id])).toEqual([['vpc', 'vpc-0aa1'], ['subnet', 'subnet-0bb2']]);
    expect(d.targets.find((t) => t.error)).toMatchObject({ account: '222222222222', error: expect.stringContaining('AccessDenied') });
    expect(d.claims).toEqual([expect.objectContaining({ name: 'shop/web', ready: 'True', allocations: [expect.objectContaining({ cidr: '10.0.3.0/24', state: 'Created' })] })]);
    expect(d.imports).toBeNull();         // the kind is not there: not "no imports"
    expect(d.costs).toBeNull();
    // an older operator that only counts what nobody manages
    const old = subnetDashboard({ networkscopes: [{ metadata: { name: 's' }, status: { unmanaged: 4 } }], networks: [], subnets: [] });
    expect(old).toMatchObject({ unmanaged: [], unmanagedCount: 4, tiles: { free: null } });
  });

  it('the reader keeps what it listed per source; an optional kind it may not read stays out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-dash-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    writeFileSync(join(dir, 'sources.yaml'), '---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: nets, workspace: acme }\nspec: { type: subnet, inCluster: true }\n');
    const cat = loadCatalogue(dir);
    const r = new SourceReader({ store: new SqliteStateStore(':memory:'), workspace: 'acme', catalogue: () => cat, kube: fakeOperatorCluster(operatorObjects(NOW)).kube });
    await r.tick();
    const got = r.objects('nets')!;
    expect(Object.keys(got.lists).sort()).toEqual(['networks', 'networkscopes', 'subnetclaims', 'subnets']);
    expect(r.objects('other')).toBeUndefined();
  });
});

describe('settings: shown as they are, changed only through an approved cluster change', () => {
  function world(o: { changes?: boolean; autonomy?: 'auto' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'dop-opset-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    if (o.changes) writeFileSync(join(dir, 'tools/cluster.yaml'), readFileSync(join(dir, 'tools/cluster.yaml'), 'utf8') + CHANGES);
    if (o.autonomy) writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:', 'spec:\n  autonomy: auto\n  environments:'));
    writeFileSync(join(dir, 'sources.yaml'), '---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: kernel, workspace: acme }\nspec: { type: skt, inCluster: true }\n');
    const cat = loadCatalogue(dir);
    expect(cat.invalid).toEqual([]);
    const objects = operatorObjects(NOW);
    const c = fakeOperatorCluster(objects);
    const store = new SqliteStateStore(':memory:');
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 'test', reads: { kube: c.kube } });
    const listed = { at: NOW, lists: objects as Lists };
    return { cat, store, op, listed, objects, ...c };
  }
  const tp = (spec: Record<string, unknown>) => ({ ...(operatorObjects(NOW).tuningpolicies![0] as { spec: Record<string, unknown> }).spec, ...spec });

  it('shows each kind; AlertRules are read-only, machines are a file on the machine', () => {
    const w = world();
    const v = settingsView('skt', w.listed, w.op.servers(), [machine]);
    expect(v.kinds.map((k) => [k.kind, k.count, k.editable])).toEqual([['TuningPolicy', 1, true]]);
    expect(v.objects[0]).toMatchObject({ kind: 'TuningPolicy', name: 'api', namespace: null, uid: 'uid-tp-api', generation: 3, yaml: expect.stringContaining('mode: canary') });
    expect(v.changes).toEqual({ on: false, why: 'changes are off for this cluster: no kubernetes tool server has spec.changes' });
    expect(v.machines).toEqual([expect.objectContaining({ node: 'web-1', file: '/etc/skt/config.yaml', note: expect.stringContaining('never writes') })]);
    // the parameter catalogue for the allow-list picker: grouped, with what the nodes and machines run now
    const by = Object.fromEntries(v.params!.map((x) => [x.key, x]));
    expect(by['net.core.somaxconn']).toMatchObject({ group: 'network', def: '4096', risk: 'low', now: { value: '8192', on: 2, of: 4 }, original: '4096', proposed: { value: '8192', why: 'accept queue full 14 times a second' } });
    expect(by['queue/scheduler']).toMatchObject({ group: 'disk', now: { value: 'none', on: 1, of: 4 }, original: 'mq-deadline', proposed: null });
    expect(by['vm.max_map_count']).toMatchObject({ group: 'memory', now: null, original: null });
    expect(new Set(v.params!.map((x) => x.group))).toEqual(new Set(['network', 'cpu', 'memory', 'disk', 'files']));
    expect(settingsView('alert', w.listed, w.op.servers()).params).toBeUndefined();
    const a = settingsView('alert', w.listed, w.op.servers());
    expect(a.kinds.map((k) => [k.kind, k.count, k.editable])).toEqual([['AlertScope', 1, true], ['AlertRule', 4, false]]);
    expect(() => planSettings({ type: 'alert', listed: w.listed, servers: w.op.servers(), kind: 'AlertRule', name: 'shop-ok', namespace: 'shop', spec: {} })).toThrow('PrometheusRule');
    expect(settingsView('subnet', undefined, {}).kinds[0]).toMatchObject({ kind: 'NetworkScope', count: null });
  });

  it('what changes, field by field', () => {
    expect(specDiff({ mode: 'canary', allow: ['a', 'b'], canary: { nodes: 1 } }, { mode: 'rollout', allow: ['a', 'c'], canary: { nodes: 1, percent: 10 } }))
      .toEqual(['spec.allow: + "c"', 'spec.allow: − "b"', 'spec.canary.percent: (not set) → 10', 'spec.mode: "canary" → "rollout"']);
    expect(specDiff({ a: 1 }, { a: 1 })).toEqual([]);
  });

  it('changes off: what would be applied, with its diff, and a refusal to write', async () => {
    const w = world();
    const p = planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', spec: tp({ mode: 'rollout', allow: ['net.core.somaxconn', 'queue/scheduler'] }) });
    expect(p).toMatchObject({ allowed: false, tier: 'W1', changes: { on: false } });
    expect(p.reason).toMatch(/^changes are off for this cluster.*nothing was written/);
    expect(p.diff).toEqual(['spec.allow: + "queue/scheduler"', 'spec.allow: − "net.ipv4.tcp_max_syn_backlog"', 'spec.mode: "canary" → "rollout"']);
    expect(p.after).toContain('mode: rollout');
    expect(p.change).toBeUndefined();
    expect(() => w.op.proposeSettingsChange('anna', p)).toThrow('changes are off');
    expect(w.writes).toEqual([]);
    // YAML in, the same check
    expect(planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', yaml: 'nodeSelector: {}\nmode: observe\n' }).diff).toContain('spec.mode: "canary" → "observe"');
    // what a person may not write
    expect(() => planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', spec: tp({ mode: 'fast' }) })).toThrow('spec.mode is one of observe, canary, rollout');
    expect(() => planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', yaml: 'a: [' })).toThrow('YAML');
    expect(() => planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'nope', spec: {} })).toThrow('no TuningPolicy nope');
    expect(() => planSettings({ type: 'skt', listed: undefined, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', spec: {} })).toThrow('not been read');
  });

  it('the namespace allow-list: the operator\'s own namespace for a cluster-wide object, never with an objects list', () => {
    expect(decideSettingsChange(undefined, 'x')).toMatchObject({ ok: false, reason: expect.stringContaining('changes are off') });
    const ch = { namespaces: [{ namespace: 'skt-operator-system', environment: 'staging', production: false }, { namespace: 'a', environment: 'prod', objects: ['deployment/x'] }] };
    expect(decideSettingsChange(ch, 'skt-operator-system')).toMatchObject({ ok: true, tier: 'W1', env: 'staging' });   // W1 even outside production
    expect(decideSettingsChange(ch, 'a')).toMatchObject({ ok: false, reason: expect.stringContaining('not among them') });
    expect(decideSettingsChange(ch, 'b')).toMatchObject({ ok: false, reason: expect.stringContaining('not one where changes are allowed') });
    // every operator lives in the one namespace now, so one entry answers for all their cluster-wide objects;
    // the rights (settingsChangesManifest) still let core patch only TuningPolicies
    expect(settingsChangesManifest()).toMatch(/resources: \[tuningpolicies\], verbs: \[get, patch\]/);
    expect(settingsChangesManifest()).not.toMatch(/alertrules|delete|create|secrets/);
  });

  it('changes on: a W1 proposal for a second person; approved, it is sent as the same object at the same generation, dry run first', async () => {
    const w = world({ changes: true, autonomy: 'auto' });
    const p = planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', spec: tp({ mode: 'rollout' }) });
    expect(p).toMatchObject({ allowed: true, tier: 'W1', reason: expect.stringContaining('W1 everywhere') });
    expect(p.change).toMatchObject({ action: 'operator-settings', kind: 'tuningpolicy', namespace: 'hypersurgery', name: 'api', env: 'prod', ask: true,
      settings: { path: '/apis/skt.hypersurgery.dev/v1alpha1/tuningpolicies/api', uid: 'uid-tp-api', generation: 3 } });
    const r = w.op.proposeSettingsChange('anna', p, 'the canary proved it');
    expect(r).toMatchObject({ tier: 'W1', fourEyes: true, title: 'Change TuningPolicy api' });
    expect(w.writes).toEqual([]);
    expect(await w.op.run(r.key)).toMatchObject({ state: 'AwaitingApproval', step: 'change' });
    expect(() => w.op.approve(r.key, 'change', 'anna', 'approved', undefined, ['platform-lead'])).toThrow();   // not the one who asked
    w.op.approve(r.key, 'change', 'carol', 'approved', undefined, ['platform-lead']);
    expect(await w.op.run(r.key)).toMatchObject({ state: 'Done' });
    expect(w.writes.map((x) => x.path)).toEqual(['/apis/skt.hypersurgery.dev/v1alpha1/tuningpolicies/api?dryRun=All', '/apis/skt.hypersurgery.dev/v1alpha1/tuningpolicies/api']);
    expect(w.writes[1]!.body).toEqual([{ op: 'test', path: '/metadata/uid', value: 'uid-tp-api' }, { op: 'test', path: '/metadata/generation', value: 3 }, { op: 'replace', path: '/spec', value: tp({ mode: 'rollout' }) }]);
  });

  it('solo owner mode: the one who proposed a settings change approves it themselves, typing the step name', async () => {
    const w = world({ changes: true, autonomy: 'auto' });
    const p = planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', spec: tp({ mode: 'rollout' }) });
    const r = w.op.proposeSettingsChange('anna', p, 'only me here');
    expect(await w.op.run(r.key)).toMatchObject({ state: 'AwaitingApproval', step: 'change' });
    const solo = { state: soloState('anna', ['anna']), via: 'code' as const, confirm: 'change' };
    expect(() => w.op.approve(r.key, 'change', 'anna', 'approved', undefined, ['platform-lead'], { ...solo, confirm: undefined })).toThrow('to confirm');
    expect(() => w.op.approve(r.key, 'change', 'anna', 'approved', undefined, ['platform-lead'], { ...solo, state: soloState('anna', ['anna', 'carol']) })).toThrow('off');
    expect(w.writes).toEqual([]);
    w.op.approve(r.key, 'change', 'anna', 'approved', undefined, ['platform-lead'], solo);
    expect(await w.op.run(r.key)).toMatchObject({ state: 'Done' });
    expect(w.writes).toHaveLength(2);
    expect(w.store.auditOf(['approval.approved'], { task: r.key })[0]).toMatchObject({ actor: 'anna', data: { solo: true, self: true } });
  });

  it('a spec changed since the proposal is not overwritten', async () => {
    const w = world({ changes: true });
    const p = planSettings({ type: 'skt', listed: w.listed, servers: w.op.servers(), kind: 'TuningPolicy', name: 'api', spec: tp({ mode: 'observe' }) });
    (w.objects.tuningpolicies![0] as { metadata: { generation: number } }).metadata.generation = 4;
    await expect(makeSettingsChange(w.kube, w.op.servers().cluster, p.change!, false)).rejects.toThrow('changed since the change was proposed');
    expect(w.writes).toEqual([]);
  });
});

describe('the API of the dashboards', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  it('GET dashboard and settings with the same sign-in; a proposal with changes off is refused and nothing is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-dapi-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    writeFileSync(join(dir, 'sources.yaml'), ['kernel: skt', 'rules: alert', 'nets: subnet'].map((x) => { const [n, t] = x.split(': '); return `---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: ${n}, workspace: acme }\nspec: { type: ${t}, inCluster: true }\n`; }).join(''));
    const cat = loadCatalogue(dir);
    const store = new SqliteStateStore(':memory:');
    const c = fakeOperatorCluster(operatorObjects(NOW));
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
    const sources = new SourceReader({ store, workspace: 'acme', catalogue: () => cat, kube: c.kube });
    await sources.tick();
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', ['platform-lead']);
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, sources } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown, token: string | null = t) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: await r.json() as Record<string, any> };
    };
    expect((await call('GET', '/api/operators/kernel/dashboard', undefined, null)).status).toBe(401);
    const k = await call('GET', '/api/operators/kernel/dashboard');
    expect(k.status).toBe(200);
    expect(k.json).toMatchObject({ source: 'kernel', type: 'skt', enabled: true, read: { ok: true }, dashboard: { type: 'skt', tiles: { nodes: 3 } } });
    expect((await call('GET', '/api/operators/rules/dashboard')).json.dashboard.tiles.rules).toBe(4);
    expect((await call('GET', '/api/operators/nets/dashboard')).json.dashboard.tiles.subnets).toBe(3);
    expect((await call('GET', '/api/operators/nope/dashboard')).status).toBe(404);
    const s = await call('GET', '/api/operators/kernel/settings');
    expect(s.json.settings).toMatchObject({ changes: { on: false }, objects: [{ kind: 'TuningPolicy', name: 'api' }] });
    const body = { kind: 'TuningPolicy', name: 'api', spec: { ...s.json.settings.objects[0].spec, mode: 'observe' } };
    const plan = await call('POST', '/api/operators/kernel/settings/plan', body);
    expect(plan.json).toMatchObject({ allowed: false, diff: ['spec.mode: "canary" → "observe"'] });
    expect(plan.json.change).toBeUndefined();
    const no = await call('POST', '/api/operators/kernel/settings/propose', body);
    expect(no).toMatchObject({ status: 409, json: { error: expect.stringContaining('changes are off for this cluster') } });
    expect(store.listTasks({ workspace: 'acme' })).toEqual([]);
    expect(store.auditOf(['settings.refused'])).toHaveLength(1);
    expect((await call('POST', '/api/operators/kernel/settings/plan', { kind: 'TuningPolicy', name: 'api', spec: { mode: 'x' } })).status).toBe(400);
    expect(c.writes).toEqual([]);
  });
});
