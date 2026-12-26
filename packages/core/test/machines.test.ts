import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, SourceReader, parseMachineReport } from '../src/index.js';

const src = (more = '') => `---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: servers, workspace: acme }\nspec: { type: skt, machines: true${more} }\n`;
function cat(doc = src()) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-mach-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'machines.yaml'), doc);
  const c = loadCatalogue(dir);
  expect(c.invalid.filter((e) => e.kind === 'Source')).toEqual([]);
  return c;
}
const report = (o: Record<string, unknown> = {}) => ({
  format: 1, node: 'web-1', agentVersion: 'abc123', kernel: '6.8.0', mode: 'auto', disabled: false, improvement: 99.15,
  held: [{ key: 'net.core.somaxconn', value: '8192', original: '4096', phase: 'kept', gain: 99.2 }],
  results: [{ key: 'block/vda/queue/scheduler', outcome: 'rolled back', gain: 2.8 }, { key: 'net.core.somaxconn', outcome: 'kept', gain: 99.2 }],
  symptoms: [{ detector: 'block-queue', device: 'vda' }],
  suggested: [{ key: 'vm.dirty_bytes', from: '20%', to: '268435456', reason: 'writeback stalls' }],
  lastChange: '2026-12-17T21:29:16Z',
  events: [{ at: '2026-12-17T21:26:06Z', reason: 'Applied', message: 'net.core.somaxconn: 4096 → 8192' }, { at: '2026-12-17T21:29:16Z', reason: 'Kept', message: 'net.core.somaxconn = 8192' }],
  secret: 'never stored', ...o,
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world(doc?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-mapi-'));
  let now = Date.parse('2026-12-17T21:30:00Z');
  const store = new SqliteStateStore(':memory:', { now: () => now });
  const catalogue = cat(doc);
  const op = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }), costUsd: 0 }), workspace: 'acme', runner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }), owner: 't' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const person = tokens.add('platform-lead');
  const machineTokens = new ApiTokens(join(dir, 'machine-tokens.json'));
  const web1 = machineTokens.add('servers.web-1', ['source:servers', 'node:web-1']);
  const sources = new SourceReader({ store, workspace: 'acme', catalogue: () => catalogue, now: () => now });
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, machineTokens, sources, now: () => now } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  const send = async (token: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/skt/report`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() as Record<string, unknown> };
  };
  return { store, sources, person, web1, machineTokens, send, later: (ms: number) => { now += ms; }, port };
}

describe('skt-agent reports of plain machines', () => {
  it('keeps only what it knows of a report', () => {
    const { machine, events } = parseMachineReport(report());
    expect(machine).toEqual({ node: 'web-1', mode: 'auto', improvement: 99.2, disabled: false, version: 'abc123', kernel: '6.8.0',
      held: [{ key: 'net.core.somaxconn', value: '8192', original: '4096', phase: 'kept', gain: 99 }], rolledBack: [{ key: 'block/vda/queue/scheduler', gain: 3 }],
      symptoms: [{ detector: 'block-queue', device: 'vda' }], suggested: [{ key: 'vm.dirty_bytes', from: '20%', to: '268435456', reason: 'writeback stalls' }], lastChange: Date.parse('2026-12-17T21:29:16Z') });
    expect(JSON.stringify(machine)).not.toContain('never stored');
    expect(events).toHaveLength(2);
    expect(() => parseMachineReport(report({ format: 2 }))).toThrow('format');
    expect(() => parseMachineReport(report({ node: '../x' }))).toThrow('node');
  });

  it('takes a report with the machine token only, for its own machine, and keeps the history', async () => {
    const w = await world();
    expect((await w.send(w.person, report())).status).toBe(401);          // a person's token sends no reports
    expect((await w.send('dop_wrong', report())).status).toBe(401);
    expect((await w.send(w.web1, report({ node: 'db-1' }))).status).toBe(403);
    w.later(30_000);
    expect(await w.send(w.web1, report())).toEqual({ status: 200, json: { ok: true } });
    expect((await w.send(w.web1, report())).status).toBe(429);           // one in 20 seconds
    w.later(60_000);
    expect((await w.send(w.web1, report({ improvement: 50 }))).status).toBe(200);
    const h = w.store.machineHistory('acme', 'servers', 'web-1', 0);
    expect(h.events.map((e) => e.reason)).toEqual(['Kept', 'Applied']);  // the same events sent again are kept once
    expect(h.gauge).toEqual([{ at: Date.parse('2026-12-17T21:30:00Z'), improvement: 50 }]);
    expect(w.store.auditOf(['machine.report'])).toHaveLength(1);       // only new events wake the Fleet
  });

  it('a source that is off, or not for machines, takes no reports', async () => {
    const off = await world(src(', enabled: false'));
    off.later(30_000);
    expect((await off.send(off.web1, report())).status).toBe(409);
    await api!.close(); api = undefined;
    const cluster = await world(`---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: servers, workspace: acme }\nspec: { type: skt, inCluster: true }\n`);
    cluster.later(30_000);
    expect((await cluster.send(cluster.web1, report())).status).toBe(404);
  });

  it('turns reports into findings and a Fleet card; a silent machine is said', async () => {
    const w = await world();
    w.later(30_000);
    await w.send(w.web1, report({ mode: 'observe', held: [] }));
    await w.sources.tick();
    const st = w.sources.state('servers')!;
    expect(st).toMatchObject({ ok: true, findings: 1 });
    expect(st.machines![0]).toMatchObject({ node: 'web-1', improvement: 99.2, suggested: [{ key: 'vm.dirty_bytes' }] });
    const open = () => w.store.listFindings({ workspace: 'acme', status: 'open' }).map((f) => f.title).sort();
    expect(open()).toEqual(['Kernel limits hold back web-1: block-queue on vda']);
    w.later(30_000);
    await w.send(w.web1, report());
    w.later(60_000); await w.sources.tick();
    expect(open()).toEqual(['SKT made web-1 better: net.core.somaxconn (+99%)']);
    w.later(4 * 60_000); await w.sources.tick();
    expect(open()).toEqual(['SKT made web-1 better: net.core.somaxconn (+99%)', 'web-1 has sent no SKT report since 2026-12-17 21:31 UTC']);
    expect(w.sources.state('servers')!.machines![0]!.stale).toBe(true);
  });

  it('says so when no machine has reported yet', async () => {
    const w = await world();
    await w.sources.tick();
    expect(w.sources.state('servers')!.note).toContain('no machine has reported yet');
  });

  it('Fleet by place: GET /api/fleet/servers joins the machine by host name, a server page has its history; the same sign-in as the rest', async () => {
    const w = await world();
    w.later(30_000);
    await w.send(w.web1, report());
    await w.sources.tick();
    const get = async (path: string, token: string | null = w.person) => {
      const r = await fetch(`http://127.0.0.1:${w.port}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      return { status: r.status, json: await r.json() as Record<string, any> };
    };
    expect((await get('/api/fleet/servers', null)).status).toBe(401);
    expect((await get('/api/fleet/servers', w.web1)).status).toBe(401);       // a machine token reads nothing
    const list = await get('/api/fleet/servers');
    expect(list.json.servers).toMatchObject([{ name: 'web-1', status: 'attention', machine: { source: 'servers', improvement: 99.2 }, sources: ['servers'] }]);
    const one = await get('/api/fleet/servers/WEB-1%3A9100');
    expect(one.status).toBe(200);
    expect(one.json.server.name).toBe('web-1');
    expect(one.json.history.events.map((e: { reason: string }) => e.reason)).toEqual(['Kept', 'Applied']);
    expect((await get('/api/fleet/servers/db-9')).status).toBe(404);
    // plain machines are no cluster; the example sources name one they cannot read
    expect((await get('/api/fleet/clusters')).json.clusters.map((c: { name: string; state: string }) => [c.name, c.state])).toEqual([['eks-staging', 'unread']]);
  });

  it('a stored report without some lists (an older core wrote it) still gives the dashboard, the settings and the Fleet', async () => {
    const w = await world();
    // as an older version stored it: no rolledBack, no symptoms or suggested, a held entry without its fields
    w.store.putMachineReport({ workspace: 'acme', source: 'servers', node: 'old-1', improvement: 12, events: [],
      report: { node: 'old-1', mode: 'auto', improvement: 12, disabled: false, held: [{ key: 'net.core.somaxconn', phase: 'kept', gain: 12 }, 'junk'] } });
    w.store.putMachineReport({ workspace: 'acme', source: 'servers', node: 'old-2', improvement: 0, events: [], report: {} });
    await w.sources.tick();
    const get = async (path: string) => {
      const r = await fetch(`http://127.0.0.1:${w.port}${path}`, { headers: { Authorization: `Bearer ${w.person}` } });
      return { status: r.status, json: await r.json() as Record<string, any> };
    };
    const d = await get('/api/operators/servers/dashboard');
    expect(d.status).toBe(200);
    expect(d.json.dashboard.tiles).toMatchObject({ machines: 2, improved: 1, rolledBack: 0 });
    expect(d.json.dashboard.nodes.map((n: { name: string; kind: string }) => [n.name, n.kind])).toEqual([['old-1', 'machine'], ['old-2', 'machine']]);
    expect(d.json.dashboard.nodes[1]).toMatchObject({ mode: 'unknown', applied: [], recommendations: [], rejected: [], symptoms: [] });
    expect((await get('/api/operators/servers/settings')).status).toBe(200);
    expect((await get('/api/fleet/servers')).status).toBe(200);
    expect((await get('/api/fleet')).status).not.toBe(500);
  });
});
