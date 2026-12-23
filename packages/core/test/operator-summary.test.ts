/**
 * The Operators tiles' summary (GET /api/operators/summary): health, version against the release dop knows, the
 * controller and its pods and events seen through a DOP Cluster Agent, objects with their status, events per hour,
 * findings as events, and CPU/memory left null with the reason (never a guess). Sample data only.
 */
import { describe, expect, it } from 'vitest';
import { imageTag, newer, operatorSummary, RESOURCE_WHY, type SummaryInput } from '../src/operator-summary.js';

const now = Date.parse('2026-12-22T12:00:00Z');
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const H = 3_600_000;

const ward: SummaryInput = {
  source: 'ward-sec', type: 'ward', enabled: true, inCluster: true, clusters: ['workers'],
  state: { ok: true, at: now - 120_000, objects: 3, findings: 2 },
  objects: [
    { at: now - 120_000, lists: { securityreports: [{ metadata: { name: 'cluster' }, status: { conditions: [{ type: 'Ready', status: 'True', reason: 'Scanned' }] } }], securityfindings: [{ metadata: { name: 'f1' }, status: {} }] } },
    { cluster: 'workers', at: now - 60_000, lists: { securityreports: [{ metadata: { name: 'cluster' }, status: { conditions: [{ type: 'Ready', status: 'False', reason: 'ScanFailed', message: 'timeout' }] } }], securityfindings: [] } },
  ],
  remote: [{ cluster: 'workers', ok: true, at: now - 60_000 }],
};
const agents = [
  { cluster: 'main', connected: true, inventory: { at: now, hash: 'x', nodes: [], namespaces: [], services: [], ingresses: [], pods: {}, notReady: [],
    workloads: [{ kind: 'Deployment', namespace: 'ward-system', name: 'ward-operator', ready: 1, desired: 1, images: ['registry.example.com/ward-operator:v0.0.9@sha256:abc'] }, { kind: 'Deployment', namespace: 'shop', name: 'api', ready: 2, desired: 2, images: ['shop/api:1'] }] },
    events: [
      { uid: 'e1', at: iso(30 * 60_000), type: 'Warning', reason: 'BackOff', kind: 'Pod', namespace: 'ward-system', name: 'ward-operator-7f9c-abcde', message: 'Back-off restarting failed container' },
      { uid: 'e2', at: iso(5 * H), type: 'Normal', reason: 'Scanned', kind: 'SecurityReport', name: 'cluster', message: 'score 68' },
      { uid: 'e3', at: iso(2 * H), type: 'Warning', reason: 'OOMKilled', kind: 'Pod', namespace: 'shop', name: 'api-1', message: 'not ours' },
      { uid: 'e4', at: iso(30 * H), type: 'Normal', reason: 'Old', kind: 'Pod', namespace: 'ward-system', name: 'ward-operator-1', message: 'older than a day' },
    ] },
  { cluster: 'workers', connected: true, inventory: { at: now, hash: 'y', nodes: [], namespaces: [], services: [], ingresses: [], pods: {},
    workloads: [{ kind: 'Deployment', namespace: 'ward-system', name: 'ward-operator', ready: 0, desired: 1, images: ['ward-operator:v0.0.9'] }],
    notReady: [{ namespace: 'ward-system', name: 'ward-operator-5d-xyz', phase: 'Running', reason: 'CrashLoopBackOff', restarts: 7 }] }, events: [] },
];
const findings = [
  { id: 7, title: 'Privileged container in shop/api', status: 'open', first: now - 3 * H, last: now - 60_000, data: { source: 'ward-sec', severity: 'critical', cluster: 'main' } },
  { id: 8, title: 'Other source', status: 'open', first: now - H, last: now, data: { source: 'other' } },
];

describe('operatorSummary', () => {
  it('health, version and update, clusters with controllers, objects, events per hour, resources null', () => {
    const [s] = operatorSummary([ward], agents, findings, 'main', now);
    expect(s!.title).toBe('Ward Operator');
    expect(s!.version).toBe('v0.0.9');
    expect(s!.latest).toBe('0.1.0');
    expect(s!.update).toBe(true);
    expect(s!.clusters.map((c) => [c.name, c.own, c.controller, c.crs])).toEqual([['main', true, 'ready', 2], ['workers', false, 'notready', 1]]);
    expect(s!.health).toBe('bad');
    expect(s!.why).toContain('controller not ready in workers');
    expect(s!.controller.pods).toEqual([expect.objectContaining({ cluster: 'workers', restarts: 7, reason: 'CrashLoopBackOff' })]);
    expect(s!.controller.restarts).toBe(7);
    expect(s!.crs.total).toBe(3);
    expect(s!.crs.list[0]).toMatchObject({ kind: 'securityreport', cluster: 'workers', state: 'bad' });
    expect(s!.crs.list[0]!.text).toContain('ScanFailed');
    // the operator's events (not shop's, not older than a day) and its finding, newest first
    expect(s!.events.map((e) => e.reason)).toEqual(['BackOff', 'Finding · critical', 'Scanned', 'Old']);
    expect(s!.events24h).toBe(3);
    expect(s!.warnings24h).toBe(2);
    expect(s!.perHour).toHaveLength(24);
    expect(s!.perHour[23]).toBe(1);
    expect(s!.perHour.reduce((a, b) => a + b, 0)).toBe(3);
    expect(s!.alerts).toEqual({ firing: null, open: 1 });
    expect(s!.resources).toEqual({ cpu: null, memory: null, why: RESOURCE_WHY });
    expect(s!.page).toBe('#op/ward/ward-sec');
    expect(s!.docs).toMatch(/^https:\/\/.+ward-operator/);
    expect(s!.lastAt).toBe(now - 60_000);
  });

  it('off, not read yet, an Alertmanager, a failed read; no agent: no version, no controller', () => {
    const out = operatorSummary([
      { source: 'off-one', type: 'finops', enabled: false, objects: [], remote: [] },
      { source: 'fresh', type: 'alert', enabled: true, inCluster: true, objects: [], remote: [] },
      { source: 'am', type: 'alertmanager', enabled: true, state: { ok: true, at: now, objects: 4, findings: 4, firing: 4 }, objects: [], remote: [] },
      { source: 'broken', type: 'subnet', enabled: true, inCluster: true, state: { ok: false, at: now, objects: 0, findings: 0, note: 'Subnet Operator is not installed in this cluster' }, objects: [], remote: [] },
    ], [], [], 'main', now);
    expect(out.map((x) => x.health)).toEqual(['off', 'unknown', 'ok', 'bad']);
    expect(out[3]!.why).toContain('not installed');
    expect(out[2]!.alerts.firing).toBe(4);
    expect(out[2]!.page).toBe('#op/alertmanager/am');
    expect(out[1]!.version).toBeNull();
    expect(out[1]!.update).toBe(false);
    expect(out[1]!.controller.seen).toBe(false);
  });

  it('image tags and versions', () => {
    expect(imageTag('reg.example.com:5000/a/b:v1.2.3@sha256:ff')).toBe('v1.2.3');
    expect(imageTag('reg.example.com:5000/a/b')).toBeNull();
    expect(newer('1.0.1', 'v1.0.0')).toBe(true);
    expect(newer('1.0.0', 'v1.0.0')).toBe(false);
    expect(newer('1.0.0', 'v2.0.0')).toBe(false);
    expect(newer('1.0.0', 'latest')).toBe(false);
  });
});
