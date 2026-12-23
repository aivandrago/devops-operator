// The UI traffic replay: waits for core, then idle and/or a weighted mix of the dashboard's calls at a fixed rate.
//   node load.mjs <base> <token-file> <out-dir> [--idle-min N] [--load-min N] [--rps 5]
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const [base, tokenFile, outDir, ...rest] = process.argv.slice(2);
const opt = (k, d) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? Number(rest[i + 1]) : d; };
const idleMin = opt('idle-min', 0), loadMin = opt('load-min', 5), rps = opt('rps', 5);
const token = readFileSync(tokenFile, 'utf8').trim();
const H = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// weights: the live request counts of 36 h of the dashboard (GET), per 100, plus the views asked for by name
const MIX = [
  ['/api/profiles', 110], ['/api/fleet', 34], ['/api/inbox', 34], ['/api/pollers', 26], ['/api/pollers?range=day', 3], ['/api/settings/operators', 26],
  ['/api/knowledge/waiting', 20], ['/api/prod', 16], ['/api/chat', 16], ['/api/findings', 8], ['/api/findings?status=open', 1], ['/api/config/resources', 7],
  ['/api/connections', 8], ['/api/tasks', 6], ['/api/work', 5], ['/api/knowledge/learned', 5], ['/api/me', 5], ['/api/knowledge', 4], ['/api/services', 4],
  ['/api/config/proposals', 4], ['/api/config/deleted', 4], ['/api/config/drift', 4], ['/api/catalogue', 3], ['/api/operators/catalog', 3],
  ['/api/knowledge/proposals', 3], ['/api/knowledge/suggestions', 3], ['/api/knowledge/vacuum', 3], ['/api/knowledge/review', 3], ['/api/fleet/clusters', 2],
  ['/api/fleet/servers', 2], ['/api/knowledge/map', 3], ['/api/cloud', 1], ['AUDIT_TAIL', 2], ['/api/audit?limit=200', 1],
  ['/api/operators/ward-cluster/dashboard', 2], ['/api/operators/finops-cluster/dashboard', 1], ['/api/workers', 1], ['/api/credentials', 1],
  ['/api/sessions?limit=20', 1], ['TASK_ONE', 1], ['/api/decisions?status=open', 1], ['/api/usage?days=30', 1], ['/api/costs', 1], ['/api/day?range=day', 1],
  ['CHAT_POST', 1],
];
const total = MIX.reduce((s, [, w]) => s + w, 0);
const pick = () => { let r = Math.random() * total; for (const [p, w] of MIX) { r -= w; if (r <= 0) return p; } return MIX[0][0]; };

const t0 = Number(process.env.START_MS ?? Date.now());
let up;
for (;;) {
  try { const r = await fetch(`${base}/api/me`, { headers: H }); if (r.status === 200) { up = Date.now() - t0; break; } } catch { /* not yet */ }
  if (Date.now() - t0 > 300_000) { console.error('core did not come up in 5 min'); process.exit(1); }
  await sleep(100);
}
console.log(`startup ${up} ms`);
writeFileSync(`${outDir}/startup.json`, JSON.stringify({ upMs: up }));
let lastSeq = 0, taskKey;
const prime = async () => {
  try { const a = await (await fetch(`${base}/api/audit?last=1`, { headers: H })).json(); lastSeq = Number(a.at?.(-1)?.seq ?? 0); } catch { /* */ }
  try { const t = await (await fetch(`${base}/api/tasks`, { headers: H })).json(); taskKey = (t.tasks ?? t).sort((x, y) => (y.updated ?? 0) - (x.updated ?? 0))[0]?.key; } catch { /* */ }
};
await prime();
if (idleMin) { console.log(`idle ${idleMin} min`); await sleep(idleMin * 60_000); }
if (!loadMin) process.exit(0);
console.log(`load ${rps}/s for ${loadMin} min; audit tail from ${lastSeq}, task ${taskKey}`);
const res = `${outDir}/requests.jsonl`;
const one = async (p) => {
  let url = p, init = { headers: H };
  if (p === 'AUDIT_TAIL') url = `/api/audit?after=${Math.max(0, lastSeq - 1000)}&limit=1000`;
  else if (p === 'TASK_ONE') url = taskKey ? `/api/tasks/${encodeURIComponent(taskKey)}` : '/api/tasks';
  else if (p === 'CHAT_POST') { url = '/api/chat'; init = { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'what changed on the cluster today?' }) }; }
  const s = performance.now();
  let status = 0, bytes = 0;
  try { const r = await fetch(`${base}${url}`, init); status = r.status; bytes = (await r.arrayBuffer()).byteLength; } catch { status = -1; }
  appendFileSync(res, JSON.stringify({ p: p === 'AUDIT_TAIL' ? '/api/audit?after=<tail>&limit=1000' : p === 'TASK_ONE' ? '/api/tasks/<key>' : p === 'CHAT_POST' ? 'POST /api/chat' : p, status, ms: Math.round((performance.now() - s) * 100) / 100, bytes, at: Date.now() }) + '\n');
};
const end = Date.now() + loadMin * 60_000;
const gap = 1000 / rps;
let next = Date.now();
const inflight = new Set();
while (Date.now() < end) {
  const pr = one(pick()); inflight.add(pr); pr.finally(() => inflight.delete(pr));
  next += gap; const w = next - Date.now(); if (w > 0) await sleep(w);
}
await Promise.all(inflight);
console.log('load done');
