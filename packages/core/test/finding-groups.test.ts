/**
 * Findings by problem (Inbox → Findings, Inbox → Needs you): one group per rule, its hosts, clusters, 14 days of new
 * findings, this week against the week before; the Inbox's ranking; GET /api/findings/groups. Sample data only.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type Finding } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, FindingMutes, Operator, ScriptedModel, findingGroups, findingRule, inboxRank, type Runner } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const D = 86_400_000;
const NOW = 100 * D;
let id = 0;
type F = Pick<Finding, 'id' | 'kind' | 'key' | 'title' | 'data' | 'figure' | 'hours' | 'first' | 'last'>;
const ward = (check: string, label: string, node: string, cluster: string, age: number, level = 'high'): F => ({ id: ++id, kind: 'source', key: `source:sec:${cluster}/${check}:${node}`, figure: 50, hours: null,
  title: `${level === 'high' ? 'High' : 'Medium'}: ${label} · Node ${node} in cluster ${cluster}`, first: NOW - age * D, last: NOW - 3_600_000,
  data: { source: 'sec', checkID: check, level, severity: level === 'high' ? 'high' : 'medium', subject: `Node ${node}`, node, cluster } });
const alert = (name: string, host: string, cluster: string, age: number, figure = 2): F => ({ id: ++id, kind: 'alert', key: `alert:prom:${name}:${host}`, title: `${name} on ${host}`, figure, hours: null,
  first: NOW - age * D, last: NOW - 60_000, data: { source: 'prom', alert: name, host, state: 'firing', labels: { cluster } } });
const saving = (target: string, cluster: string, age: number): F => ({ id: ++id, kind: 'source', key: `source:cost:${cluster}/monthly:saving:right-size:${target}`, title: `Right-size ${target}: 40 EUR a month`, figure: 40, hours: null,
  first: NOW - age * D, last: NOW, data: { source: 'cost', by: 'finops', saving: 'right-size', target, cluster, severity: 'low' } });

describe('findingRule', () => {
  it('one rule per Ward check, alert name and saving kind; anything else is a problem of its own', () => {
    expect(findingRule(ward('WD-001', 'Privileged container', 'n1', 'eu'))).toEqual({ key: 'ward:WD-001', label: 'Privileged container', src: 'ward' });
    expect(findingRule(alert('DiskFilling', 'web-1', 'eu', 0))).toEqual({ key: 'am:DiskFilling', label: 'DiskFilling', src: 'alertmanager' });
    expect(findingRule(saving('shop/Deployment/api', 'eu', 0))).toEqual({ key: 'fo:right-size', label: 'Requests far above usage', src: 'finops' });
    expect(findingRule({ kind: 'bottleneck', key: 'approval-wait', title: 'Approvals wait 9 h', data: {} })).toEqual({ key: 'f:approval-wait', label: 'Approvals wait 9 h', src: 'devops' });
    expect(findingRule({ kind: 'source', key: 'source:k:gap', title: 'Alert gap', data: { source: 'k' } }, (s) => (s === 'k' ? 'alert' : undefined)).src).toBe('alert');
  });
});

describe('findingGroups', () => {
  it('counts hosts, clusters, new a day for 14 days and this week against the last; most hosts first', () => {
    const fs = [
      ward('WD-001', 'Privileged container', 'n1', 'eu', 1), ward('WD-001', 'Privileged container', 'n2', 'eu', 2), ward('WD-001', 'Privileged container', 'n3', 'us', 10),
      alert('DiskFilling', 'web-1', 'eu', 0.2, 4), alert('DiskFilling', 'web-1', 'eu', 0.5, 4),
      saving('a', 'eu', 20),
    ];
    const g = findingGroups(fs, { now: NOW, envOf: (h) => (h === 'n3' ? 'staging' : 'production') });
    expect(g).toMatchObject({ total: 6, new24: 2, hosts: 5, clusters: 2 });
    expect(g.rules.map((r) => [r.key, r.hostN, r.clusters, r.n, r.sev])).toEqual([['ward:WD-001', 3, 2, 3, 3], ['am:DiskFilling', 1, 1, 2, 3], ['fo:right-size', 1, 1, 1, 1]]);
    const w = g.rules[0]!;
    expect(w.days).toHaveLength(14);
    expect(w.days[13 - 1]).toBe(1);
    expect(w.days[13 - 10]).toBe(1);
    expect([w.wk, w.prev]).toEqual([2, 1]);
    expect(w.hosts.map((x) => [x.host, x.env])).toEqual([['n1', 'production'], ['n2', 'production'], ['n3', 'staging']]);
    expect(w.ids).toBeUndefined();
    // a saving 20 days old is outside the 14 days: no new day, not in a week
    expect(g.rules[2]!.days.every((x) => x === 0)).toBe(true);
    // the top hosts are cut; 'all' lists every host and the finding ids
    expect(findingGroups(fs, { now: NOW, hosts: 1 }).rules[0]!.hosts).toHaveLength(1);
    expect(findingGroups(fs, { now: NOW, hosts: 0 }).rules[0]!.hosts).toHaveLength(0);
    const all = findingGroups(fs, { now: NOW, hosts: 'all' }).rules[0]!;
    expect(all.hosts).toHaveLength(3);
    expect(all.ids).toEqual(fs.slice(0, 3).map((f) => f.id));
    expect(all.hosts.map((x) => x.ids)).toEqual(fs.slice(0, 3).map((f) => [f.id]));
  });

  it('the Inbox ranks the most severe first, then the most rising, then the most hosts', () => {
    const fs = [
      ...['a', 'b', 'c', 'd'].map((h) => saving(h, 'eu', 1)),   // low, rising by 4
      ...['a', 'b'].map((h) => ward('WD-002', 'Runs as root', h, 'eu', 12, 'medium')),   // medium, falling
      ward('WD-001', 'Privileged container', 'x', 'eu', 12),   // high, falling
      ...['p', 'q'].map((h) => alert('NodeDown', h, 'eu', 1, 4)),   // high, rising by 2
    ];
    const r = findingGroups(fs, { now: NOW }).rules.sort(inboxRank).map((x) => x.key);
    expect(r).toEqual(['am:NodeDown', 'ward:WD-001', 'ward:WD-002', 'fo:right-size']);
  });

  it('10,000 findings group in well under a second', () => {
    const fs = Array.from({ length: 10_000 }, (_, i) => (i % 3 ? ward(`WD-${i % 40}`, `Check ${i % 40}`, `n${i % 300}`, `c${i % 20}`, i % 14) : alert(`Alert${i % 16}`, `n${i % 300}`, `c${i % 20}`, i % 14)));
    const t = performance.now();
    const g = findingGroups(fs, { now: NOW, hosts: 'all' });
    const ms = performance.now() - t;
    expect(g.total).toBe(10_000);
    expect(g.rules.length).toBe(56);
    expect(ms).toBeLessThan(1000);
    // what the Inbox reads instead of every finding
    const small = JSON.stringify(findingGroups(fs, { now: NOW, hosts: 0 })).length;
    process.stdout.write(`\nfinding groups: 10,000 findings grouped in ${ms.toFixed(0)} ms; findings ${(JSON.stringify(fs).length / 1e6).toFixed(1)} MB, groups ${(small / 1e3).toFixed(0)} kB\n`);
    expect(small).toBeLessThan(40_000);
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('GET /api/findings/groups', () => {
  it('groups the open findings that are not muted; hosts, order=inbox and limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-fg-'));
    const store = memState();
    const cat = loadCatalogue(EXAMPLES);
    const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'fg-test' });
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const ann = tokens.add('ann', ['platform-lead']);
    const put = (f: F) => store.upsertFinding({ workspace: 'acme', kind: f.kind, key: f.key, title: f.title, figure: f.figure, hours: f.hours, data: f.data, proposal: 'x' }).finding;
    for (const h of ['web-1', 'web-2', 'web-3']) put(alert('DiskFilling', h, 'eu', 0, 4));
    put(ward('WD-001', 'Privileged container', 'n1', 'eu', 0));
    const muted = put(ward('WD-001', 'Privileged container', 'n2', 'eu', 0));
    put(saving('a', 'eu', 0));
    new FindingMutes({ store, workspace: 'acme', now: Date.now }).mute(muted, 'known', 'forever', 'ann');
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, pollMs: 20 });
    const { port } = await api.listen(0);
    const get = async (q: string) => { const r = await fetch(`http://127.0.0.1:${port}/api/findings/groups${q}`, { headers: { Authorization: `Bearer ${ann}` } }); return { status: r.status, json: await r.json() as any }; };
    const a = await get('');
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({ total: 5, problems: 3, hosts: 5 });
    expect(a.json.rules.map((r: any) => [r.key, r.hostN, r.hosts.length])).toEqual([['am:DiskFilling', 3, 3], ['ward:WD-001', 1, 1], ['fo:right-size', 1, 1]]);
    expect(a.json.rules[0].new24).toBe(3);
    const ib = await get('?hosts=0&order=inbox&limit=2');
    expect(ib.json.problems).toBe(3);
    expect(ib.json.rules.map((r: any) => r.key)).toEqual(['am:DiskFilling', 'ward:WD-001']);
    expect(ib.json.rules[0].hosts).toEqual([]);
    expect((await get('?hosts=all')).json.rules[0].ids).toHaveLength(3);
    expect((await get('?hosts=many')).status).toBe(400);
    expect((await get('?limit=-1')).status).toBe(400);
  });
});
