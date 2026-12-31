// node packages/cli/scripts/page-bench.mjs [--budget N]: the dashboard's page endpoints served by `dop serve` over a
// seeded profile, in the mode DOP_STORE names (kurwa-embedded, the default, kurwa with DOP_STORE_CLUSTER). Prints one
// JSON line per page: p50/p99 ms over 30 calls and, in the record mode on the cluster, the store round trips per call.
// --budget N: exit 1 when a page needs more than N round trips (the per-request read budget).
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const budget = process.argv.includes('--budget') ? Number(process.argv[process.argv.indexOf('--budget') + 1]) : undefined;
const st = await import(new URL('../../state/dist/index.js', import.meta.url).href);
const { serve } = await import(new URL('../dist/serve.js', import.meta.url).href);
const EXAMPLES = new URL('../../../examples/agents', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'dop-pages-'));
const agents = join(root, 'agents');
cpSync(EXAMPLES, agents, { recursive: true });
const data = join(root, 'data');
const mode = process.env.DOP_STORE ?? '';
process.env.DOP_STORE_RECORD_NO_BACKUP = 'accept';

// the seed: about a busy week of one profile
{
  const s = st.openProfileState(data, 'acme', { log: () => {} });
  for (let i = 0; i < 300; i++) {
    const key = `OPS-${i}`;
    s.upsertTask({ key, workspace: 'acme', title: `resize the volume of db-${i % 17}`, state: i % 3 ? 'Done' : 'Planned', requester: 'anna' });
    for (let j = 0; j < 5; j++) s.audit({ actor: 'core', kind: j ? 'step.done' : 'task.planned', task: key, data: { j } });
    if (i % 2 === 0) s.appendSession({ task: key, workspace: 'acme', kind: 'out', step: 's1', stream: 'stdout', text: 'line '.repeat(20) });
  }
  for (let i = 0; i < 40; i++) s.addDecision({ workspace: 'acme', once: `d${i}`, title: `decide ${i}`, question: 'which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], allowText: true, urgency: 'normal', answerers: [], createdBy: 'bot', tags: ['x'] });
  for (let i = 0; i < 40; i++) s.addWork({ workspace: 'acme', key: `w${i}`, title: `work ${i}`, links: [], status: i % 4 ? 'running' : 'done', createdBy: 'bot', progress: 'p' });
  for (let i = 0; i < 60; i++) s.upsertFinding({ workspace: 'acme', key: `f${i}`, kind: 'alert', title: `finding ${i}`, figure: i, data: { a: i }, proposal: 'look', hours: 1 });
  for (let i = 0; i < 20; i++) s.putMachineReport({ workspace: 'acme', source: 'skt', node: `n${i}`, report: { a: i }, improvement: 0.1, events: [] });
  const k = s.knowledge('acme');
  for (let i = 0; i < 300; i++) k.addFact({ node: `service:svc-${i % 30}`, text: `Service ${i % 30} deploys through pipeline ${i} and keeps logs for ${i % 9} days`, status: i % 5 ? 'confirmed' : 'proposed', source: { kind: 'person', by: 'anna' } });
  s.close();
}

const token = 'a'.repeat(20) + 'B'.repeat(20);
Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'anna', DOP_TOKEN_ROLES: 'platform-lead' });
const ac = new AbortController();
let port = 0;
const errs = [];
await new Promise((r, j) => { serve(['--listen', '127.0.0.1:0', '--every', '59m', '--agents', agents, '--data', data, '--ws', 'acme', '--model', 'none'], { out: () => {}, err: (x) => errs.push(x) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }).then((code) => j(new Error(`serve ended (${code}): ${errs.join(' | ').slice(0, 2000)}`)), j); });
// the profile serve opened: shared in this process, so its cluster client counts the round trips
const prof = st.recordMode(process.env) ? st.RecordProfile.open(join(data, 'acme'), process.env) : undefined;
const trips = () => prof?.kv.roundTrips ?? 0;
// DOP_BENCH_TRACE=1: what each page asks the cluster (method and collection), for one call
const seen = [];
if (prof && process.env.DOP_BENCH_TRACE) { const kv = prof.kv; const orig = kv.send.bind(kv); kv.send = (op, m, a, ...r) => { seen.push(`${m} ${typeof a[0] === 'string' ? a[0].replace(/^[^:]*:/, '').slice(-40) : ''}`); return orig(op, m, a, ...r); }; }

const PAGES = ['/api/inbox', '/api/tasks', '/api/fleet', '/api/knowledge', '/api/knowledge/review', '/api/knowledge/sources', '/api/work', '/api/health'];
let over = 0;
for (const p of PAGES) {
  const ms = [];
  let rt = 0;
  let status = 0;
  for (let i = 0; i < 30; i++) {
    const t0 = trips();
    const a = performance.now();
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}` } });
    await r.text();
    ms.push(performance.now() - a);
    status = r.status;
    if (i > 0) rt = Math.max(rt, trips() - t0);   // the first call may load what the profile reads once
  }
  if (process.env.DOP_BENCH_TRACE) {
    seen.length = 0;
    await (await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}` } })).text();
    const c = {}; for (const x of seen) c[x] = (c[x] ?? 0) + 1;
    console.log(JSON.stringify({ page: p, calls: c }));
  }
  ms.sort((x, y) => x - y);
  const line = { mode: mode || 'kurwa-embedded', page: p, status, p50: +ms[15].toFixed(2), p99: +ms[29].toFixed(2), ...(prof?.kv.roundTrips !== undefined ? { roundTrips: rt } : {}) };
  if (budget !== undefined && prof?.kv.roundTrips !== undefined && rt > budget) { over++; line.overBudget = true; }
  console.log(JSON.stringify(line));
}
prof?.release();
ac.abort();
setTimeout(() => process.exit(over ? 1 : 0), 200);
