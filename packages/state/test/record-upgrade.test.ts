import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RECORD_FROM, RECORD_STEPS, RecordDb, RecordProfile, STATE_SCHEMA, loadKurwa, openProfileState, planUpgrade, type KurwaStore, type RecordStateStore, type RecordStep } from '../src/index.js';
import { RECORD_SCHEMA, type RecordTableDef } from '../src/record-schema.js';
import { threeReplicas } from './cluster-procs.js';

// Schema upgrades inside the store (ADR 0001 §2.6), on the embedded store and on a cluster of three replicas.
const ADDON = process.env.DOP_KURWA_ADDON;
const BIN = process.env.DOP_TEST_KURWA_SERVER;
/** Store modules before 0.2.0 cannot copy a store: the upgrade then goes on only with DOP_STORE_RECORD_NO_BACKUP=accept, and without a copy. */
const COPIES = (() => { try { return !!ADDON && !!loadKurwa().Store.backup; } catch { return false; } })();
const tmp = () => mkdtempSync(join(tmpdir(), 'dop-upg-'));
const embedded = (more: Record<string, string> = {}) => ({ DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_KURWA_ADDON: ADDON!, ...more });
const quiet = { log: () => undefined };

/** The next schema: a new table, and two columns on tasks (a cached table), one of them with a default. */
const V = RECORD_SCHEMA.rows.userVersion;
const col = (name: string, o: Partial<RecordTableDef['cols'][number]> = {}) => ({ name, type: 'TEXT', notnull: false, dflt: null, ...o });
const next = (() => {
  const s = structuredClone(RECORD_SCHEMA.rows);
  s.userVersion = V + 1;
  s.sig = 'next';
  s.tables.find((t) => t.name === 'tasks')!.cols.push(col('area'), col('weight', { type: 'INTEGER', notnull: true, dflt: '3' }));
  s.tables.push({ name: 'snapshots', part: 'rows', pk: ['key'], id: 'hash', cols: [col('key', { notnull: true }), col('at', { type: 'INTEGER' })] });
  return s;
})();
const nothing: RecordStep[] = [{ to: V + 1, why: 'additions only' }];
const fill: RecordStep[] = [{ to: V + 1, why: 'the area of a task from its key', run: (db) => db.tx((w) => { for (const r of db.t('tasks').all()) if (r.area === null) w.update(db.t('tasks'), r, { area: String(r.key).split('-')[0] }); }) }];

describe('the steps', () => {
  it('there is one for every version since the record was made (a new version of record-schema.ts needs its step in record-upgrade.ts)', () => {
    const want = Array.from({ length: STATE_SCHEMA - RECORD_FROM.rows }, (_, i) => RECORD_FROM.rows + 1 + i);
    expect(RECORD_STEPS.rows.map((s) => s.to)).toEqual(want);
    for (const s of RECORD_STEPS.rows) expect(s.why.length).toBeGreaterThan(5);
  });
  it('a change that is not an addition is refused, unless a step takes care of it', () => {
    const had = { userVersion: V, tables: RECORD_SCHEMA.rows.tables.map((t) => ({ name: t.name, cols: t.cols.map((c) => c.name), pk: t.pk, id: t.id })) };
    expect(planUpgrade('rows', had, RECORD_SCHEMA.rows)).toBeUndefined();
    expect(() => planUpgrade('rows', had, next, [])).toThrow(new RegExp(`no step to version ${V + 1}`));
    expect(planUpgrade('rows', had, next, nothing)).toMatchObject({ from: V, to: V + 1, tables: ['snapshots'], columns: ['tasks.area', 'tasks.weight'] });
    const gone = structuredClone(next);
    const tasks = gone.tables.find((t) => t.name === 'tasks')!;
    tasks.cols = tasks.cols.filter((c) => c.name !== 'epic');
    tasks.cols.push(col('must', { notnull: true }));
    expect(() => planUpgrade('rows', had, gone, nothing)).toThrow(/column tasks\.must must have a value and has no default; column tasks\.epic is gone/);
    expect(planUpgrade('rows', had, gone, [{ ...nothing[0]!, handles: ['tasks.epic', 'tasks.must'] }])).toBeDefined();
  });
});

/** The upgrade on one store: from what this build wrote to the next schema. */
async function upgradeOn(s: RecordStateStore, kv: KurwaStore): Promise<void> {
  for (let i = 0; i < 40; i++) s.upsertTask({ key: `OPS-${i}`, workspace: 'acme', title: `t${i}`, state: 'New' });
  s.audit({ actor: 'dana', kind: 'before' });
  const db = (steps: RecordStep[], o: { readOnly?: string; before?: () => void } = {}) => new RecordDb(kv, 'rows', { schema: next, steps, log: (x) => log.push(x), ...(o.readOnly ? { readOnly: o.readOnly } : {}), beforeUpgrade: o.before ?? (() => { copies++; }) });
  const log: string[] = [];
  let copies = 0;
  // refused, and nothing changed: no step, a failed copy, a process that only reads
  expect(() => db([]).open()).toThrow(/nothing was changed/);
  expect(() => db(nothing, { before: () => { throw new Error('disk full'); } }).open()).toThrow(/disk full/);
  expect(() => db(nothing, { readOnly: 'a reader' }).open()).toThrow(/upgrades it at its start/);
  new RecordDb(kv, 'rows').open();
  // stopped in the middle of the step: the next start does it all
  expect(() => db([{ to: V + 1, why: 'stops', run: (d) => { d.tx((w) => { w.update(d.t('tasks'), d.t('tasks').get('OPS-7')!, { area: 'OPS' }); }); throw new Error('killed'); } }]).open()).toThrow('killed');
  const up = db(fill);
  expect(up.open()).toMatchObject({ fresh: false });
  expect(copies).toBe(2);
  expect(log).toHaveLength(1);
  expect(log[0]).toContain(`upgraded from schema ${V} to ${V + 1} (new: table snapshots, column tasks.area, column tasks.weight)`);
  up.tx((w) => { w.insert(up.t('snapshots'), { key: 'a', at: 5 }); });
  // opened again: nothing to do, everything there
  const again = db(fill);
  again.open();
  expect(copies).toBe(2);
  expect(again.t('tasks').all()).toHaveLength(40);
  expect(again.t('tasks').get('OPS-7')).toMatchObject({ area: 'OPS', weight: 3, title: 't7' });
  expect(again.t('snapshots').get('a')).toMatchObject({ at: 5 });
  // the build from before refuses the newer record
  expect(() => new RecordDb(kv, 'rows').open()).toThrow(/written by a newer dop/);
}

describe.skipIf(!ADDON)('an upgrade in the embedded store', () => {
  it('adds, fills, survives a stop on the way; the audit chain holds', async () => {
    const d = tmp();
    const s = openProfileState(d, 'acme', { env: embedded(), ...quiet }) as RecordStateStore;
    const p = RecordProfile.openAt(join(d, 'acme'))!;
    await upgradeOn(s, p.kv);
    expect(s.verifyAudit()).toMatchObject({ ok: true, rows: 1 });
    s.close();
  });

  it('a table and a column this build added: a copy of the store first, then upgraded at the start', async () => {
    const d = tmp(), backups = tmp();
    const open = (more: Record<string, string> = {}) => openProfileState(d, 'acme', { env: embedded({ DOP_BACKUP_DIR: backups, ...more }), ...quiet }) as RecordStateStore;
    const s = open();
    s.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'kept', state: 'New', epic: 'OPS-9' });
    const kv = RecordProfile.openAt(join(d, 'acme'))!.kv;
    // the record as a build without `deny` and without `tasks.epic` left it
    const m = JSON.parse(kv.get('row.m', 1)!.body) as { tables: { name: string; cols: string[] }[] };
    m.tables = m.tables.filter((t) => t.name !== 'deny');
    const tasks = m.tables.find((t) => t.name === 'tasks')!;
    tasks.cols = tasks.cols.filter((c) => c !== 'epic');
    const row = kv.ids('row.t.tasks')[0]!;
    const body = JSON.parse(kv.get('row.t.tasks', row)!.body) as Record<string, unknown>;
    delete body.epic;
    expect(kv.txn!([{ put: 'row.m', record: { id: 1, body: JSON.stringify(m) } }, { put: 'row.t.tasks', record: { id: row, body: JSON.stringify(body) } }]).ok).toBe(true);
    s.close();
    const t = open();
    const copies = readdirSync(backups).filter((n) => n.startsWith('acme-before-schema-'));
    expect(copies).toHaveLength(COPIES ? 1 : 0);
    if (COPIES) expect(readdirSync(join(backups, copies[0]!)).some((n) => n === 'snapshot' || n.startsWith('wal-'))).toBe(true);
    expect(t.getTask('OPS-1')).toMatchObject({ title: 'kept' });
    t.close();
    open().close();
    expect(readdirSync(backups)).toHaveLength(COPIES ? 1 : 0);
  });
});

describe.skipIf(!BIN || !ADDON)('an upgrade on the store cluster', () => {
  it('adds, fills, survives a stop on the way; the audit chain holds', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const d = tmp();
      const s = openProfileState(d, 'acme', { env: { DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_KURWA_ADDON: ADDON!, DOP_STORE_RECORD_NO_BACKUP: 'accept' }, ...quiet }) as RecordStateStore;
      await upgradeOn(s, RecordProfile.openAt(join(d, 'acme'))!.kv);
      expect(s.verifyAudit()).toMatchObject({ ok: true, rows: 1 });
      s.close();
    } finally { await cl.stop(); }
  }, 60_000);
});

// The tables each schema added, for the records an older build left: 29 the clusters of the DOP Cluster Agent, 30 the step journal
const ADDED: Record<number, string[]> = { 29: ['clusters', 'cluster_pictures'], 30: ['step_journal'] };
// …and the columns: 31 a conversation archived by hand, or kept (chat_about.archived_at, kept_at)
const ADDED_COLS: Record<number, string[]> = { 31: ['chat_about.archived_at', 'chat_about.kept_at'] };
const newer = (v: number) => Object.entries(ADDED).filter(([k]) => Number(k) > v).flatMap(([, t]) => t);
const newerCols = (v: number) => Object.entries(ADDED_COLS).filter(([k]) => Number(k) > v).flatMap(([, c]) => c);
const colGone = (v: number, table: string, col: string) => newerCols(v).includes(`${table}.${col}`);
/** The schema of a build of version `v`: no tables or columns of later versions. */
const schemaOf = (v: number) => {
  const s = structuredClone(RECORD_SCHEMA.rows);
  s.userVersion = v;
  s.sig = `v${v}`;
  s.tables = s.tables.filter((t) => !newer(v).includes(t.name));
  for (const t of s.tables) t.cols = t.cols.filter((c) => !colGone(v, t.name, c.name));
  return s;
};
/** The record's schema as a build of `v` wrote it. */
function asBuild(kv: KurwaStore, v: number): void {
  const m = JSON.parse(kv.get('row.m', 1)!.body) as { userVersion: number; tables: { name: string; cols: string[] }[] };
  m.userVersion = v;
  m.tables = m.tables.filter((t) => !newer(v).includes(t.name));
  for (const t of m.tables) t.cols = t.cols.filter((c) => !colGone(v, t.name, c));
  expect(kv.txn!([{ put: 'row.m', record: { id: 1, body: JSON.stringify(m) } }]).ok).toBe(true);
}
/** `v` → this build on one store: added, the rows from before kept, the new tables written; a build of `v` refuses the record then. */
function upgradeFrom(kv: KurwaStore, v: number, write: (db: RecordDb) => void, check: (db: RecordDb) => void): void {
  asBuild(kv, v);
  // the build of v reads its record as it was
  new RecordDb(kv, 'rows', { schema: schemaOf(v) }).open();
  const log: string[] = [];
  const db = new RecordDb(kv, 'rows', { log: (x) => log.push(x) });
  db.open();
  expect(log.join('\n')).toContain(`upgraded from schema ${v} to ${STATE_SCHEMA} (new: ${[...newer(v).sort().map((t) => `table ${t}`), ...newerCols(v).map((c) => `column ${c}`)].join(', ')})`);
  expect(db.t('tasks').get('OPS-1')).toMatchObject({ title: 'kept' });
  for (const t of newer(v)) expect(db.t(t).all()).toEqual([]);
  write(db);
  // run twice (a start stopped after the step): nothing more to do
  const again = new RecordDb(kv, 'rows', { log: (x) => log.push(x) });
  again.open();
  expect(log).toHaveLength(1);
  check(again);
  // an older image refuses the newer schema cleanly: nothing read, nothing written
  expect(() => new RecordDb(kv, 'rows', { schema: schemaOf(v) }).open()).toThrow(new RegExp(`written by a newer dop \\(schema ${STATE_SCHEMA}, this build knows ${v}\\)`));
  expect(JSON.parse(kv.get('row.m', 1)!.body)).toMatchObject({ userVersion: STATE_SCHEMA });
}
const had = (v: number) => ({ userVersion: v, tables: schemaOf(v).tables.map((t) => ({ name: t.name, cols: t.cols.map((c) => c.name), pk: t.pk, id: t.id })) });

const cluster = (db: RecordDb) => { db.tx((w) => { w.insert(db.t('clusters'), { workspace: 'acme', id: 'c_1', name: 'prod', created: 1, record: '{}', updated: 1 }); }); };
const clusterKept = (db: RecordDb) => { expect(db.t('clusters').get('acme', 'c_1')).toMatchObject({ name: 'prod' }); };

describe('schema 29: the clusters of the DOP Cluster Agent', () => {
  it('has its step (additions only)', () => {
    expect(RECORD_STEPS.rows.find((s) => s.to === 29)).toMatchObject({ why: expect.stringContaining('clusters') });
    expect(RECORD_STEPS.rows.find((s) => s.to === 29)!.run).toBeUndefined();
    expect(planUpgrade('rows', had(28), RECORD_SCHEMA.rows)).toMatchObject({ from: 28, to: STATE_SCHEMA, tables: expect.arrayContaining(['cluster_pictures', 'clusters']), columns: newerCols(28) });
  });

  it.skipIf(!ADDON)('a profile of 28 in the embedded store (as memState makes it) is upgraded at its start; the store then keeps clusters', () => {
    const d = tmp();
    const s = openProfileState(d, 'acme', { env: embedded(), ...quiet }) as RecordStateStore;
    s.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'kept', state: 'New' });
    upgradeFrom(RecordProfile.openAt(join(d, 'acme'))!.kv, 28, cluster, clusterKept);
    s.close();
    const t = openProfileState(d, 'acme', { env: embedded(), ...quiet }) as RecordStateStore;
    t.putCluster('acme', { id: 'c_2', name: 'stage', created: 2, record: '{"name":"stage"}' }, { actor: 'anna', kind: 'cluster.code', data: { cluster: 'stage' } });
    expect(t.listClusters('acme').map((c) => c.name)).toEqual(['prod', 'stage']);
    expect(t.verifyAudit()).toMatchObject({ ok: true });
    t.close();
  });

  it.skipIf(!BIN || !ADDON)('on the store cluster', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const d = tmp();
      const s = openProfileState(d, 'acme', { env: { DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_KURWA_ADDON: ADDON!, DOP_STORE_RECORD_NO_BACKUP: 'accept' }, ...quiet }) as RecordStateStore;
      s.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'kept', state: 'New' });
      upgradeFrom(RecordProfile.openAt(join(d, 'acme'))!.kv, 28, cluster, clusterKept);
      s.close();
    } finally { await cl.stop(); }
  }, 60_000);
});

// Schema 30: the step journal (SPEC §5.7.5), on a record a build of schema 29 (the live one) left
const journalRow = { task: 'OPS-1', plan_version: 1, step: 'change', n: 1, attempt: 0, session: 's1', tool: 'run', target: 'kube', tier: 'W0', args_hash: 'h', args: '{}', state: 'intent', intent_at: 1, fence: 1, expires: 9 };
const journal = (db: RecordDb) => { db.tx((w) => { w.insert(db.t('step_journal'), journalRow); }); };
const journalKept = (db: RecordDb) => { expect(db.t('step_journal').get('OPS-1', 1, 'change', 1)).toMatchObject({ tool: 'run', state: 'intent' }); };

describe('schema 30: the step journal', () => {
  it('has its step (additions only: no row of before is touched)', () => {
    expect(RECORD_STEPS.rows.find((s) => s.to === 30)).toMatchObject({ why: expect.stringContaining('step_journal') });
    expect(RECORD_STEPS.rows.find((s) => s.to === 30)!.run).toBeUndefined();
    expect(RECORD_STEPS.rows.find((s) => s.to === 30)!.handles).toBeUndefined();
    expect(planUpgrade('rows', had(29), RECORD_SCHEMA.rows)).toEqual({ from: 29, to: STATE_SCHEMA, tables: ['step_journal'], columns: newerCols(29), steps: RECORD_STEPS.rows.filter((s) => s.to > 29) });
  });

  it.skipIf(!ADDON)('a profile of 29 in the embedded store is upgraded at its start, its rows kept; the store then journals', () => {
    const d = tmp();
    const s = openProfileState(d, 'acme', { env: embedded(), ...quiet }) as RecordStateStore;
    s.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'kept', state: 'New' });
    s.putCluster('acme', { id: 'c_1', name: 'prod', created: 1, record: '{}' });
    s.audit({ task: 'OPS-1', actor: 'anna', kind: 'note', data: { x: 1 } });
    upgradeFrom(RecordProfile.openAt(join(d, 'acme'))!.kv, 29, journal, journalKept);
    s.close();
    const t = openProfileState(d, 'acme', { env: embedded(), ...quiet }) as RecordStateStore;
    expect(t.listClusters('acme').map((c) => c.name)).toEqual(['prod']);
    expect(t.verifyAudit()).toMatchObject({ ok: true });
    const c = t.claimStep('OPS-1#1#change', 'core-1', 60_000);
    expect(t.journalIntent({ key: 'OPS-1#1#change', owner: 'core-1', fence: c.fence, task: 'OPS-1', planVersion: 1, step: 'change' }, { attempt: 0, session: 's2', tool: 'run', tier: 'W0', argsHash: 'h2', args: '{}' })).toBe(2);
    t.close();
  });

  it.skipIf(!BIN || !ADDON)('on the store cluster', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const d = tmp();
      const s = openProfileState(d, 'acme', { env: { DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_KURWA_ADDON: ADDON!, DOP_STORE_RECORD_NO_BACKUP: 'accept' }, ...quiet }) as RecordStateStore;
      s.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'kept', state: 'New' });
      upgradeFrom(RecordProfile.openAt(join(d, 'acme'))!.kv, 29, journal, journalKept);
      s.close();
    } finally { await cl.stop(); }
  }, 60_000);
});

// Schema 31: a conversation archived by hand or kept (chat_about.archived_at, kept_at), on a record a build of 30 left
const talk = (db: RecordDb) => {
  // the row from before reads as not archived
  expect(db.t('chat_about').get('acme', 'c1')).toMatchObject({ archived_at: null, kept_at: null });
  db.tx((w) => { w.update(db.t('chat_about'), db.t('chat_about').get('acme', 'c1')!, { archived_at: 5 }); });
};
const talkKept = (db: RecordDb) => { expect(db.t('chat_about').get('acme', 'c1')).toMatchObject({ context: 'task:OPS-1', archived_at: 5, kept_at: null }); };

describe('schema 31: a conversation archived by hand', () => {
  it('is this build\'s schema, with its step (additions only)', () => {
    expect(STATE_SCHEMA).toBe(31);
    expect(RECORD_STEPS.rows.find((s) => s.to === 31)).toMatchObject({ why: expect.stringContaining('archived_at') });
    expect(RECORD_STEPS.rows.find((s) => s.to === 31)!.run).toBeUndefined();
    expect(planUpgrade('rows', had(30), RECORD_SCHEMA.rows)).toEqual({ from: 30, to: 31, tables: [], columns: ['chat_about.archived_at', 'chat_about.kept_at'], steps: [RECORD_STEPS.rows.find((s) => s.to === 31)] });
  });

  it.skipIf(!ADDON)('a profile of 30 in the embedded store is upgraded at its start; its conversations stay, not archived, and can be archived', () => {
    const d = tmp();
    const s = openProfileState(d, 'acme', { env: embedded(), ...quiet }) as RecordStateStore;
    s.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'kept', state: 'New' });
    s.addChatMessage({ workspace: 'acme', chat: 'c1', by: 'anna', role: 'person', text: 'why?' });
    s.setChatContext('acme', 'c1', 'anna', 'task:OPS-1');
    upgradeFrom(RecordProfile.openAt(join(d, 'acme'))!.kv, 30, talk, talkKept);
    s.close();
    const t = openProfileState(d, 'acme', { env: embedded(), ...quiet }) as RecordStateStore;
    expect(t.listChats('acme', 'anna')).toMatchObject([{ id: 'c1', context: 'task:OPS-1', archivedAt: 5 }]);
    t.setChatArchived('acme', 'c1', 'anna', null);
    expect(t.chatArchive('acme', 'c1')).toMatchObject({ keptAt: expect.any(Number) });
    t.close();
  });
});
