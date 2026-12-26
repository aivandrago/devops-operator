// node packages/state/scripts/record-bench.mjs <mode> [n]: one profile's writes and reads in a fresh process, SQLite or the
// record mode (DOP_STORE as given: '' = SQLite, kurwa-embedded, kurwa with DOP_STORE_CLUSTER). Prints one JSON line.
// Run each mode in its own process: RSS is the process's.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mode = process.argv[2] ?? '';
const n = Number(process.argv[3] ?? 2000);
const st = await import(new URL('../dist/index.js', import.meta.url).href);
const dir = mkdtempSync(join(tmpdir(), 'dop-bench-'));
const env = { ...process.env, DOP_STORE: mode, DOP_STORE_RECORD_NO_BACKUP: 'accept' };
const rss0 = process.memoryUsage().rss;
const t0 = performance.now();
let s = st.openProfileState(dir, 'bench', { env, log: () => {} });
const openMs = performance.now() - t0;
const rssOpen = process.memoryUsage().rss;

const lat = {};
const time = (k, f) => { const a = performance.now(); const r = f(); (lat[k] ??= []).push((performance.now() - a) * 1000); return r; };
for (let i = 0; i < n; i++) {
  const key = `B-${i}`;
  time('task write', () => s.upsertTask({ key, workspace: 'bench', title: `task ${i} resize the volume of db-${i % 17}`, state: 'New', requester: 'anna' }));
  time('task state', () => s.setTaskState(key, 'Planned'));
  time('audit', () => s.audit({ actor: 'core', kind: 'task.planned', task: key, data: { i, why: 'x'.repeat(80) } }));
  time('markSeen', () => s.markSeen('jira', `c${i}`));
  if (i % 4 === 0) time('session event', () => s.appendSession({ task: key, workspace: 'bench', kind: 'out', step: 's1', stream: 'stdout', text: 'line '.repeat(30) }));
  if (i % 10 === 0) time('task list', () => s.listTasks({ workspace: 'bench' }));
  if (i % 10 === 0) time('audit tail 50', () => s.auditTail(50));
  if (i % 10 === 0) time('task audit', () => s.auditOf(['task.planned'], { task: key }));
}
for (let i = 0; i < 200; i++) time('task get', () => s.getTask(`B-${(i * 37) % n}`));
const rssEnd = process.memoryUsage().rss;
s.close();
const t1 = performance.now();
s = st.openProfileState(dir, 'bench', { env, log: () => {} });
const reopenMs = performance.now() - t1;
s.close();
const q = (a, p) => { const b = [...a].sort((x, y) => x - y); return Math.round(b[Math.min(b.length - 1, Math.floor(p * b.length))]); };
const out = { mode: mode || 'sqlite', n, openMs: Math.round(openMs), reopenMs: Math.round(reopenMs), rssOpenMB: +((rssOpen - rss0) / 2 ** 20).toFixed(1), rssEndMB: +((rssEnd - rss0) / 2 ** 20).toFixed(1), us: {} };
for (const [k, a] of Object.entries(lat)) out.us[k] = { p50: q(a, 0.5), p99: q(a, 0.99) };
console.log(JSON.stringify(out));
