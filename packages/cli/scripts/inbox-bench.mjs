// node packages/cli/scripts/inbox-bench.mjs [--tasks N] [--budget N] [--ms N] [--kb N]: the reads of the Inbox's first
// open (/api/inbox, /api/tasks, /api/work, /api/fleet, /api/chat), served by `dop serve` over a profile sized like a live
// one (N tasks, default 77: most ended, some Blocked or waiting, each with its pinned versions, a plan, steps and about
// 60 audit rows), in the mode DOP_STORE names (kurwa-embedded, the default, kurwa with DOP_STORE_CLUSTER). Prints one
// JSON line per endpoint: the first call, p50/p99 ms over 15 calls, the size of the answer and, in the record mode on
// the cluster, the store round trips per call; then one line `loop`: the longest the event loop was held while the
// pages were read, and how long a small read (/api/chat) waited while the Inbox's big ones ran beside it.
// Exit 1, for the pages marked `fast` (the Inbox and the task list): --budget N when one needs more than N round trips
// once loaded, --ms N when it answers slower than N ms at p50, --kb N when it answers more than N KB; --block N when the
// event loop was held longer than N ms while the Inbox's reads ran together.
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const arg = (n, d) => (process.argv.includes(n) ? Number(process.argv[process.argv.indexOf(n) + 1]) : d);
const N = arg('--tasks', 77);
const budget = arg('--budget', undefined);
const msMax = arg('--ms', undefined);
const kbMax = arg('--kb', undefined);
const st = await import(new URL('../../state/dist/index.js', import.meta.url).href);
const { serve } = await import(new URL('../dist/serve.js', import.meta.url).href);
const EXAMPLES = new URL('../../../examples/agents', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'dop-inbox-'));
const agents = join(root, 'agents');
cpSync(EXAMPLES, agents, { recursive: true });
const data = join(root, 'data');
const mode = process.env.DOP_STORE ?? '';
process.env.DOP_STORE_RECORD_NO_BACKUP = 'accept';

// the seed, in the proportions of a live profile: 64% Failed, 21% Done, 12% Blocked (half of them before a plan),
// a few waiting or running; every task pins ~40 resource versions (what made /api/tasks 490 KB) and its audit rows
// are written in bursts between the other tasks' rows, as runs interleave
{
  // two weeks of history, one row every 45 s: the tasks' runs, then the newer rows of the last days
  let clock = Date.now() - 14 * 86_400_000;
  const s0 = st.openProfileState(data, 'acme', { log: () => {}, now: () => clock });
  const s = new Proxy(s0, { get: (o, k) => (k === 'audit' ? (e) => { clock += 45_000; return o.audit(e); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) });
  const hex = (i, j) => (`${i}x${j}`.padEnd(8, '0') + 'a'.repeat(56)).slice(0, 64);
  const PB = ['p5-red-ci', 'p1-access', 'p3-new-repo', 'p6-terraform-change'];
  const stateOf = (i) => { const r = Math.floor((i * 100) / N); return r < 64 ? 'Failed' : r < 85 ? 'Done' : r < 97 ? 'Blocked' : r < 98 ? 'Waiting' : 'Executing'; };
  const keys = [];
  for (let i = 0; i < N; i++) {
    const key = `OPS-${i}`;
    keys.push(key);
    const pins = Object.fromEntries(Array.from({ length: 40 }, (_, j) => [`${['Agent', 'Credential', 'Intake', 'Policy', 'Playbook'][j % 5]}/acme/res-${j}`, hex(i, j)]));
    const state = stateOf(i);
    const planned = !(state === 'Blocked' && i % 2);
    s.upsertTask({ key, workspace: 'acme', title: `CI is red on main: unit tests fail after change ${i}`, state: 'New', requester: 'anna', ...(planned ? { playbook: PB[i % 4] } : {}), env: 'sandbox', tier: 'W0', pins });
    if (planned) {
      s.taskTimeMove(key, 'New', 'Triaged'); s.taskTimeMove(key, 'Triaged', 'Planned'); s.taskTimeMove(key, 'Planned', 'Executing');
      s.addPlan(key, [1, 2, 3, 4].map((n) => ({ id: `s${n}`, do: `step ${n} of the fix`, tier: 'W0' })));
      for (let n = 1; n <= 4; n++) s.setStep({ task: key, step: `s${n}`, planVersion: 1, tier: 'W0', state: state === 'Done' || n < 3 ? 'done' : state === 'Executing' && n === 3 ? 'running' : 'pending' });
    }
    s.addSpend(key, 0.01 * (i % 7));
  }
  // ~60 rows per task, in bursts of 6 between the other tasks' rows; sign-ins and pollers between them
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < N; i++) {
      const key = keys[i];
      for (let j = 0; j < 6; j++) {
        const kind = ['step.started', 'tool.call', 'tool.result', 'tool.call', 'step.done', 'task.note'][j];
        s.audit({ actor: 'core', kind, task: key, data: { step: `s${1 + (round % 4)}`, round, j, text: 'the output of a tool call, cut to a line or two as the audit keeps it '.repeat(3) } });
      }
      s.audit({ actor: 'anna', kind: 'auth.signin', data: { via: 'oidc' } });
    }
  }
  // a profile that ran for weeks: most of its chain is newer than the tasks' runs (sign-ins, polls, chats), so their
  // rows are far from the newest ones a store keeps in memory
  for (let i = 0; i < arg('--noise', 20_000); i++) s.audit({ actor: i % 3 ? 'poller' : 'anna', kind: i % 3 ? 'note.added' : 'api.signin', data: { i } });
  for (let i = 0; i < N; i++) {
    const state = stateOf(i);
    if (state === 'Blocked' && i % 2) s.audit({ actor: 'core', kind: 'task.state', task: keys[i], data: { from: 'Triaged', to: 'Blocked', reason: 'no playbook fits' } });
    if (state === 'Blocked' && i % 4 === 0) s.audit({ actor: 'core', kind: 'cred.failed', task: keys[i], data: { credential: 'gitea', error: '401 from the server' } });
    if (state !== 'New') s.setTaskState(keys[i], state);
    if (state === 'Done' || state === 'Failed') s.taskTimeMove(keys[i], 'Executing', state);
  }
  for (let i = 0; i < 24; i++) s.addDecision({ workspace: 'acme', once: `d${i}`, title: `decide ${i}`, question: 'which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], allowText: true, urgency: 'normal', answerers: [], createdBy: 'bot', tags: ['x'] });
  for (let i = 0; i < 255; i++) s.addWork({ workspace: 'acme', key: `w${i}`, title: `work ${i}`, links: [], status: i % 50 ? 'done' : 'running', createdBy: 'bot', progress: 'p' });
  s0.close();
}

const token = 'a'.repeat(20) + 'B'.repeat(20);
Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'anna', DOP_TOKEN_ROLES: 'platform-lead' });
const ac = new AbortController();
let port = 0;
const errs = [];
await new Promise((r, j) => { serve(['--listen', '127.0.0.1:0', '--every', '59m', '--agents', agents, '--data', data, '--ws', 'acme', '--model', 'none'], { out: () => {}, err: (x) => errs.push(x) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }).then((code) => j(new Error(`serve ended (${code}): ${errs.join(' | ').slice(0, 2000)}`)), j); });
const prof = st.recordMode(process.env) ? st.RecordProfile.open(join(data, 'acme'), process.env) : undefined;
const trips = () => prof?.kv.roundTrips ?? 0;
// DOP_BENCH_TRACE=1: what each page asks the cluster (method and collection), for one call
const seen = [];
if (prof && process.env.DOP_BENCH_TRACE) { const kv = prof.kv; const orig = kv.send.bind(kv); kv.send = (op, m, a, ...r) => { seen.push(`${m} ${typeof a[0] === 'string' ? a[0].replace(/^[^:]*:/, '').slice(-40) : ''}${process.env.DOP_BENCH_TRACE === 'stack' ? ` ${(new Error().stack ?? '').split('\n').filter((l) => l.includes('/core/dist/')).slice(0, 2).map((l) => l.trim().replace(/^at /, '').replace(/\(.*\/dist\//, '(')).join(' < ')}` : ''}`); return orig(op, m, a, ...r); }; }
const get = async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}` } }); return { status: r.status, text: await r.text() }; };

// what the Inbox reads on its first open (index.html drawInbox); `fast`: held to --ms and --kb
const PAGES = [['/api/inbox', true], ['/api/tasks?view=list', true], ['/api/work?status=all', false], ['/api/fleet', false], ['/api/chat', false], ['/api/tasks', false]];
const loop = monitorEventLoopDelay({ resolution: 5 });
loop.enable();
const blockMax = arg('--block', undefined);
let over = 0;
for (const [p, fast] of PAGES) {
  const ms = [];
  let rt = 0, status = 0, bytes = 0, first = 0;
  for (let i = 0; i < 15; i++) {
    const t0 = trips();
    const a = performance.now();
    const r = await get(p);
    bytes = Buffer.byteLength(r.text);
    ms.push(performance.now() - a);
    if (!i) first = ms[0];
    status = r.status;
    if (i > 0) rt = Math.max(rt, trips() - t0); // the first call may load what the profile reads once
  }
  if (process.env.DOP_BENCH_TRACE) {
    seen.length = 0;
    await get(p);
    const c = {}; for (const x of seen) c[x] = (c[x] ?? 0) + 1;
    console.log(JSON.stringify({ page: p, calls: c }));
  }
  ms.sort((x, y) => x - y);
  let extra = {};
  if (status >= 500) extra = { error: (await get(p)).text.slice(0, 300) };
  else if (p.startsWith('/api/tasks')) { const l = JSON.parse((await get(p)).text); const ts = Array.isArray(l) ? l : l.tasks; extra = { n: ts.length, why: ts.filter((t) => t.why).length, eta: ts.filter((t) => t.eta).length }; }
  const line = { mode: mode || 'kurwa-embedded', page: p, fast, status, tasks: N, first: +first.toFixed(1), p50: +ms[7].toFixed(2), p99: +ms[14].toFixed(2), kb: +(bytes / 1024).toFixed(1), ...(prof?.kv.roundTrips !== undefined ? { roundTrips: rt } : {}), ...extra };
  if (fast && budget !== undefined && prof?.kv.roundTrips !== undefined && rt > budget) { over++; line.overBudget = true; }
  if (fast && msMax !== undefined && ms[7] > msMax) { over++; line.overMs = true; }
  if (fast && kbMax !== undefined && bytes / 1024 > kbMax) { over++; line.overKb = true; }
  console.log(JSON.stringify(line));
}
// the Inbox's reads all at once, as the page sends them: how long the small one waits behind the big ones, and the
// longest the event loop was held meanwhile
loop.reset();
const waits = [];
for (let i = 0; i < 5; i++) {
  const a = performance.now();
  let chatMs = 0;
  await Promise.all([get('/api/inbox'), get('/api/tasks?view=list'), get('/api/work?status=all'), get('/api/fleet'), get('/api/chat').then(() => { chatMs = performance.now() - a; })]);
  waits.push({ all: performance.now() - a, chat: chatMs });
}
loop.disable();
waits.sort((x, y) => x.all - y.all);
const held = loop.max / 1e6;
if (blockMax !== undefined && held > blockMax) over++;
console.log(JSON.stringify({ mode: mode || 'kurwa-embedded', page: 'loop', ...(blockMax !== undefined && held > blockMax ? { overBlock: true } : {}), tasks: N, maxBlockMs: +(loop.max / 1e6).toFixed(1), p99BlockMs: +(loop.percentile(99) / 1e6).toFixed(1), firstOpenMs: +waits[2].all.toFixed(1), chatWaitMs: +waits[2].chat.toFixed(1) }));
if (process.env.DOP_BENCH_TRACE) console.log(JSON.stringify({ errs: [...new Set(errs.map((e) => String(e).slice(0, 300)))].slice(0, 20) }));
prof?.release();
ac.abort();
setTimeout(() => process.exit(over ? 1 : 0), 200);
