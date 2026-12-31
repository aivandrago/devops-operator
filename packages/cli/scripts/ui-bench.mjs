// node packages/cli/scripts/ui-bench.mjs [--api] [--ui] [--only <regex>] [--budget N] [--ms N] [--kb N] [--block N]:
// every page of the dashboard over a profile sized like a live one, served by `dop serve` in the mode DOP_STORE names
// ('' = SQLite, kurwa-embedded, kurwa with DOP_STORE_CLUSTER).
//   --api: each GET endpoint the dashboard reads, 10 calls: first and p50 ms, KB, store round trips once loaded, the
//          longest event-loop hold (DOP_BENCH_TRACE=1: the store calls of one call, by collection; =stack: and where from).
//   --ui (with DOP_PLAYWRIGHT=<path to playwright-core>): each page opened in Chromium, then opened again a moment
//          later (a tab switch): ms until no read is in flight, reads, KB, round trips, the longest event-loop hold on
//          the server, long tasks (> 50 ms) in the page and the DOM nodes.
// One JSON line each. The limits (--budget round trips, --ms p50, --kb, --block event-loop ms) hold for the endpoints
// marked `pin` below (exit 1 when one is over).
import { cpSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const has = (n) => process.argv.includes(n);
const arg = (n, d) => (has(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const num = (n) => (has(n) ? Number(arg(n)) : undefined);
const doApi = has('--api') || !has('--ui');
const doUi = has('--ui') && !!process.env.DOP_PLAYWRIGHT;
const only = has('--only') ? new RegExp(arg('--only')) : null;
const [budget, msMax, kbMax, blockMax] = [num('--budget'), num('--ms'), num('--kb'), num('--block')];
const N = Number(arg('--tasks', 77));
const st = await import(new URL('../../state/dist/index.js', import.meta.url).href);
const { serve } = await import(new URL('../dist/serve.js', import.meta.url).href);
const EXAMPLES = new URL('../../../examples/agents', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'dop-ui-bench-'));
const agents = join(root, 'agents');
cpSync(EXAMPLES, agents, { recursive: true });
const data = join(root, 'data');
const mode = process.env.DOP_STORE ?? '';
process.env.DOP_STORE_RECORD_NO_BACKUP = 'accept';
// the seed, in the proportions of the live profile (inbox-bench.mjs): 77 tasks, ~60 audit rows each, two weeks of
// history, 20,000 newer rows; and the rest a live profile has: findings, knowledge, work, chats, model usage, poller runs
const PB = ['p5-red-ci', 'p1-access', 'p3-new-repo', 'p6-terraform-change'];
const stateOf = (i) => { const r = Math.floor((i * 100) / N); return r < 64 ? 'Failed' : r < 85 ? 'Done' : r < 97 ? 'Blocked' : r < 98 ? 'Waiting' : 'Executing'; };
const keys = Array.from({ length: N }, (_, i) => `OPS-${i}`);
const BLOCKED = keys.find((_, i) => stateOf(i) === 'Blocked');
const DONE = keys.find((_, i) => stateOf(i) === 'Done');
let CHAT = '';
{
  let clock = Date.now() - 14 * 86_400_000;
  const s0 = st.openProfileState(data, 'acme', { log: () => {}, now: () => clock });
  const s = new Proxy(s0, { get: (o, k) => (k === 'audit' ? (e) => { clock += 45_000; return o.audit(e); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) });
  const hex = (i, j) => (`${i}x${j}`.padEnd(8, '0') + 'a'.repeat(56)).slice(0, 64);
  for (let i = 0; i < N; i++) {
    const key = keys[i];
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
    // a session of a few hundred lines (the task page's screen)
    for (let j = 0; j < 40; j++) s.appendSession({ task: key, workspace: 'acme', kind: 'out', step: `s${1 + (j % 4)}`, stream: 'stdout', text: `line ${j} of the tool output `.repeat(8) });
  }
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < 6; j++) {
        const kind = ['step.started', 'tool.call', 'tool.result', 'tool.call', 'step.done', 'task.note'][j];
        s.audit({ actor: 'core', kind, task: keys[i], data: { step: `s${1 + (round % 4)}`, round, j, text: 'the output of a tool call, cut to a line or two as the audit keeps it '.repeat(3) } });
      }
      s.audit({ actor: 'anna', kind: 'auth.signin', data: { via: 'oidc' } });
      s.audit({ actor: 'core', kind: 'model.usage', task: keys[i], data: { model: 'claude', inputTokens: 1200, outputTokens: 300, usd: 0.01, what: round % 2 ? 'intake:gitea' : 'task' } });
    }
  }
  for (let i = 0; i < Number(arg('--noise', 20_000)); i++) s.audit(i % 50 ? { actor: i % 3 ? 'poller' : 'anna', kind: i % 3 ? 'note.added' : 'api.signin', data: { i } } : { actor: 'core', kind: 'model.usage', data: { model: 'claude', inputTokens: 900, outputTokens: 100, usd: 0.005, what: 'knowledge' } });
  for (let i = 0; i < N; i++) {
    const state = stateOf(i);
    if (state === 'Blocked' && i % 2) s.audit({ actor: 'core', kind: 'task.state', task: keys[i], data: { from: 'Triaged', to: 'Blocked', reason: 'no playbook fits' } });
    if (state === 'Blocked' && i % 4 === 0) s.audit({ actor: 'core', kind: 'cred.failed', task: keys[i], data: { credential: 'gitea', error: '401 from the server' } });
    if (state !== 'New') s.setTaskState(keys[i], state);
    if (state === 'Done' || state === 'Failed') s.taskTimeMove(keys[i], 'Executing', state);
  }
  for (let i = 0; i < 24; i++) s.addDecision({ workspace: 'acme', once: `d${i}`, title: `decide ${i}`, question: 'which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], allowText: true, urgency: 'normal', answerers: [], createdBy: 'bot', tags: ['x'] });
  for (let i = 0; i < 260; i++) s.addWork({ workspace: 'acme', key: `w${i}`, title: `work ${i}`, links: [], status: i % 50 ? 'done' : 'running', createdBy: 'bot', progress: 'a line of progress about what was done and what is left '.repeat(2) });
  for (let i = 0; i < 70; i++) s.upsertFinding({ workspace: 'acme', key: `f${i}`, kind: i % 2 ? 'alert' : 'blocker', title: `finding ${i}`, figure: i, data: { a: i, node: `node-${i % 9}` }, proposal: 'look at it', hours: 1 });
  for (let i = 0; i < 3; i++) s.putMachineReport({ workspace: 'acme', source: 'skt', node: `n${i}`, report: { a: i }, improvement: 0.1, events: [] });
  const k = s.knowledge('acme');
  for (let i = 0; i < 1000; i++) k.addFact({ node: `service:svc-${i % 60}`, text: `Service ${i % 60} deploys through pipeline ${i} and keeps its logs for ${i % 9} days in the bucket of its team`, status: i % 5 ? 'confirmed' : 'proposed', source: { kind: 'person', by: 'anna' } });
  // the knowledge drafts of a live profile (~800): the batches of Accept all and the auto mode of the last week, with
  // the items before and after each decision, and the model's wordings of quick questions
  const snap = (i) => ({ ref: `F${i}`, kind: 'fact', text: `Service ${i % 60} deploys through pipeline ${i} and keeps its logs`, status: 'proposed', node: `service:svc-${i % 60}` });
  for (let b = 0; b < 150; b++) {
    const at = Date.now() - (b % 6) * 86_400_000 - b * 60_000;
    k.setDraft(`X:auto-${b.toString(36)}-${(0xa00000 + b).toString(16)}`, { id: `auto-${b.toString(36)}-${(0xa00000 + b).toString(16)}`, mode: b % 5 ? 'auto' : 'batch', by: 'anna', at, skipped: [], auto: b % 5 !== 0, rec: b % 2 === 0,
      decisions: Array.from({ length: 8 }, (_, n) => ({ n, id: `F${b * 8 + n}`, question: `Is this right: service ${n} keeps its logs for ${b % 9} days?`, answer: 'accept', label: 'accept', action: 'accept', scope: 'facts', group: 'accept', refs: [`F${b * 8 + n}`], recommended: true, confidence: 0.9, why: 'two sources agree', alternatives: [{ id: 'reject', label: 'reject' }], before: [snap(b * 8 + n)], after: [{ ...snap(b * 8 + n), status: 'confirmed' }], at,
        ...(n === 0 && b % 7 === 0 ? { opinion: { verdict: 'disagree', reason: 'the newer doc says otherwise', score: 0.7, state: 'open', at: at + 1000, suggest: 'reject' } } : {}) })) });
  }
  for (let i = 0; i < 640; i++) k.setDraft(`Q:F${i}`, { question: `Does service ${i % 60} keep its logs for ${i % 9} days?`, detail: ['from the docs of its team'], answers: [{ id: 'a', label: 'yes' }, { id: 'b', label: 'no' }], model: 'haiku', costUsd: 0.001, at: Date.now() });
  CHAT = '11111111-2222-4333-8444-555555555555';
  for (let i = 0; i < 60; i++) s.addChatMessage({ workspace: 'acme', chat: CHAT, by: 'anna', role: i % 2 ? 'agent' : 'person', text: `message ${i}: ${'a sentence of the conversation '.repeat(6)}` });
  s0.close();
}

const token = 'a'.repeat(20) + 'B'.repeat(20);
Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'anna', DOP_TOKEN_ROLES: 'platform-lead' });
const errs = [];
async function start() {
  process.env.DOP_TOKEN = token; // serve takes it out of the environment
  const ac = new AbortController();
  let port = 0;
  await new Promise((r, j) => { serve(['--listen', '127.0.0.1:0', '--every', '59m', '--agents', agents, '--data', data, '--ws', 'acme', '--model', 'none'], { out: () => {}, err: (x) => errs.push(x) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }).then((code) => j(new Error(`serve ended (${code}): ${errs.join(' | ').slice(0, 2000)}`)), j); });
  return { port, stop: async () => { ac.abort(); await new Promise((r) => setTimeout(r, 300)); } };
}
const get = async (port, p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}`, 'X-DOP': '1' } }); return { status: r.status, text: await r.text() }; };

// the pollers' rings of runs: the components are known once core has registered them
{
  const s1 = await start();
  const ids = JSON.parse((await get(s1.port, '/api/pollers?range=24h')).text).components.map((c) => c.id);
  await s1.stop();
  const s = st.openProfileState(data, 'acme', { log: () => {} });
  for (const id of ids) for (let i = 0; i < 30; i++) s.addPollerRun({ component: id, ok: i % 7 !== 0, ...(i % 7 ? {} : { error: 'timeout' }), read: i % 3, byCode: 1, byModel: 0, at: Date.now() - (30 - i) * 120_000, ms: 200 + i });
  s.close();
}
const { port } = await start();
const prof = st.recordMode(process.env) ? st.RecordProfile.open(join(data, 'acme'), process.env) : undefined;
const trips = () => prof?.kv.roundTrips ?? 0;
const seen = [];
if (prof && process.env.DOP_BENCH_TRACE) { const kv = prof.kv; const orig = kv.send.bind(kv); kv.send = (op, m, a, ...r) => { seen.push(`${m} ${typeof a[0] === 'string' ? a[0].replace(/^[^:]*:/, '').slice(-40) : ''}${process.env.DOP_BENCH_TRACE === 'stack' ? ` ${(new Error().stack ?? '').split('\n').filter((l) => l.includes('/core/dist/')).slice(0, 3).map((l) => l.trim().replace(/^at /, '').replace(/\(.*\/dist\//, '(')).join(' < ')}` : ''}`); return orig(op, m, a, ...r); }; }
const loop = monitorEventLoopDelay({ resolution: 5 });
loop.enable();
let over = 0;
const T = encodeURIComponent(BLOCKED), TD = encodeURIComponent(DONE);

// every GET the dashboard reads (index.html and its scripts); pin: held to the limits
const API = [
  ['/api/inbox', 1], ['/api/tasks?view=list', 1], ['/api/tasks', 0], ['/api/work?status=all', 1], ['/api/fleet', 1], ['/api/chat', 1],
  ['/api/prod?subjects=1', 1], ['/api/operators/summary', 1], ['/api/pollers?range=24h', 1], ['/api/pollers?range=14d', 1],
  ['/api/findings', 1], ['/api/findings/counts', 1], ['/api/findings?status=ticketed', 1], ['/api/findings?status=resolved', 1],
  ['/api/findings/groups?hosts=all', 1], ['/api/improve?days=30', 1], ['/api/failures?days=30', 1], ['/api/failures/inbox?days=30', 1], ['/api/failures/log?days=30', 1],
  [`/api/tasks/${T}`, 1], [`/api/tasks/${T}/session`, 0], [`/api/tasks/${T}/timeline`, 1], [`/api/tasks/${TD}/timeline?order=desc&kind=comment,step`, 1], [`/api/tasks/${TD}`, 1], [`/api/knowledge/learned?task=${T}`, 1], [`/api/knowledge/desk?task=${T}`, 1],
  [`/api/knowledge/after?task=${T}`, 1], [`/api/knowledge/preview?task=${T}`, 1], [`/api/chat/${CHAT}`, 1],
  ['/api/knowledge', 0], ['/api/knowledge/map', 1], ['/api/knowledge/review', 0], ['/api/knowledge/desk', 0], ['/api/knowledge/suggestions', 1],
  ['/api/knowledge/learned', 1], ['/api/knowledge/learned?days=14', 1], ['/api/knowledge/proposals', 0], ['/api/knowledge/gaps', 1], ['/api/knowledge/kb', 1],
  ['/api/knowledge/quick/recommended', 1], ['/api/knowledge/quick/second', 1], ['/api/knowledge/quick/arbiter', 1], ['/api/knowledge/vacuum', 1],
  ['/api/knowledge/after', 1], ['/api/knowledge/context?days=7', 1], ['/api/knowledge/sources', 1],
  ['/api/connections', 1], ['/api/connect', 1], ['/api/connect/systems', 1], ['/api/connect/cards', 1], ['/api/services', 1], ['/api/credentials', 1],
  ['/api/repositories', 1], ['/api/cli-creds', 1], ['/api/cloud', 1], ['/api/catalogue', 0], ['/api/config/resources', 1], ['/api/config/proposals', 1],
  ['/api/config/drift', 1], ['/api/config/deleted', 1], ['/api/templates', 0], ['/api/settings/operators', 1], ['/api/operators/catalog', 1],
  ['/api/fleet/clusters', 1], ['/api/fleet/servers', 1], ['/api/workers', 1], ['/api/oncall', 1], ['/api/estimates/accuracy', 1], ['/api/people', 1],
  ['/api/permissions', 1], ['/api/sessions?limit=30', 1], ['/api/costs', 1], ['/api/usage?days=30', 1], ['/api/decisions?status=open', 1],
  ['/api/store/metrics?series=0', 1], ['/api/health', 1], ['/api/me', 1], ['/api/profiles', 1],
];
if (doApi) for (const [p, pin] of API) {
  if (only && !only.test(p)) continue;
  const ms = [];
  let rt = 0, status = 0, bytes = 0, first = 0, held = 0;
  for (let i = 0; i < 10; i++) {
    const t0 = trips();
    loop.reset();
    const a = performance.now();
    const r = await get(port, p);
    ms.push(performance.now() - a);
    bytes = Buffer.byteLength(r.text);
    if (!i) first = ms[0];
    status = r.status;
    if (i > 0) { rt = Math.max(rt, trips() - t0); held = Math.max(held, loop.max / 1e6); }
  }
  ms.sort((x, y) => x - y);
  const line = { mode: mode || 'sqlite', page: p, pin: !!pin, status, first: +first.toFixed(1), p50: +ms[5].toFixed(2), kb: +(bytes / 1024).toFixed(1), heldMs: +held.toFixed(1), ...(prof ? { roundTrips: rt } : {}) };
  if (status >= 400) line.error = (await get(port, p)).text.slice(0, 200);
  if (pin && budget !== undefined && prof && rt > budget) { over++; line.overBudget = true; }
  if (pin && msMax !== undefined && ms[5] > msMax) { over++; line.overMs = true; }
  if (pin && kbMax !== undefined && bytes / 1024 > kbMax) { over++; line.overKb = true; }
  if (pin && blockMax !== undefined && held > blockMax) { over++; line.overBlock = true; }
  if (process.env.DOP_BENCH_TRACE) { seen.length = 0; await get(port, p); const c = {}; for (const x of seen) c[x] = (c[x] ?? 0) + 1; line.calls = c; }
  console.log(JSON.stringify(line));
}

// the pages in a browser: open, then open again a moment later (a tab switch)
const PAGES = [
  '#inbox', '#inbox/findings', '#inbox/tasks', '#tasks/failures', `#task/${BLOCKED}`, `#task/${DONE}`,
  '#knowledge', '#knowledge/tree', '#knowledge/review', '#knowledge/learned', '#knowledge/kb',
  '#connections', '#connections/add', '#connections/audit', '#connections/pollers', '#connection/gitea',
  '#settings/access/people', '#settings/access/rules', '#settings/access/connections', '#settings/access/tokens',
  '#settings/infrastructure/operators', '#settings/infrastructure/servers', '#settings/infrastructure/workers', '#settings/infrastructure/pollers',
  '#settings/infrastructure/repositories', '#settings/infrastructure/health', '#settings/finance/spend', '#settings/ai/agents', '#settings/ai/models',
  '#settings/ai/knowledge', '#settings/workspace/profiles', '#settings/workspace/deleted', '#config/Agent/developer',
];
if (doUi) {
  const { chromium } = createRequire(import.meta.url)(process.env.DOP_PLAYWRIGHT);
  const b = await chromium.launch();
  const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await page.addInitScript(() => { window.__lt = []; try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push(e.duration); }).observe({ type: 'longtask', buffered: true }); } catch { /* no long tasks */ } });
  const pageErrs = [];
  page.on('pageerror', (e) => pageErrs.push(e.message));
  let inflight = 0, lastEnd = 0;
  const asked = [];
  const isApi = (u) => { const x = new URL(u); return x.pathname.startsWith('/api/') && x.pathname !== '/api/events'; };
  page.on('request', (r) => { if (isApi(r.url())) inflight++; });
  const done = async (r) => { if (!isApi(r.url())) return; inflight--; lastEnd = performance.now(); const res = await r.response().catch(() => null); const body = res ? await res.body().catch(() => Buffer.alloc(0)) : Buffer.alloc(0); const u = new URL(r.url()); asked.push({ path: u.pathname + u.search, kb: body.length / 1024 }); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
  await page.waitForTimeout(1500);
  const settle = async (t0) => { for (;;) { await page.waitForTimeout(50); if (inflight <= 0 && performance.now() - lastEnd > 400) return Math.round(Math.max(lastEnd, t0) - t0); if (performance.now() - t0 > 30_000) return -1; } };
  const visit = async (h, label) => {
    await page.evaluate(() => { window.__lt.length = 0; });
    const from = asked.length, rt0 = trips();
    loop.reset();
    const t0 = performance.now();
    lastEnd = t0;
    await page.evaluate((x) => { location.hash = x; }, h);
    const ms = await settle(t0);
    const a = asked.slice(from);
    const [lt, dom] = await page.evaluate(() => [window.__lt.slice(), document.getElementsByTagName('*').length]);
    const line = { mode: mode || 'sqlite', ui: h, visit: label, ms, reads: a.length, kb: Math.round(a.reduce((s, x) => s + x.kb, 0)), roundTrips: prof ? trips() - rt0 : undefined, heldMs: +(loop.max / 1e6).toFixed(1), longTasks: lt.length, longestTaskMs: Math.round(Math.max(0, ...lt)), dom, paths: a.map((x) => `${x.path} ${x.kb.toFixed(0)}KB`) };
    console.log(JSON.stringify(line));
  };
  for (const h of PAGES) {
    if (only && !only.test(h)) continue;
    await visit('#settings/workspace/appearance', 'away');
    await visit(h, 'open');
    await page.waitForTimeout(1500);
    await visit('#inbox/needs', 'away');
    await visit(h, 'again');
  }
  if (pageErrs.length) console.log(JSON.stringify({ pageErrors: [...new Set(pageErrs)].slice(0, 10) }));
  await b.close();
}
loop.disable();
if (process.env.DOP_BENCH_TRACE) console.log(JSON.stringify({ errs: [...new Set(errs.map((e) => String(e).slice(0, 300)))].slice(0, 20) }));
prof?.release();
setTimeout(() => process.exit(over ? 1 : 0), 200);
