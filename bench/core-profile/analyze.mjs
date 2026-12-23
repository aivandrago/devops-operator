// Summaries of one run: node analyze.mjs <prof dir> [--top 15]
//   CPU: self and total time by function (file:line); allocation: sampled bytes by function; endpoints: p50/p95/p99 and bytes;
//   memory and event-loop delay over time; startup.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
const [dir, ...rest] = process.argv.slice(2);
const top = Number(rest[rest.indexOf('--top') + 1] || 15);
const files = readdirSync(dir);
const short = (u) => (u || '(native)').replace(/^file:\/\//, '').replace(/^\/app\//, '').replace(/^node:/, 'node:');
const loc = (cf) => `${cf.functionName || '(anonymous)'} ${short(cf.url)}:${cf.lineNumber + 1}`;
const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0);
const out = {};

const cpuF = files.find((f) => f.endsWith('.cpuprofile'));
if (cpuF) {
  const p = JSON.parse(readFileSync(`${dir}/${cpuF}`, 'utf8'));
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map(); for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const self = new Map(); const dt = p.timeDeltas; let totalUs = 0;
  for (let i = 0; i < p.samples.length; i++) { const d = dt[i] ?? 0; totalUs += d; self.set(p.samples[i], (self.get(p.samples[i]) ?? 0) + d); }
  const selfBy = new Map(), totBy = new Map();
  for (const [id, us] of self) {
    const n = byId.get(id); const k = loc(n.callFrame); selfBy.set(k, (selfBy.get(k) ?? 0) + us);
    const seen = new Set(); let x = id;
    while (x !== undefined) { const kk = loc(byId.get(x).callFrame); if (!seen.has(kk)) { seen.add(kk); totBy.set(kk, (totBy.get(kk) ?? 0) + us); } x = parent.get(x); }
  }
  const idle = [...selfBy].filter(([k]) => /^\(idle\)|^\(program\)|^\(garbage collector\)/.test(k));
  const busy = totalUs - idle.filter(([k]) => k.startsWith('(idle)')).reduce((s, [, v]) => s + v, 0);
  out.cpu = { file: cpuF, wallS: Math.round(totalUs / 1e6), busyS: Math.round(busy / 1e5) / 10, special: Object.fromEntries(idle.map(([k, v]) => [k.split(' ')[0], Math.round(v / 1e5) / 10])),
    self: [...selfBy].filter(([k]) => !/^\((idle|program|garbage collector|root)\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => [k, Math.round(v / 1e3), `${(100 * v / busy).toFixed(1)}%`]),
    total: [...totBy].filter(([k]) => /packages\//.test(k)).sort((a, b) => b[1] - a[1]).slice(0, top * 2).map(([k, v]) => [k, Math.round(v / 1e3), `${(100 * v / busy).toFixed(1)}%`]) };
}
const heapF = files.find((f) => f.endsWith('.heapprofile'));
if (heapF) {
  const h = JSON.parse(readFileSync(`${dir}/${heapF}`, 'utf8'));
  const self = new Map(), tot = new Map();
  const walk = (n, chain) => {
    const k = loc(n.callFrame); const s = (n.selfSize ?? 0);
    self.set(k, (self.get(k) ?? 0) + s);
    const c2 = chain.includes(k) ? chain : [...chain, k];
    for (const kk of c2) tot.set(kk, (tot.get(kk) ?? 0) + s);
    for (const c of n.children ?? []) walk(c, c2);
  };
  walk(h.head, []);
  out.alloc = { note: 'sampled live allocations at exit (bytes still held, sampling heap profiler)', self: [...self].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => [k, Math.round(v / 1024) + ' KiB']),
    total: [...tot].filter(([k]) => /packages\//.test(k)).sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => [k, Math.round(v / 1024) + ' KiB']) };
}
if (existsSync(`${dir}/requests.jsonl`)) {
  const by = new Map();
  for (const l of readFileSync(`${dir}/requests.jsonl`, 'utf8').trim().split('\n')) { const r = JSON.parse(l); if (!by.has(r.p)) by.set(r.p, []); by.get(r.p).push(r); }
  const all = [...by.values()].flat().map((r) => r.ms).sort((a, b) => a - b);
  out.endpoints = { n: all.length, p50: pct(all, 50), p95: pct(all, 95), p99: pct(all, 99), rows: [...by].map(([p, rs]) => {
    const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
    const codes = [...new Set(rs.map((r) => r.status))].join('/');
    return { p, n: rs.length, p50: pct(ms, 50), p95: pct(ms, 95), p99: pct(ms, 99), max: ms.at(-1), kb: Math.round(rs.reduce((s, r) => s + r.bytes, 0) / rs.length / 102.4) / 10, codes };
  }).sort((a, b) => b.p95 * b.n - a.p95 * a.n) };
}
if (existsSync(`${dir}/samples.jsonl`)) {
  const s = readFileSync(`${dir}/samples.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const mb = (b) => Math.round(b / 1048576);
  const step = Math.max(1, Math.floor(s.length / 12));
  out.memory = { samples: s.length, rssMb: { first: mb(s[0].rss), max: mb(Math.max(...s.map((x) => x.rss))), last: mb(s.at(-1).rss) }, heapUsedMb: { max: mb(Math.max(...s.map((x) => x.heapUsed))), last: mb(s.at(-1).heapUsed) },
    elp: { p99max: Math.max(...s.map((x) => x.elp.p99)), maxmax: Math.max(...s.map((x) => x.elp.max)), p50med: pct(s.map((x) => x.elp.p50).sort((a, b) => a - b), 50), p99med: pct(s.map((x) => x.elp.p99).sort((a, b) => a - b), 50) },
    cpuS: Math.round((s.at(-1).cpuUser + s.at(-1).cpuSys) / 1e5) / 10,
    series: s.filter((_, i) => i % step === 0).map((x) => `${Math.round(x.up / 1000)}s rss=${mb(x.rss)} heap=${mb(x.heapUsed)} elp99=${x.elp.p99} max=${x.elp.max}`) };
}
if (existsSync(`${dir}/startup.json`)) out.startup = JSON.parse(readFileSync(`${dir}/startup.json`, 'utf8'));
console.log(JSON.stringify(out, null, 1));
