import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Finding } from '@devops-operator/state';
import { alertFinding, alertPoints, fleetAddresses, fleetClusters, fleetServers, hostIndex, hostKey, parseAlerts, parseMachineReport, type FleetSourceIn, type Machine, type MapPoint } from '../src/index.js';

const NOW = Date.parse('2026-12-18T10:00:00Z');
const alerts = parseAlerts(JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/alertmanager-alerts.json'), 'utf8'))).filter((a) => a.labels.alertname !== 'Watchdog');

let id = 0;
function finding(kind: Finding['kind'], key: string, title: string, data: Record<string, unknown>, status: Finding['status'] = 'open'): Finding {
  return { id: ++id, workspace: 'acme', key, kind, title, figure: 1, data, proposal: '', hours: null, first: NOW, last: NOW, seen: 1, status };
}
const alertFindings = (source: string) => alerts.map((a) => { const f = alertFinding(source, a); return finding('alert', `alert:${source}:${f.key}`, f.title, f.data); });
function machine(o: Record<string, unknown>): Machine {
  const { machine: m } = parseMachineReport({ format: 1, mode: 'auto', improvement: 0, ...o });
  return { ...m, at: NOW - 30_000 };
}
const node = (name: string, state: MapPoint['state'] = 'ok'): MapPoint => ({ id: `skt:node:${name}`, name, cluster: 'own', clusterLabel: 'This cluster (where devops-operator runs)', kind: 'node', operator: 'skt', state, facts: [['Kernel', '6.8.0']] });

describe('host names', () => {
  it('drops the port, the brackets, the trailing dot and the case', () => {
    expect(hostKey('Node-A:9100')).toBe('node-a');
    expect(hostKey('[fd00::1]:9100')).toBe('fd00::1');
    expect(hostKey('db-1.example.com.')).toBe('db-1.example.com');
    expect(hostKey('10.0.0.5:9100')).toBe('10.0.0.5');
  });
  it('a short name is the one FQDN that starts with it; two FQDNs keep it apart; an address stays whole', () => {
    const k = hostIndex(['node-a.example.com', 'node-a', 'web-1.a.example', 'web-1.b.example', 'web-1', '10.0.0.5', '10']);
    expect(k('NODE-A:9100')).toBe('node-a.example.com');
    expect(k('web-1')).toBe('web-1');
    expect(k('web-1.a.example')).toBe('web-1.a.example');
    expect(k('10')).toBe('10');
  });
});

describe('servers: one per host, from every source', () => {
  it('joins the report of a machine, the alerts by host and instance label, and the findings that name it', () => {
    const sources: FleetSourceIn[] = [
      { name: 'skt', type: 'skt', enabled: true, state: { ok: true, at: NOW, objects: 0, findings: 1, points: [node('node-b')],
        machines: [machine({ node: 'node-a.example.com', improvement: 42, held: [{ key: 'net.core.somaxconn', value: '8192', original: '4096', phase: 'kept', gain: 42 }] }), machine({ node: 'web-1', symptoms: [{ detector: 'block-queue', device: 'vda' }], mode: 'observe' })] } },
      { name: 'prom', type: 'alertmanager', enabled: true, state: { ok: true, at: NOW, objects: 2, findings: 2, points: alertPoints('prom', alerts, new Map(), NOW) } },
    ];
    const findings = [...alertFindings('prom'),
      finding('source', 'source:skt:web-1:symptoms', 'Kernel limits hold back web-1: block-queue on vda', { machine: 'web-1', source: 'skt' }),
      finding('source', 'source:skt:node-a.example.com:kept', 'SKT made node-a.example.com better', { machine: 'node-a.example.com', source: 'skt' }),
      finding('bottleneck', 'approval-wait', 'Approvals wait 4.2 h', { tasks: ['PLAT-1'] })];
    const s = fleetServers(sources, findings);
    expect(s.map((x) => [x.name, x.status])).toEqual([['node-b', 'fault'], ['node-a.example.com', 'attention'], ['web-1', 'attention']]);
    const a = s.find((x) => x.name === 'node-a.example.com')!;
    expect(a.aliases).toEqual(['node-a']);                               // the host label of the alert, a short name
    expect(a.machine).toMatchObject({ source: 'skt', improvement: 42, held: [{ key: 'net.core.somaxconn', original: '4096', value: '8192', gain: 42 }] });
    expect(a.alerts).toMatchObject([{ source: 'prom', alert: 'DiskWillFillIn24h', severity: 'warning', labels: { mountpoint: '/var' } }]);
    expect(a.alertSources).toEqual([{ source: 'prom', state: 'symptom' }]);
    expect(a.findings.map((f) => f.key)).toEqual(['source:skt:node-a.example.com:kept']);
    expect(a.why).toEqual(['1 alert firing']);                            // good news is no reason to look
    expect(a.sources).toEqual(['prom', 'skt']);
    const b = s.find((x) => x.name === 'node-b')!;                        // only an instance label (node-b:9100)
    expect(b.alerts[0]).toMatchObject({ alert: 'NodeDown', severity: 'critical', runbook: 'https://runbooks.example.com/node-down' });
    expect(b.nodes).toEqual([{ cluster: 'This cluster (where devops-operator runs)', source: 'skt', state: 'ok' }]);
    expect(b.why).toEqual(['1 critical alert']);
    expect(s.find((x) => x.name === 'web-1')!.why).toEqual(['now: block-queue on vda', '1 finding']);
    expect(JSON.stringify(s)).not.toContain('approval-wait');               // a finding that names no host
  });

  it('a source that is off adds nothing; a resolved alert is not firing; a silent machine is said', () => {
    const findings = alertFindings('prom');
    findings[1]!.data = { ...findings[1]!.data, state: 'resolved' };
    const s = fleetServers([
      { name: 'prom', type: 'alertmanager', enabled: true },
      { name: 'skt', type: 'skt', enabled: false, state: { ok: true, at: NOW, objects: 0, findings: 0, machines: [machine({ node: 'db-1' })] } },
      { name: 'skt2', type: 'skt', enabled: true, state: { ok: true, at: NOW, objects: 0, findings: 0, machines: [{ ...machine({ node: 'db-2' }), stale: true }] } },
    ], [...findings, finding('source', 'source:skt2:db-2:silent', 'db-2 has sent no SKT report', { machine: 'db-2', source: 'skt2' })]);
    expect(s.map((x) => [x.name, x.status, x.why])).toEqual([['node-a', 'attention', ['1 alert firing']], ['db-2', 'silent', ['no report from skt-agent']]]);
    expect(fleetServers([{ name: 'prom', type: 'alertmanager', enabled: false }], alertFindings('prom'))).toEqual([]);
  });
});

describe('sites and addresses', () => {
  it('a check that names a URL is an address, not a server', () => {
    const cert = alertFinding('prom', { fingerprint: 'c1', labels: { alertname: 'CertificateExpires', instance: 'https://shop.example.com/', severity: 'warning', job: 'blackbox' }, annotations: { summary: 'TLS certificate expires in 17 days' }, startsAt: '2026-12-18T09:00:00Z', status: { state: 'active' } } as never);
    const f = finding('alert', `alert:prom:${cert.key}`, cert.title, cert.data);
    const src = [{ name: 'prom', type: 'alertmanager', enabled: true }] as FleetSourceIn[];
    expect(fleetServers(src, [...alertFindings('prom'), f]).map((x) => x.name)).not.toContain('https://shop.example.com/');
    const a = fleetAddresses(src, [...alertFindings('prom'), f]);
    expect(a.map((x) => [x.address, x.alerts.map((y) => y.alert)])).toEqual([['https://shop.example.com/', ['CertificateExpires']]]);
    expect(a[0]!.alerts[0]!.summary).toContain('17 days');
    expect(fleetAddresses([{ name: 'prom', type: 'alertmanager', enabled: false }], [f])).toEqual([]);
  });
});

describe('clusters', () => {
  it('the own cluster with its nodes and operators, a cluster not read in grey, the hosts of its alerts', () => {
    const sources: FleetSourceIn[] = [
      { name: 'skt', type: 'skt', enabled: true, inCluster: true, clusters: ['eks-staging'], state: { ok: true, at: NOW, objects: 3, findings: 0,
        points: [node('node-a'), node('node-b', 'error'), { id: 'skt:cluster:eks-staging', name: 'eks-staging', cluster: 'unread:eks-staging', clusterLabel: 'Cluster eks-staging', kind: 'cluster', operator: 'skt', state: 'unread', facts: [['Why it is grey', 'not read yet']] }] } },
      { name: 'alerts', type: 'alert', enabled: true, inCluster: true, state: { ok: true, at: NOW, objects: 1, findings: 0, points: [{ id: 'alerts:scope:main', name: 'main', cluster: 'own', clusterLabel: 'x', kind: 'scope', operator: 'alert', state: 'ok', facts: [] }] } },
      { name: 'subnet', type: 'subnet', enabled: true, inCluster: true },
      { name: 'off', type: 'skt', enabled: false, clusters: ['prod'] },
    ];
    const prom = alerts.map((a) => ({ ...a, labels: { ...a.labels, cluster: 'eks-staging' } }));
    const servers = fleetServers([...sources, { name: 'prom', type: 'alertmanager', enabled: true, state: { ok: true, at: NOW, objects: 2, findings: 2, points: alertPoints('prom', prom, new Map(), NOW) } }], []);
    const c = fleetClusters(sources, servers);
    expect(c.map((x) => [x.name, x.state, x.read])).toEqual([['own', 'fault', true], ['eks-staging', 'unread', false]]);
    expect(c[0]!.operators).toEqual([{ source: 'skt', type: 'skt', read: true }, { source: 'alerts', type: 'alert', read: true }, { source: 'subnet', type: 'subnet', read: false, note: 'not read yet' }]);
    expect(c[0]!.nodes.map((n) => [n.name, n.state, n.server])).toEqual([['node-a', 'ok', 'node-a'], ['node-b', 'error', 'node-b']]);
    expect(c[0]!.scopes.map((x) => x.name)).toEqual(['main']);
    expect(c[1]).toMatchObject({ why: 'not read yet', hosts: ['node-a', 'node-b'], operators: [{ source: 'skt', read: false }] });
  });
});
