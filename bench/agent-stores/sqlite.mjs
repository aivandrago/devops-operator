// SQLite inside the process (node:sqlite), the way devops-operator would embed it.
// Loads 300k TTL keys, measures EXISTS and claim (INSERT OR IGNORE) per call, then stays open and idle
// so the container's RSS/CPU can be read. usage: node sqlite.mjs <db path> | node sqlite.mjs --bare
import { performance } from "node:perf_hooks";

const idle = () => setInterval(() => {}, 1 << 30);
if (process.argv[2] === "--bare") { console.log("bare node idle"); idle(); }
else {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(process.argv[2]);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  db.exec("CREATE TABLE IF NOT EXISTS seen (k TEXT PRIMARY KEY, exp INTEGER NOT NULL) WITHOUT ROWID");
  const ins = db.prepare("INSERT OR IGNORE INTO seen (k, exp) VALUES (?, ?)");
  const has = db.prepare("SELECT 1 FROM seen WHERE k = ? AND exp > ?");
  const key = (n) => `seen.slack.C02PLAT.1733318281.${n}`;
  const exp = () => Date.now() + 2592000_000;
  const pct = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];

  // Load: one statement per key, autocommit, like 300k separate events arriving.
  let t0 = performance.now();
  for (let n = 0; n < 300_000; n++) ins.run(key(n), exp());
  console.log(`sqlite load 300000 keys in ${((performance.now() - t0) / 1000).toFixed(1)} s (autocommit, synchronous=NORMAL)`);

  const bench = (label, fn, seconds = 5) => {
    const lat = [];
    const end = performance.now() + seconds * 1000;
    let i = 0;
    while (performance.now() < end) { const t = performance.now(); fn(i++); lat.push(performance.now() - t); }
    lat.sort((a, b) => a - b);
    console.log(`sqlite ${label}: ${(lat.length / seconds).toFixed(0)} ops/s p50 ${(pct(lat, 0.5) * 1000).toFixed(1)} µs p99 ${(pct(lat, 0.99) * 1000).toFixed(1)} µs max ${lat[lat.length - 1].toFixed(2)} ms`);
  };
  bench("exists (in-process, 1 thread)", () => { if (!has.get(key(12345), Date.now())) throw new Error("missing"); });
  const run = Date.now();
  bench("claim, synchronous=NORMAL", (i) => ins.run(`once.step.${run}.n.${i}`, exp()).changes === 1);
  db.exec("PRAGMA synchronous=FULL;");
  bench("claim, synchronous=FULL (fsync per commit)", (i) => ins.run(`once.step.${run}.f.${i}`, exp()).changes === 1);
  db.exec("PRAGMA synchronous=NORMAL; PRAGMA wal_checkpoint(TRUNCATE);");
  console.log("sqlite ready, idle");
  idle();
}
