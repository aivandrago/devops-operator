/**
 * Production health (SPEC §11.6): the environment of every place from what exists (fields, labels, facts, a person's
 * choice), the signals (alerts, silent agents, failing sources, Ward, SKT, failed tasks, probes), the flapping guard,
 * clearing, mutes, and GET /api/prod. Sample data only.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { profileFile } from '@devops-operator/state';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore, type Finding } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, Operator, ProdWatch, ScriptedModel, envOfLabels, normEnv, prodSeverity, prodSignals, resolveEnvs,
  type ProdInputs, type Runner,
} from '../src/index.js';

const T0 = Date.parse('2026-12-21T10:00:00Z');
let id = 0;
const alert = (o: { key?: string; host?: string; labels?: Record<string, string>; severity?: string; state?: string; status?: Finding['status']; source?: string; since?: string }): Finding => ({
  id: ++id, workspace: 'acme', key: o.key ?? `alert:am:${id}`, kind: 'alert', title: 'HighLatency', figure: 4, hours: null, first: T0, last: T0, seen: 1, status: o.status ?? 'open', proposal: '',
  data: { source: o.source ?? 'am', alert: 'HighLatency', severity: o.severity ?? 'critical', state: o.state ?? 'firing', labels: { alertname: 'HighLatency', ...(o.host ? { instance: `${o.host}:9100` } : {}), ...o.labels },
    annotations: { summary: 'p99 over 2 s' }, ...(o.host ? { host: o.host } : {}), since: o.since ?? '2026-12-21T09:55:00Z', fingerprint: `fp${id}` },
});
const ward = (o: { cluster?: string; level?: string; seen?: boolean }): Finding => ({
  id: ++id, workspace: 'acme', key: `source:sec:${o.cluster ?? ''}/sec:w${id}`, kind: 'source', title: `High: Privileged container · Deployment pay/api`, figure: 70, hours: null, first: T0, last: T0, seen: 1, status: 'open', proposal: 'Drop privileged.',
  data: { source: 'sec', ward: `w${id}`, level: o.level ?? 'high', sig: 'WL-001|high', changedAt: T0, ...(o.seen ? { seenAt: T0 + 1 } : {}), ...(o.cluster ? { cluster: o.cluster } : {}) },
});
const inputs = (x: Partial<ProdInputs> = {}): ProdInputs => ({
  servers: [], clusters: [], pools: [], cloud: [], sources: [], services: [], ssh: [], inventories: [], findings: [], tasks: [], facts: [], ...x,
});

describe('environments', () => {
  it('spells environments one way and reads them from labels', () => {
    expect(['prod', 'PRD', 'production', 'live', 'prod-eu'].map(normEnv)).toEqual(['production', 'production', 'production', 'production', 'production']);
    expect(['stage', 'stg', 'staging', 'uat', 'preprod'].map(normEnv)).toEqual(Array(5).fill('staging'));
    expect(normEnv('development')).toBe('dev');
    expect(normEnv('sandbox')).toBe('sandbox');
    expect(normEnv('no spaces please')).toBeUndefined();
    expect(envOfLabels({ environment: 'prod' })).toBe('production');
    expect(envOfLabels({ 'app.kubernetes.io/environment': 'staging' })).toBe('staging');
    expect(envOfLabels({ Env: 'prod' })).toBe('production');
    expect(envOfLabels({ team: 'x' })).toBeUndefined();
  });

  it('reads them from fields, agent labels, alert labels, facts and nodes; a person\'s choice wins; production wins a tie', () => {
    const s = resolveEnvs(inputs({
      servers: [{ name: 'web-1.example.com', aliases: ['web-1'], nodes: [] }, { name: 'db-1', aliases: [], nodes: [] }, { name: 'node-a', aliases: [], nodes: [] }, { name: 'lab', aliases: [], nodes: [] }],
      clusters: [{ name: 'eu', nodes: [{ name: 'node-a', server: 'node-a' }] }, { name: 'stg', nodes: [] }, { name: 'mixed', nodes: [] }],
      cloud: [{ name: 'aws-main', environment: 'prod' }, { name: 'aws-dev', environment: null }],
      sources: [{ name: 'jira', type: 'jira', kind: 'Intake', enabled: true, environment: 'staging' }, { name: 'skt', type: 'skt', kind: 'Source', enabled: true, clusters: ['eu'] }],
      services: [{ name: 'billing', environments: ['prod'], cluster: 'eu' }, { name: 'docs', environments: ['prod', 'staging'] }],
      ssh: [{ name: 'db-1', address: '192.0.2.10', production: true }],
      inventories: [{ cluster: 'stg', clusterEnv: 'staging' }, { cluster: 'mixed', namespaceEnv: { web: 'staging', pay: 'prod' } }],
      findings: [alert({ host: 'web-1', labels: { env: 'production' } })],
      facts: [{ node: 'service:lab', text: 'Environment: staging. It runs the QA stand.' }],
    }), { 'cloud:aws-dev': { env: 'dev', by: 'ann', at: T0, reason: 'sandbox account' } });
    const env = (k: string) => [s.get(k)?.env, s.get(k)?.from];
    expect(env('cloud:aws-main')).toEqual(['production', 'its CloudAccount environment']);
    expect(env('cloud:aws-dev')).toEqual(['dev', 'set by ann']);
    expect(s.get('cloud:aws-dev')!.set).toMatchObject({ reason: 'sandbox account' });
    expect(env('server:db-1')).toEqual(['production', 'ssh host db-1: production']);
    expect(env('server:web-1.example.com')).toEqual(['production', 'alert labels env=production']);
    expect(env('cluster:stg')).toEqual(['staging', 'node labels env=staging']);
    expect(env('cluster:mixed')[0]).toBe('production');   // one production namespace makes it production
    expect(env('cluster:eu')).toEqual(['production', 'runs service billing (production)']);
    expect(env('server:node-a')).toEqual(['production', 'node of cluster eu']);
    expect(env('source:skt')).toEqual(['production', 'reads cluster eu']);
    expect(env('source:jira')[0]).toBe('staging');
    expect(env('service:billing')[0]).toBe('production');
    expect(s.get('service:docs')!.env).toBeUndefined();     // two environments: none picked
    expect(env('server:lab')).toEqual(['staging', 'a knowledge fact']);
  });
});

describe('signals', () => {
  const prodServer = { servers: [{ name: 'web-1', aliases: [], nodes: [], machine: { source: 'skt', node: 'web-1', at: T0 - 600_000, stale: true } }], ssh: [{ name: 'web-1', address: 'web-1', production: true }] };

  it('rules: alerts at warning and up, probes, silent agents, failing sources, new Ward findings, SKT rollbacks, failed tasks', () => {
    const inp = inputs({
      ...prodServer,
      clusters: [{ name: 'eu', agent: { state: 'silent', lastSeen: T0 - 900_000 }, nodes: [] }, { name: 'stg', agent: { state: 'silent' }, nodes: [] }],
      inventories: [{ cluster: 'eu', clusterEnv: 'prod' }, { cluster: 'stg', clusterEnv: 'staging' }],
      sources: [{ name: 'am', type: 'alertmanager', kind: 'Source', enabled: true, ok: true }, { name: 'sec', type: 'ward', kind: 'Source', enabled: true, ok: true },
        { name: 'skt', type: 'skt', kind: 'Source', enabled: true, clusters: ['eu'], ok: false, note: 'forbidden' }],
      findings: [
        alert({ host: 'web-1' }),                                                   // prod by the host
        alert({ labels: { env: 'prod', instance: 'https://shop.example/health' }, severity: 'warning' }),  // a probe
        alert({ labels: { env: 'prod' }, severity: 'info' }),                       // below warning
        alert({ labels: { env: 'dev' } }),                                          // not watched
        alert({ labels: { env: 'prod' }, state: 'resolved' }),                      // not firing
        alert({ labels: { env: 'prod' }, source: 'gone' }),                         // its source is off
        ward({ cluster: 'eu' }), ward({ cluster: 'eu', seen: true }), ward({ cluster: 'eu', level: 'medium' }), ward({ cluster: 'stg' }),
      ],
      tasks: [{ key: 'OPS-1', title: 'restart api', state: 'Failed', env: 'prod', updated: T0 - 3_600_000 }, { key: 'OPS-2', title: 'old', state: 'Failed', env: 'prod', updated: T0 - 30 * 3_600_000 },
        { key: 'OPS-3', title: 'sandbox', state: 'Failed', env: 'sandbox', updated: T0 }],
      machineEvents: () => [{ at: T0 - 60_000, reason: 'RolledBack', message: 'net.core.somaxconn: worse by 4%' }],
    });
    const sig = prodSignals(inp, resolveEnvs(inp), T0);
    const by = (k: string) => sig.filter((s) => s.kind === k).map((s) => `${s.env}|${s.severity}|${s.where}`);
    expect(by('alert')).toEqual(['production|critical|server web-1']);
    expect(by('probe')).toEqual(['production|warning|https://shop.example/health']);
    expect(by('silent').sort()).toEqual(['production|critical|cluster eu', 'production|high|server web-1', 'staging|critical|cluster stg']);
    expect(by('source')).toEqual(['production|high|source skt']);
    expect(by('ward')).toEqual(['production|high|cluster eu', 'staging|high|cluster stg']);
    expect(by('skt')).toEqual(['production|warning|server web-1']);
    expect(by('task')).toEqual(['production|high|task OPS-1']);
    const a = sig.find((s) => s.kind === 'alert')!;
    expect(a).toMatchObject({ link: '#knowledge/node/host/web-1?tab=status', since: Date.parse('2026-12-21T09:55:00Z'), finding: expect.any(Number), source: 'am' });
    expect(prodSeverity('')).toBe('warning');
    expect(prodSeverity('none')).toBeNull();
    expect(prodSeverity('P1')).toBe('critical');
  });

  it('a finding a person muted raises nothing', () => {
    const f = alert({ labels: { env: 'prod' } });
    const inp = inputs({ findings: [f], findingMuted: (x) => x.id === f.id });
    expect(prodSignals(inp, resolveEnvs(inp), T0)).toEqual([]);
  });
});

describe("dop's own embedded store", () => {
  it('the record mode on the store cluster: a late daily backup warns, a bad one is high; a fresh one clears it; an error says the error alone', () => {
    const own = { clusters: [{ name: 'dop', nodes: [] }], inventories: [{ cluster: 'dop', clusterEnv: 'production' }] };
    const why = 'the last successful backup of the store cluster is 30 h old (a daily backup is expected; a warning after 26 h)';
    const old = prodSignals(inputs({ ...own, store: { diffs: 0, cluster: 'dop', backup: { why, level: 'late', lastOkAt: T0 - 30 * 3_600_000 } } }), resolveEnvs(inputs(own)), T0);
    expect(old).toMatchObject([{ id: 'store:backup', kind: 'store', env: 'production', severity: 'warning', where: 'dop itself', link: '#settings/health', since: T0 - 30 * 3_600_000, fp: String(T0 - 30 * 3_600_000) }]);
    expect(old[0]!.title).toBe(`dop's store cluster: ${why}`);
    expect(old[0]!.title).not.toMatch(/kurwa/i);
    // past the bad threshold: high, a new fingerprint (the bell tells again)
    expect(prodSignals(inputs({ ...own, store: { diffs: 0, cluster: 'dop', backup: { why: '52 h old', level: 'bad', lastOkAt: T0 - 52 * 3_600_000 } } }), resolveEnvs(inputs(own)), T0))
      .toMatchObject([{ id: 'store:backup', severity: 'high', fp: `${T0 - 52 * 3_600_000}:bad` }]);
    // none at all
    expect(prodSignals(inputs({ ...own, store: { diffs: 0, cluster: 'dop', backup: { why: 'no backup' } } }), resolveEnvs(inputs(own)), T0)).toMatchObject([{ id: 'store:backup', severity: 'high', fp: 'none:bad' }]);
    // fresh: no backup field, nothing
    expect(prodSignals(inputs({ ...own, store: { diffs: 0, cluster: 'dop' } }), resolveEnvs(inputs(own)), T0)).toEqual([]);
    // the store failing: the error is the one signal
    expect(prodSignals(inputs({ ...own, store: { error: 'x', diffs: 0, cluster: 'dop', backup: { why } } }), resolveEnvs(inputs(own)), T0).map((x) => x.id)).toEqual(['store:error']);
  });

  it('a failure of the store, or a side-by-side read that differed in the last day, is a signal at the environment of its cluster', () => {
    const own = { clusters: [{ name: 'dop', nodes: [] }], inventories: [{ cluster: 'dop', clusterEnv: 'production' }] };
    const err = prodSignals(inputs({ ...own, store: { error: 'the embedded store failed: disk full', diffs: 0, cluster: 'dop' } }), resolveEnvs(inputs(own)), T0);
    expect(err).toMatchObject([{ id: 'store:error', kind: 'store', env: 'production', severity: 'high', link: '#settings/health' }]);
    const diff = prodSignals(inputs({ ...own, store: { diffs: 2, lastDiffAt: T0 - 60_000, cluster: 'dop' } }), resolveEnvs(inputs(own)), T0);
    expect(diff).toMatchObject([{ id: 'store:diffs', kind: 'store', severity: 'warning', fp: '2', title: expect.stringMatching(/2 side-by-side reads differently/) }]);
    // a difference older than a day, or none: quiet
    expect(prodSignals(inputs({ ...own, store: { diffs: 2, lastDiffAt: T0 - 25 * 3_600_000, cluster: 'dop' } }), resolveEnvs(inputs(own)), T0)).toEqual([]);
    expect(prodSignals(inputs({ ...own, store: { diffs: 0, cluster: 'dop' } }), resolveEnvs(inputs(own)), T0)).toEqual([]);
    // a dev cluster is not watched; no cluster at all counts as production
    const dev = { clusters: [{ name: 'dop', nodes: [] }], inventories: [{ cluster: 'dop', clusterEnv: 'dev' }] };
    expect(prodSignals(inputs({ ...dev, store: { error: 'x', diffs: 0, cluster: 'dop' } }), resolveEnvs(inputs(dev)), T0)).toEqual([]);
    expect(prodSignals(inputs({ store: { error: 'x', diffs: 0 } }), resolveEnvs(inputs()), T0)).toHaveLength(1);
  });
});

describe('the watch', () => {
  let now = T0;
  const world = (findings: Finding[] = [], path?: string) => {
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const sources: ProdInputs['sources'] = [{ name: 'am', type: 'alertmanager', kind: 'Source', enabled: true, ok: true }];
    let inp = inputs({ findings, sources });
    const w = new ProdWatch({ store, workspace: 'acme', now: () => now, inputs: () => inp, ...(path ? { path } : {}) });
    return { store, w, set: (f: Finding[]) => { inp = inputs({ findings: f, sources }); } };
  };

  it('raises a signal only on its second check (flapping guard), clears it after two checks without it, audits both and calls the hook', async () => {
    now = T0;
    const f = alert({ labels: { env: 'prod' } });
    const x = world([f]);
    const seen: string[] = [];
    x.w.onChange((c) => seen.push(`${c.kind}:${c.status}`));
    let v = await x.w.get();
    expect(v).toMatchObject({ status: 'grey', count: 0, pending: 1 });
    now += 31_000;
    v = await x.w.get();
    expect(v).toMatchObject({ status: 'red', count: 1, pending: 0, since: now });
    expect(v.problems[0]).toMatchObject({ kind: 'alert', env: 'production', firstSeen: T0, raisedAt: now, finding: f.id });
    // a check sooner than 30 s answers from the last one
    now += 5_000;
    expect(await x.w.get()).toBe(v);
    // one blink: still red
    x.set([]);
    now += 31_000;
    expect((await x.w.get()).status).toBe('red');
    x.set([f]);
    now += 31_000;
    expect((await x.w.get()).status).toBe('red');
    // gone for two checks: clear
    x.set([]);
    now += 31_000; await x.w.get();
    now += 31_000;
    v = await x.w.get();
    expect(v).toMatchObject({ status: 'grey', count: 0, since: now });
    expect(seen).toEqual(['raised:red', 'cleared:grey']);
    expect(x.store.auditOf(['prod.raised', 'prod.cleared']).map((r) => r.kind)).toEqual(['prod.raised', 'prod.cleared']);
  });

  it('a one-check blip never counts; a signal seen for two minutes counts even without a second check', async () => {
    now = T0;
    const f = alert({ labels: { env: 'prod' } });
    const x = world([f]);
    await x.w.get();
    x.set([]);
    now += 31_000;
    expect(await x.w.get()).toMatchObject({ status: 'grey', pending: 0 });
    expect(x.store.auditOf(['prod.raised'])).toEqual([]);
    // checks forced sooner than 30 s apart count once, but two minutes are enough
    x.set([f]);
    now += 1_000; await x.w.get(true);
    now += 10_000; expect((await x.w.get(true)).status).toBe('grey');
    now += 120_000; expect((await x.w.get(true)).status).toBe('red');
  });

  it('staging alone is amber; a mute takes a problem off the bell until its time is up or it changes', async () => {
    now = T0;
    const p = alert({ labels: { env: 'prod' } });
    const s = alert({ labels: { env: 'staging' }, severity: 'warning' });
    const x = world([p, s]);
    await x.w.get(); now += 31_000;
    let v = await x.w.get();
    expect(v).toMatchObject({ status: 'red', count: 1, staging: 1 });
    const pid = v.problems.find((q) => q.env === 'production')!.id;
    await expect(x.w.mute(pid, '', '1h', 'ann')).rejects.toThrow(/reason/);
    await expect(x.w.mute('nope', 'x', '1h', 'ann')).rejects.toThrow(/no production problem/);
    const m = await x.w.mute(pid, 'deploy in progress', '1h', 'ann');
    expect(m.muted).toMatchObject({ by: 'ann', reason: 'deploy in progress', forText: '1 hour', until: now + 3_600_000 });
    v = await x.w.get(true);
    expect(v).toMatchObject({ status: 'amber', count: 0, staging: 1 });
    expect(v.muted.map((q) => q.id)).toEqual([pid]);
    now += 3_600_000;
    expect((await x.w.get(true)).status).toBe('red');
    expect(x.store.auditOf(['prod.unmuted'])[0]!.data).toMatchObject({ why: 'its time is up' });
    // until it changes: the alert's severity moves
    await x.w.mute(pid, 'known', 'changed', 'ann');
    expect((await x.w.get(true)).status).toBe('amber');
    x.set([{ ...p, data: { ...p.data, severity: 'warning' } }, s]);
    expect((await x.w.get(true)).status).toBe('red');
    await x.w.mute(pid, 'known', '4h', 'bob');
    await x.w.unmute(pid, 'bob');
    expect((await x.w.get(true)).status).toBe('red');
  });

  it('keeps environments people set and the first-seen times in its file, and audits the choice', async () => {
    now = T0;
    const dir = mkdtempSync(join(tmpdir(), 'dop-prod-'));
    const path = join(dir, 'prod.json');
    const x = world([alert({ labels: { env: 'prod' } })], path);
    await x.w.get();
    await expect(x.w.setEnv('planet:mars', 'prod', 'ann')).rejects.toThrow(/subject is/);
    await expect(x.w.setEnv('server:web-1', 'no way', 'ann')).rejects.toThrow(/env is a word/);
    expect(await x.w.setEnv('server:web-1', 'prod', 'ann', 'runs the shop')).toEqual({ key: 'server:web-1', env: 'production' });
    expect(x.w.subjects().find((s) => s.key === 'server:web-1')).toMatchObject({ env: 'production', from: 'set by ann', set: { reason: 'runs the shop' } });
    expect(JSON.parse(profileFile(path).read() ?? '{}').overrides['server:web-1']).toMatchObject({ env: 'production', by: 'ann' });
    const again = new ProdWatch({ store: x.store, workspace: 'acme', now: () => now, inputs: () => inputs({ findings: [alert({ labels: { env: 'prod' } })], sources: [{ name: 'am', type: 'alertmanager', kind: 'Source', enabled: true }] }), path });
    now += 31_000;
    const v = await again.get();
    expect(v.problems[0]?.firstSeen ?? null).toBe(null); // a new alert (new key): seen once only
    expect(again.subjects().find((s) => s.key === 'server:web-1')?.env).toBe('production');
    expect((await again.get(true)).production.map((p) => p.key)).toContain('server:web-1');
    await x.w.setEnv('server:web-1', null, 'ann');
    await expect(x.w.setEnv('server:web-1', null, 'ann')).rejects.toThrow(/no environment set by hand/);
    expect(x.store.auditOf(['prod.env']).map((r) => r.data)).toEqual([
      expect.objectContaining({ subject: 'server:web-1', env: 'production', was: null, reason: 'runs the shop' }), expect.objectContaining({ subject: 'server:web-1', env: null, was: 'production' })]);
  });
});

// ------------------------------------------------------------------ the API
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('the API: /api/prod', () => {
  it('reads for anyone signed in; only a person sets environments and mutes; muted problems leave the findings\' muted list alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-prod-api-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    writeFileSync(join(dir, 'prod.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: am, workspace: acme }\nspec: { type: alertmanager, alertmanager: { receive: true } }\n');
    const cat = loadCatalogue(dir);
    let now = T0;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    store.upsertFinding({ workspace: 'acme', kind: 'alert', key: 'alert:am:fp1', title: 'ApiDown', figure: 4, hours: null, proposal: '',
      data: { source: 'am', alert: 'ApiDown', severity: 'critical', state: 'firing', labels: { alertname: 'ApiDown', env: 'production', instance: 'api-1:9100' }, annotations: { summary: 'api is down' }, host: 'api-1', since: '2026-12-21T09:58:00Z', fingerprint: 'fp1' } });
    const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'prod-test' });
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const ann = tokens.add('ann', []);
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, now: () => now, pollMs: 20, prod: { path: join(dir, 'prod.json') } });
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, x: { token?: string; body?: unknown; cookie?: string } = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
      const text = await r.text();
      return { status: r.status, json: (text ? JSON.parse(text) : null) as any };
    };
    const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: ann }) })).headers.get('set-cookie')!.split(';')[0]!;
    expect((await call('GET', '/api/prod')).status).toBe(401);
    expect((await call('GET', '/api/prod', { token: ann })).json).toMatchObject({ status: 'grey', pending: 1 });
    now += 31_000;
    const v = (await call('GET', '/api/prod?subjects=1', { token: ann })).json;
    expect(v).toMatchObject({ status: 'red', count: 1, problems: [{ kind: 'alert', env: 'production', severity: 'critical', title: 'ApiDown: api is down', where: 'server api-1', link: '#knowledge/node/host/api-1?tab=status' }] });
    expect(v.subjects).toEqual(expect.any(Array));
    const pid = v.problems[0].id;
    // a token reads, never changes
    expect((await call('POST', '/api/prod/mute', { token: ann, body: { id: pid, reason: 'x' } })).status).toBe(403);
    expect((await call('POST', '/api/prod/env', { token: ann, body: { subject: 'source:am', env: 'prod' } })).status).toBe(403);
    expect((await call('POST', '/api/prod/mute', { cookie, body: { id: pid, reason: 'x', for: 'forever' } })).status).toBe(400);
    expect((await call('POST', '/api/prod/mute', { cookie, body: { id: pid, reason: 'deploy', for: '1h' } })).json).toMatchObject({ muted: { muted: { by: 'ann', reason: 'deploy' } } });
    expect((await call('GET', '/api/prod', { token: ann })).json).toMatchObject({ status: 'grey', count: 0, muted: [{ id: pid }] });
    expect((await call('GET', '/api/findings?muted=include', { token: ann })).json.muted).toEqual([]);
    expect((await call('POST', '/api/prod/unmute', { cookie, body: { id: pid } })).json).toEqual({ unmuted: true });
    expect((await call('POST', '/api/prod/env', { cookie, body: { subject: 'source:am', env: 'staging', reason: 'test' } })).json).toEqual({ key: 'source:am', env: 'staging' });
    const after = (await call('GET', '/api/prod?subjects=1', { token: ann })).json;
    expect(after.subjects.find((s: { key: string }) => s.key === 'source:am')).toMatchObject({ env: 'staging', from: 'set by ann' });
    expect((await call('PUT', '/api/prod/env', { cookie, body: {} })).status).toBe(405);
  });
});

describe('the API: the bell in the record mode', () => {
  it('the store cluster as the record: a stale backup is a warning in /api/prod, gone once a fresh one is reported', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-prod-rec-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    const cat = loadCatalogue(dir);
    let now = T0;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    let backup: Record<string, unknown> = { ok: true, stale: true, lastOkAt: T0 - 30 * 3_600_000, why: 'the last successful backup of the store cluster is 30 h old (a daily backup is expected; a warning after 26 h)' };
    (store as unknown as { storeHealth: () => unknown }).storeHealth = () => ({ mode: 'record', backend: 'kurwa', open: true, backup });
    const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'prod-test' });
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const ann = tokens.add('ann', []);
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, now: () => now, pollMs: 20, prod: { path: join(dir, 'prod.json') } });
    const { port } = await api.listen(0);
    const get = async () => (await (await fetch(`http://127.0.0.1:${port}/api/prod`, { headers: { Authorization: `Bearer ${ann}` } })).json()) as { count: number; problems: { id: string; severity: string; title: string }[] };
    await get();
    now += 31_000;
    const v = await get();
    expect(v.problems.filter((p) => p.id === 'store:backup')).toMatchObject([{ severity: 'warning', title: expect.stringMatching(/^dop's store cluster: the last successful backup of the store cluster is 30 h old/) }]);
    // a fresh backup: cleared after two checks without it (the bell's usual hold against flapping)
    backup = { ok: true, lastOkAt: now - 60_000 };
    now += 31_000;
    await get();
    now += 31_000;
    expect((await get()).problems.filter((p) => p.id === 'store:backup')).toEqual([]);
    // started without one on purpose (DOP_STORE_RECORD_NO_BACKUP=accept) and still none: high
    backup = { ok: true, accepted: true, why: 'the store cluster reports no successful backup (clusterStatus().lastBackup)' };
    now += 31_000;
    await get();
    now += 31_000;
    expect((await get()).problems.filter((p) => p.id === 'store:backup')).toMatchObject([{ severity: 'high' }]);
  });
});
