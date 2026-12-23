// A synthetic ×N copy of a state.db: every row of every table N times, keys suffixed (~k) and ids shifted so that
// relations stay inside each copy; the audit chain is appended and re-hashed like core does, so it still verifies.
//   node times10.mjs <state.db> [N=10]     (run with the image's node: it imports the state package's hash)
import { DatabaseSync } from 'node:sqlite';
const [file, nArg] = process.argv.slice(2);
const N = Number(nArg ?? 10);
const { canonicalJson, sha256 } = await import('/app/packages/state/dist/hash.js');
const db = new DatabaseSync(file);
const OFF = 10_000_000;
const TEXT = new Set(['key', 'task', 'chat', 'once', 'node', 'item', 'path', 'repo', 'component', 'a', 'name', 'context', 'cluster_task', 'id', 'parent', 'target', 'source_key']);
const INT = new Set(['item', 'fact', 'finding', 'parent', 'decision', 'ref']);
const SKIP = (t) => t === 'sqlite_sequence' || t.startsWith('store_') || t.includes('_fts') || t === 'audit';
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name).filter((t) => !SKIP(t));
db.exec('BEGIN');
// in SQL, not through bindings: some keys hold NUL characters (decisions.once), which a bound string would cut
const q = (n) => `"${n.replace(/"/g, '""')}"`;
for (const t of tables) {
  const cols = db.prepare(`PRAGMA table_info(${q(t)})`).all();
  const n = Number(db.prepare(`SELECT count(*) AS n FROM ${q(t)}`).get().n);
  if (!n) continue;
  db.exec(`CREATE TEMP TABLE orig AS SELECT * FROM ${q(t)}`);
  for (let k = 1; k < N; k++) {
    const expr = cols.map((c) => {
      const x = q(c.name);
      const intPk = c.pk && /INT/i.test(c.type);
      const parts = [];
      if (TEXT.has(c.name)) parts.push(`WHEN typeof(${x}) = 'text'${c.name === 'context' ? ` AND ${x} <> 'question'` : ''} THEN ${x} || '~${k}'`);
      if (intPk || INT.has(c.name)) parts.push(`WHEN typeof(${x}) = 'integer' THEN ${x} + ${k * OFF}`);
      return parts.length ? `CASE ${parts.join(' ')} ELSE ${x} END` : x;
    });
    db.exec(`INSERT INTO ${q(t)} (${cols.map((c) => q(c.name)).join(', ')}) SELECT ${expr.join(', ')} FROM orig`);
  }
  db.exec('DROP TABLE temp.orig');
  console.log(`${t}: ${n} -> ${n * N}`);
}
for (const [fts, cols] of [['knowledge_chunks_fts', ['heading', 'text']], ['knowledge_facts_fts', ['text']]]) {
  const n = Number(db.prepare(`SELECT count(*) AS n FROM ${fts}`).get().n);
  db.exec(`CREATE TEMP TABLE orig AS SELECT rowid AS r, ${cols.join(', ')} FROM ${fts}`);
  for (let k = 1; k < N; k++) db.exec(`INSERT INTO ${fts} (rowid, ${cols.join(', ')}) SELECT r + ${k * OFF}, ${cols.join(', ')} FROM orig`);
  db.exec('DROP TABLE temp.orig');
  console.log(`${fts}: ${n} -> ${n * N}`);
}
const audit = db.prepare('SELECT * FROM audit ORDER BY seq').all();
let last = audit.at(-1);
const ains = db.prepare('INSERT INTO audit (seq, at, task, actor, kind, data, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
let seq = Number(last.seq), prev = String(last.hash);
for (let k = 1; k < N; k++) for (const r of audit) {
  const base = { seq: ++seq, at: Number(r.at), task: r.task === null ? null : `${r.task}~${k}`, actor: r.actor, kind: r.kind, data: JSON.parse(r.data), prev };
  const hash = sha256(canonicalJson(base));
  ains.run(base.seq, base.at, base.task, base.actor, base.kind, canonicalJson(base.data), prev, hash);
  prev = hash;
}
console.log(`audit: ${audit.length} -> ${seq}`);
db.exec('COMMIT');
db.close();
