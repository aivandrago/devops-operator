/**
 * Objects of SKT, Alert and Subnet Operator as their CRDs define them, for the dashboard tests: a small made-up
 * cluster. `now` is when the agents last sampled, so the nodes are fresh.
 */
import type { KubeApi } from '../../src/index.js';

const iso = (ms: number) => new Date(ms).toISOString();

export function operatorObjects(now = Date.now()): Record<string, object[]> {
  const ago = (min: number) => iso(now - min * 60_000);
  return {
    // ---- SKT
    tuningpolicies: [{
      metadata: { name: 'api', uid: 'uid-tp-api', generation: 3 },
      spec: { nodeSelector: { matchLabels: { pool: 'api' } }, mode: 'canary', approval: 'manual', allow: ['net.core.somaxconn', 'net.ipv4.tcp_max_syn_backlog'], canary: { nodes: 1, minDuration: '30m' }, rollback: { consecutiveWindows: 2, window: '1m' } },
      status: { nodes: 3, nodesWithoutAgent: 0, symptoms: [{ detector: 'listen-queue', nodes: 2 }], activeExperiment: 'api-listen-queue-2', conditions: [{ type: 'Ready', status: 'True', reason: 'Observing', message: '3 nodes' }] },
    }],
    tuningexperiments: [
      { metadata: { name: 'api-listen-queue-1' }, spec: { policy: 'api', detector: 'listen-queue', hypothesis: 'ListenOverflows on 2 nodes; somaxconn 4096 -> 8192', parameters: [{ key: 'net.core.somaxconn', from: '4096', to: '8192' }] },
        status: { phase: 'Done', verdict: 'improved', canaryNodes: ['node-a'], controlNodes: ['node-b', 'node-c'], appliedAt: ago(300), windowStart: ago(290), windowEnd: ago(240),
          slo: [{ metric: 'p99 latency', control: '61.8 ms', canary: '48.6 ms', delta: '-21.4%', ci95: '[-25.1%, -17.9%]', samples: 1200 }] } },
      { metadata: { name: 'api-listen-queue-2' }, spec: { policy: 'api', detector: 'listen-queue', hypothesis: 'backlog 512 -> 4096', parameters: [{ key: 'net.ipv4.tcp_max_syn_backlog', from: '512', to: '4096' }] },
        status: { phase: 'Canary', canaryNodes: ['node-b'], controlNodes: ['node-c'], appliedAt: ago(20), windowStart: ago(18), badWindows: 0,
          slo: [{ metric: 'p99 latency', control: '52.0 ms', canary: '48.9 ms', delta: '-6.0%', ci95: '[-9.0%, -2.5%]', samples: 300 }], symptom: { metric: 'ListenOverflows/s', before: '14', after: '0' } } },
      { metadata: { name: 'api-conntrack-1' }, spec: { policy: 'api', detector: 'conntrack', parameters: [{ key: 'net.netfilter.nf_conntrack_max', from: '262144', to: '524288' }] }, status: { phase: 'AwaitingApproval' } },
    ],
    nodetuningstates: [
      { metadata: { name: 'node-a' }, spec: { parameters: [{ key: 'net.core.somaxconn', value: '8192', experiment: 'api-listen-queue-1' }] },
        status: { kernel: '6.8.0-51', btf: true, cni: 'cilium', agentVersion: '0.4.0', lastSample: ago(1),
          snapshot: [{ backend: 'sysctl', key: 'net.core.somaxconn', target: 'node', original: '4096', taken: ago(300) }],
          applied: [{ backend: 'sysctl', key: 'net.core.somaxconn', target: 'node', value: '8192', experiment: 'api-listen-queue-1', since: ago(300) }],
          symptoms: [{ detector: 'listen-queue', scope: 'node', active: false }], conditions: [{ type: 'Applied', status: 'True', message: 'net.core.somaxconn' }] } },
      { metadata: { name: 'node-b' }, status: { kernel: '6.8.0-51', btf: true, agentVersion: '0.4.0', lastSample: ago(1), symptoms: [{ detector: 'listen-queue', scope: 'pod', pod: 'shop/web-1', active: true }],
        recommendations: [{ detector: 'listen-queue', backend: 'sysctl', key: 'net.core.somaxconn', scope: 'pod', from: '4096', to: '8192', reason: 'accept queue full 14 times a second' }] } },
      { metadata: { name: 'node-c' }, status: { kernel: '5.15.0', btf: false, agentVersion: '0.4.0', lastSample: ago(2), symptoms: [{ detector: 'listen-queue', scope: 'node', active: true }] } },
    ],
    // ---- Alert Operator
    alertscopes: [{
      metadata: { name: 'main', uid: 'uid-as-main', generation: 1 },
      spec: { prometheus: { url: 'http://prometheus.monitoring.svc:9090' }, quality: { window: '30d', resyncInterval: '15m', noisy: { firingsAbove: 50 } } },
      status: { lastSync: ago(4), effectiveWindow: '15d', rules: { total: 4, loaded: 3, notLoaded: 1 }, findingsTotal: 5,
        teams: [{ team: 'payments', rules: 2, findings: 2 }, { team: '<none>', rules: 2, findings: 3 }], conditions: [{ type: 'Ready', status: 'True', reason: 'Synced', message: '4 rules, 5 findings' }] },
    }],
    alertrules: [
      { metadata: { name: 'payments-highlatency', namespace: 'payments' }, spec: { scopeRef: 'main', source: { kind: 'PrometheusRule', namespace: 'payments', name: 'payments', alert: 'HighLatency' }, expr: 'histogram_quantile(0.99, rate(http_seconds_bucket[5m])) > 0.5', for: '5m', labels: { severity: 'warning' }, annotations: { runbook_url: 'https://runbooks.example/latency' } },
        status: { loaded: true, team: 'payments', quality: { activations: 120, activationsPerDay: 8, medianFiringDuration: '3m', firingFraction: 0.04, silencedFraction: 0, lastFired: ago(30) }, findings: [{ type: 'Noisy', severity: 'warning', message: '120 activations in 15d (threshold 50)' }] } },
      { metadata: { name: 'payments-down', namespace: 'payments' }, spec: { scopeRef: 'main', source: { kind: 'PrometheusRule', namespace: 'payments', name: 'payments', alert: 'PaymentsDown' }, expr: 'up{job="payments"} == 0', labels: { severity: 'critical' } },
        status: { loaded: true, team: 'payments', quality: { activations: 0, activationsPerDay: 0, firingFraction: 0, silencedFraction: 0 }, findings: [{ type: 'NoRunbook', severity: 'info', message: 'annotation runbook_url is missing' }] } },
      { metadata: { name: 'shop-diskfull', namespace: 'shop' }, spec: { scopeRef: 'main', source: { kind: 'PrometheusRule', namespace: 'shop', name: 'shop', alert: 'DiskFull' }, expr: 'disk_free < 0.1' },
        status: { loaded: false, notLoadedReason: 'not selected by the ruleSelector of monitoring/k8s', team: '<none>', findings: [{ type: 'NotLoaded', severity: 'critical', message: 'not in /api/v1/rules' }, { type: 'Unowned', severity: 'warning', message: 'no team' }] } },
      { metadata: { name: 'shop-ok', namespace: 'shop' }, spec: { scopeRef: 'main', source: { kind: 'PrometheusRule', namespace: 'shop', name: 'shop', alert: 'ShopErrors' }, expr: 'rate(errors[5m]) > 1' },
        status: { loaded: true, team: '<none>', quality: { activations: 2, activationsPerDay: 0.1, firingFraction: 0, silencedFraction: 0, lastFired: ago(3000) }, findings: [{ type: 'Unowned', severity: 'warning', message: 'no team' }] } },
    ],
    // ---- Subnet Operator (no ResourceImport kind in this version: that list answers 404)
    networkscopes: [{
      metadata: { name: 'aws-org', uid: 'uid-ns-aws', generation: 2 },
      spec: { provider: 'AWS', accounts: ['111111111111'], regions: ['eu-west-1'] },
      status: { targets: [{ account: '111111111111', region: 'eu-west-1', subnets: 3, networks: 2, lastSyncTime: ago(5), unmanagedIDs: ['vpc-0aa1', 'subnet-0bb2'] }, { account: '222222222222', region: 'us-east-1', error: 'AccessDenied: sts:AssumeRole' }] },
    }],
    networks: [{ metadata: { name: 'vpc-01' }, spec: { provider: 'AWS', account: '111111111111', region: 'eu-west-1' }, status: { name: 'prod', overlapsWith: ['111111111111/eu-west-1/vpc-02'] } }, { metadata: { name: 'vpc-02' }, spec: { provider: 'AWS' }, status: { name: 'stage' } }],
    subnets: [
      { metadata: { name: 'subnet-01' }, spec: { id: 'subnet-01', provider: 'AWS', account: '111111111111', region: 'eu-west-1', networkID: 'vpc-01' }, status: { name: 'prod-a', cidrBlock: '10.0.1.0/24', owner: 'payments', env: 'prod', totalIPs: 251, availableIPs: 10 } },
      { metadata: { name: 'subnet-02' }, spec: { id: 'subnet-02', provider: 'AWS', account: '111111111111', region: 'eu-west-1', networkID: 'vpc-01' }, status: { name: 'prod-b', cidrBlock: '10.0.2.0/24', owner: 'payments', env: 'prod', totalIPs: 251, availableIPs: 200 } },
      { metadata: { name: 'subnet-03' }, spec: { id: 'subnet-03', provider: 'AWS', account: '111111111111', region: 'eu-west-1', networkID: 'vpc-02' }, status: { name: 'stage-a', cidrBlock: '10.1.1.0/24', env: 'stage', totalIPs: 251, availableIPs: 150, missingTags: ['hs/owner'] } },
    ],
    subnetclaims: [{ metadata: { name: 'web', namespace: 'shop' }, spec: { scopeRef: 'aws-org', networkID: 'vpc-01', prefixLength: 24, owner: 'shop' }, status: { allocations: [{ zone: 'eu-west-1a', cidrBlock: '10.0.3.0/24', subnetID: 'subnet-04', state: 'Created' }], conditions: [{ type: 'Ready', status: 'True', message: '1 subnet' }] } }],
  };
}

/** A read-only API server with these objects: lists by plural, one object by name; a plural it lacks answers 404. Every write is recorded. */
export function fakeOperatorCluster(objects: Record<string, object[]>) {
  const writes: { path: string; body: unknown }[] = [];
  const kube: KubeApi = {
    get: async (p) => {
      const parts = p.split('?')[0]!.split('/');
      const plural = parts[parts.length - 1]!;
      if (objects[plural]) return { status: 200, body: { items: objects[plural] } };
      const one = parts[parts.length - 2] && objects[parts[parts.length - 2]!]?.find((o) => (o as { metadata: { name: string } }).metadata.name === plural);
      if (one) return { status: 200, body: one };
      if (/^\/apis\/[^/]+\/[^/]+$/.test(p)) return { status: 200, body: {} };
      return { status: 404, body: { message: 'not found' } };
    },
    mergePatch: async (path, body) => { writes.push({ path, body }); return { status: 200, body: {} }; },
    jsonPatch: async (path, body) => { writes.push({ path, body }); return { status: 200, body: {} }; },
  };
  return { kube, writes };
}
