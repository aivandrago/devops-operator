// node packages/cli/scripts/findings-bench.mjs [--findings N] [--budget N] [--kb N]: the endpoints Inbox → Findings and
// its sub-tabs read, served by `dop serve` over a profile with N open findings (default 2,000) and some filed and
// resolved ones, in the mode DOP_STORE names (kurwa-embedded, the default, kurwa with DOP_STORE_CLUSTER). Prints one
// JSON line per endpoint: p50/p99 ms over 15 calls, the size of the answer and, in the record mode on the cluster, the
// store round trips per call. --budget N: exit 1 when an endpoint needs more than N round trips; --kb N: when one of the
// small reads (marked `small`: the counts of the sub-tabs, the Inbox's top problems) answers more than N KB.
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const arg = (n, d) => (process.argv.includes(n) ? Number(process.argv[process.argv.indexOf(n) + 1]) : d);
const N = arg('--findings', 2000);
const budget = arg('--budget', undefined);
const kb = arg('--kb', undefined);
const st = await import(new URL('../../state/dist/index.js', import.meta.url).href);
const { serve } = await import(new URL('../dist/serve.js', import.meta.url).href);
const EXAMPLES = new URL('../../../examples/agents', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'dop-findings-'));
const agents = join(root, 'agents');
cpSync(EXAMPLES, agents, { recursive: true });
// a Ward Operator read through the agents of 20 clusters: its findings stay open while no agent answers
writeFileSync(join(agents, 'ward-fleet.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: ward-fleet, workspace: acme }
spec:
  type: ward
  clusters: [${Array.from({ length: 20 }, (_, i) => `cl-${i}`).join(', ')}]
`);
const data = join(root, 'data');
const mode = process.env.DOP_STORE ?? '';
process.env.DOP_STORE_RECORD_NO_BACKUP = 'accept';

// the seed: N open findings of ~40 problems on 300 hosts (alerts, a security operator, cost), 300 filed, 200 resolved
{
  const s = st.openProfileState(data, 'acme', { log: () => {} });
  const ids = [];
  const total = N + 500;
  for (let i = 0; i < total; i++) {
    const host = `node-${i % 300}`, cluster = `cl-${i % 20}`, rule = i % 41;
    // the findings of a security operator read through the cluster agents (none has answered yet: they stay open),
    // checks and savings, grouped by core as on a real fleet
    const d = rule % 3 === 0 ? { source: 'ward-fleet', saving: `saving-${rule}`, target: host, node: host, cluster, monthly: 40, severity: 'low' }
      : { source: 'ward-fleet', checkID: `WD-${rule}`, level: 'medium', severity: rule % 2 ? 'high' : 'medium', subject: `Node ${host}`, node: host, cluster };
    ids.push(s.upsertFinding({ workspace: 'acme', key: `source:ward-fleet:${rule}:${host}:${i}`, kind: 'source', title: `Problem ${rule} on ${host} in ${cluster}`, figure: 1 + (i % 4), data: d, proposal: 'Change the manifest where it is kept.', hours: null }).finding.id);
  }
  for (let i = 0; i < 300; i++) s.ticketFinding(ids[N + i], `ops/infra#${i + 1}`, `https://git.example/ops/infra/issues/${i + 1}`, 'anna');
  for (let i = 0; i < 200; i++) s.resolveFinding(ids[N + 300 + i], { resolvedAt: new Date(Date.now() - i * 60_000).toISOString(), source: 'ward-fleet', checkID: 'WD-1', node: `node-${i}` });
  for (let i = 0; i < 300; i++) s.upsertTask({ key: `OPS-${i}`, workspace: 'acme', title: `resize the volume of db-${i % 17}`, state: i % 3 ? 'Done' : 'Planned', requester: 'anna' });
  s.close();
}

const token = 'a'.repeat(20) + 'B'.repeat(20);
Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'anna', DOP_TOKEN_ROLES: 'platform-lead' });
const ac = new AbortController();
let port = 0;
const errs = [];
await new Promise((r, j) => { serve(['--listen', '127.0.0.1:0', '--every', '59m', '--agents', agents, '--data', data, '--ws', 'acme', '--model', 'none'], { out: () => {}, err: (x) => errs.push(x) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }).then((code) => j(new Error(`serve ended (${code}): ${errs.join(' | ').slice(0, 2000)}`)), j); });
const prof = st.recordMode(process.env) ? st.RecordProfile.open(join(data, 'acme'), process.env) : undefined;
const trips = () => prof?.kv.roundTrips ?? 0;

// each sub-tab reads its own list (Proposals: the open ones and their groups; Recipes and tags: improve), all of them
// the counts; `small`: read on every draw of the Inbox or of a sub-tab, so it stays small whatever the fleet
const PAGES = [
  ['/api/findings', false], ['/api/findings?status=ticketed', false], ['/api/findings?status=resolved', false],
  ['/api/findings/counts', true], ['/api/findings/groups?hosts=all', false], ['/api/findings/groups?hosts=0&order=inbox&limit=5', true],
  ['/api/improve?days=30', false], ['/api/inbox', false], ['/api/tasks', false],
];
let over = 0;
for (const [p, small] of PAGES) {
  const ms = [];
  let rt = 0, status = 0, bytes = 0;
  for (let i = 0; i < 15; i++) {
    const t0 = trips();
    const a = performance.now();
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}` } });
    bytes = (await r.text()).length;
    ms.push(performance.now() - a);
    status = r.status;
    if (i > 0) rt = Math.max(rt, trips() - t0); // the first call may load what the profile reads once
  }
  ms.sort((x, y) => x - y);
  const line = { mode: mode || 'kurwa-embedded', page: p, small, status, findings: N, p50: +ms[7].toFixed(2), p99: +ms[14].toFixed(2), kb: +(bytes / 1024).toFixed(1), ...(prof?.kv.roundTrips !== undefined ? { roundTrips: rt } : {}) };
  if (budget !== undefined && prof?.kv.roundTrips !== undefined && rt > budget) { over++; line.overBudget = true; }
  if (kb !== undefined && small && bytes / 1024 > kb) { over++; line.overKb = true; }
  console.log(JSON.stringify(line));
}
prof?.release();
ac.abort();
setTimeout(() => process.exit(over ? 1 : 0), 200);
