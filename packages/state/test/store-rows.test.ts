import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ConfigStore, PeopleStore, SqliteStateStore, exportRows, hashId, loadKurwa, rowParts, rowTables, rowsDigest, dualParts, readParts, type KurwaStore } from '../src/index.js';

// Parts rows and config (store-rows.ts): every table of state.db and config.db as rows in the store. Runs with the
// store module (DOP_KURWA_ADDON) of step 0 or newer (transactions).
const ADDON = process.env.DOP_KURWA_ADDON;
const TXN = !!ADDON && typeof (loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store as unknown as { prototype: Record<string, unknown> }).prototype.txn === 'function';
const env = (parts = 'audit,rows,config') => ({ DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: parts, ...(ADDON ? { DOP_KURWA_ADDON: ADDON } : {}) });
const quiet = { shadowMs: 0, log: () => undefined };
const dir = () => mkdtempSync(join(tmpdir(), 'dop-rows-'));
const person = { kind: 'person' as const, by: 'anna' };

/** Writes through most of the state store's areas. */
function fill(s: SqliteStateStore, n = 1) {
  for (let i = 0; i < n; i++) {
    const key = `T-${i}`;
    s.upsertTask({ key, workspace: 'acme', title: `task ${i}`, state: 'New', playbook: 'p', env: 'dev', tier: 'W0' });
    s.addPlan(key, [{ id: 's1', do: 'look', tier: 'R' }, { id: 's2', do: 'fix', tier: 'W1' }]);
    s.setStep({ task: key, step: 's1', planVersion: 1, tier: 'R', state: 'done', result: { ok: true, n: 1.5 } });
    s.approve({ task: key, step: 's2', planVersion: 1, decision: 'approved', by: 'anna' });
    s.setTaskState(key, 'Planned');
    s.audit({ task: key, actor: 'anna', kind: 'api.call', data: { i } });
    s.markSeen('poller-push', `k${i}`);
    s.addSpend(key, 0.25);
    s.tagTask(key, 'deploy');
    s.addChatMessage({ workspace: 'acme', chat: `c${i}`, by: 'anna', role: 'person', text: `hello ${i}` });
    s.upsertFinding({ workspace: 'acme', key: `f${i}`, kind: 'flow', title: 'slow', figure: 2, data: { x: 1 }, proposal: 'speed up', hours: 1 });
  }
  const w = s.addWork({ workspace: 'acme', title: 'work', links: [], status: 'running', createdBy: 'coordinator', key: 'board-key' });
  s.appendWorkLog(w.item.id, [{ at: 1, stream: 'out', text: 'line' }], { lines: 100, bytes: 10_000 });
  s.addDecision({ workspace: 'acme', title: 'Pick', question: 'Which?', options: [{ id: 'a', label: 'A' }], allowText: false, urgency: 'low', answerers: [], createdBy: 'coordinator', tags: [] });
  const k = s.knowledge('acme');
  k.addFact({ node: 'service:billing', text: 'Billing deploys only through Argo CD', status: 'confirmed', source: person });
  k.putFile({ service: 'billing', repo: 'r', path: 'README.md', sha: 'x', commit: 'c', bytes: 10, chunks: [{ heading: 'Deploy', text: 'run the pipeline to deploy billing' }] });
}

describe('rows parts: the settings', () => {
  it('are parts of the double write, not of the read switch', () => {
    expect(rowParts(env())).toEqual(new Set(['rows', 'config']));
    expect(rowParts({ DOP_STORE_DUAL: 'rows' })).toEqual(new Set());
    expect(dualParts(env())).toEqual(new Set(['audit']));
    expect(dualParts(env('rows'))).toEqual(new Set());
    expect(readParts({ ...env(), DOP_STORE_READ: 'rows' }).held.rows).toMatch(/record mode/);
  });

  it('keys every table: its integer key, a hash of another key, the FTS tables and its own left out', () => {
    const s = new SqliteStateStore(':memory:');
    const t = new Map(rowTables(s.db).map((x) => [x.name, x]));
    expect(t.get('audit')).toMatchObject({ id: 'int', pk: ['seq'] });
    expect(t.get('tasks')).toMatchObject({ id: 'hash', pk: ['key'] });
    expect(t.get('seen')).toMatchObject({ id: 'hash', pk: ['source', 'id'] });
    expect(t.get('chat')).toMatchObject({ id: 'int' });
    expect([...t.keys()].some((n) => n.includes('_fts'))).toBe(false);
    expect([...t.values()].filter((x) => x.id === 'rowid').map((x) => x.name)).toEqual([]);
    expect(t.size).toBeGreaterThan(40);
    expect(hashId(['a'])).toBe(hashId(['a']));
    expect(hashId(['a'])).not.toBe(hashId(['b']));
    expect(hashId(['a'])).toBeLessThanOrEqual(2 ** 52);
    s.close();
  });
});

describe.skipIf(!TXN)('rows parts with the embedded store', () => {
  it('copies every table, follows every write, verifies every row and makes the same file again', async () => {
    const d = dir();
    const file = join(d, 'state.db');
    const s = new SqliteStateStore(file, { env: env(), ...quiet });
    const rep = s.rowMigrations.find((r) => r.part === 'rows')!;
    expect(rep).toMatchObject({ result: 'copied', ok: true });
    fill(s, 5);
    // a write of another process (no mirror of its own): the triggers keep it in the outbox
    const raw = new DatabaseSync(file);
    raw.prepare("INSERT INTO deny (key, reason, at) VALUES (?, 'by hand', 1)").run('job\u0000with-nul');
    raw.close();
    s.storeMirror()!.drain();
    const rm = s.storeMirror()!.rowsMirrors().find((r) => r.part === 'rows')!;
    expect(rm.backlog()).toBe(0);
    const v = rm.verifyAll();
    expect(v.problems).toEqual([]);
    expect(v.ok).toBe(true);
    const h = s.storeHealth() as { rows?: { part: string; open: boolean; tables: number }[] };
    expect(h.rows?.[0]).toMatchObject({ part: 'rows', open: true });
    // made again from the store alone
    const out = join(d, 'export.db');
    const ex = await exportRows(s.storeMirror()!.kv, 'row', out);
    expect(ex.userVersion).toBe(Number((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version));
    const back = new DatabaseSync(out);
    expect(rowsDigest(back)).toEqual(rowsDigest(s.db));
    // the FTS rows were made again: the copy searches as the file does
    const hits = (db: DatabaseSync) => db.prepare("SELECT rowid FROM knowledge_chunks_fts WHERE knowledge_chunks_fts MATCH 'pipeline'").all().length;
    expect(hits(back)).toBe(1);
    expect(hits(back)).toBe(hits(s.db));
    back.close();
    const again = new SqliteStateStore(out);
    expect(again.verifyAudit()).toMatchObject({ ok: true });
    expect(again.getTask('T-3')?.state).toBe('Planned');
    expect(again.isDenied(['job\u0000with-nul'])?.reason).toBe('by hand');
    expect(again.knowledge('acme').listFacts().length).toBe(1);
    again.close();
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  it('at the next start verifies instead of copying; a store that went apart is copied again; a new table is copied as it comes', () => {
    const d = dir();
    const file = join(d, 'state.db');
    let s = new SqliteStateStore(file, { env: env('rows'), ...quiet });
    fill(s, 2);
    s.close();
    s = new SqliteStateStore(file, { env: env('rows'), ...quiet });
    expect(s.rowMigrations[0]).toMatchObject({ part: 'rows', result: 'already', ok: true });
    // the store loses a row behind dop's back
    const kv = s.storeMirror()!.kv;
    const id = kv.ids('row.t.tasks')[0]!;
    kv.txn!([{ delete: 'row.t.tasks', id }]);
    s.close();
    s = new SqliteStateStore(file, { env: env('rows'), ...quiet });
    expect(s.rowMigrations[0]).toMatchObject({ result: 'copied', ok: true });
    // a table made later (another build's migration), with a blob, a whole real and a NUL in a text
    s.db.exec('CREATE TABLE later (id INTEGER PRIMARY KEY, b BLOB, r REAL, t TEXT)');
    s.db.prepare('INSERT INTO later (b, r, t) VALUES (?, ?, ?)').run(Buffer.from([0, 1, 2, 255]), 2, 'a\u0000b');
    s.audit({ actor: 'anna', kind: 'api.call', data: {} });
    const rm = s.storeMirror()!.rowsMirrors()[0]!;
    expect(rm.verifyAll()).toMatchObject({ ok: true });
    const body = JSON.parse(s.storeMirror()!.kv.get('row.t.later', 1)!.body) as Record<string, unknown>;
    expect(body).toEqual({ id: 1, b: { $b: Buffer.from([0, 1, 2, 255]).toString('base64') }, r: { $r: 2 }, t: 'a\u0000b' });
    s.close();
    // the part off: its triggers and outbox go
    s = new SqliteStateStore(file, { env: env('audit'), ...quiet });
    expect(s.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'rec\\_%' ESCAPE '\\'").get()).toEqual({ n: 1 }); // rec_sync is kept, emptied
    expect(s.db.prepare("SELECT count(*) AS n FROM rec_sync WHERE part = 'rows'").get()).toEqual({ n: 0 });
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  it('keeps config.db through the state store of its profile, whichever opens first; its secrets stay as they are (sealed)', async () => {
    const d = dir();
    const prev = { ...process.env };
    Object.assign(process.env, env());
    try {
      const cfg = new ConfigStore(join(d, 'config.db'));
      cfg.setMeta('imported', 'yes');
      const people = new PeopleStore(cfg.db, 'acme', () => Buffer.alloc(32, 7));
      void people;
      const s = new SqliteStateStore(join(d, 'state.db'), { env: env(), ...quiet });
      const rep = s.storeMirror()!.rowsMirrors().find((r) => r.part === 'config')!;
      expect(rep).toBeDefined();
      cfg.batch(() => cfg.setMeta('later', 'v'));
      const v = rep.verifyAll();
      expect(v).toMatchObject({ ok: true });
      const out = join(d, 'config.export.db');
      await exportRows(s.storeMirror()!.kv, 'cfg', out);
      const back = new DatabaseSync(out);
      expect(rowsDigest(back)).toEqual(rowsDigest(cfg.db));
      back.close();
      cfg.close();
      s.close();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
      Object.assign(process.env, prev);
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('measures: the copy and the apply of a profile-sized file', () => {
    const d = dir();
    const file = join(d, 'state.db');
    const plain = new SqliteStateStore(file);
    const t0 = performance.now();
    for (let i = 0; i < 20_000; i++) plain.markSeen('poller-push', `id-${i}`);
    fill(plain, 200);
    const fillMs = performance.now() - t0;
    const tp = performance.now();
    for (let i = 0; i < 500; i++) plain.upsertTask({ key: `P-${i}`, workspace: 'acme', title: 'n', state: 'New' });
    const plainMs = (performance.now() - tp) / 500;
    plain.close();
    const rss0 = process.memoryUsage().rss;
    const t1 = performance.now();
    const s = new SqliteStateStore(file, { env: env('rows'), ...quiet });
    const copyMs = performance.now() - t1;
    const t2 = performance.now();
    for (let i = 0; i < 500; i++) s.upsertTask({ key: `N-${i}`, workspace: 'acme', title: 'n', state: 'New' });
    const writeMs = (performance.now() - t2) / 500;
    process.stdout.write(`ROWS-MEASURE rows=${s.rowMigrations[0]!.ok} fillMs=${fillMs.toFixed(0)} copyMs=${copyMs.toFixed(0)} writeMsEach=${writeMs.toFixed(3)} sqliteOnlyMsEach=${plainMs.toFixed(3)} addedRssMb=${((process.memoryUsage().rss - rss0) / 1048576).toFixed(1)}\n`);
    expect(s.storeMirror()!.rowsMirrors()[0]!.verifyAll().ok).toBe(true);
    s.close();
    rmSync(d, { recursive: true, force: true });
  }, 180_000);
});

void (null as unknown as KurwaStore);
