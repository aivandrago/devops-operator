import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { FtsTerms, SEARCH_EVAL_QUERIES, SqliteStateStore, StoreMirror, chainKeys, dualParts, readParts, loadKurwa, openWorkspaceState, searchEval, type ChainHealth, type KurwaStore } from '../src/index.js';
import { DEDUP_SETS, SESSION_EVENTS, leanSessions } from '../src/store-mirror.js';
import { DualKnowledgeStore } from '../src/knowledge-dual.js';

// The embedded store is a native module built elsewhere; these tests run when DOP_KURWA_ADDON names it.
const ADDON = process.env.DOP_KURWA_ADDON;
// the pollers part needs a store module with schemas (KurwaDB ADR 0017 step 0); an older one leaves the part off
const STEP0 = !!ADDON && typeof (loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store as unknown as { prototype: Record<string, unknown> }).prototype.schemaSet === 'function';
// the dedup part needs key sets (ADR 0017 step 2)
const SETS = !!ADDON && typeof (loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store as unknown as { prototype: Record<string, unknown> }).prototype.setMark === 'function';
// bodies on disk, no field index, pages as JSON parts and chain checkpoints (store ADR 0017 §5.1)
const COLD = !!ADDON && (() => { const d = mkdtempSync(join(tmpdir(), 'lean-')); const kv = loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store.open(d); try { return leanSessions(kv); } finally { kv.close(); rmSync(d, { recursive: true, force: true }); } })();
const MODEL = process.env.DOP_EMBED_MODEL;
const env = (more: Record<string, string> = {}) => ({ DOP_STORE: 'kurwa-dual', ...(ADDON ? { DOP_KURWA_ADDON: ADDON } : {}), ...more });
const person = { kind: 'person' as const, by: 'anna' };
const agent = { kind: 'agent' as const, by: 'dop' };
const dir = () => mkdtempSync(join(tmpdir(), 'dop-dual-'));
const quiet = { shadowMs: 0, log: () => undefined };
const triggers = (s: SqliteStateStore) => (s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'store_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

/** Some knowledge of every kind the double write follows: facts with history, learned nodes and edges. */
function fill(s: SqliteStateStore, ws = 'acme') {
  const k = s.knowledge(ws);
  const a = k.addFact({ node: 'service:billing', text: 'Billing deploys only through Argo CD', status: 'confirmed', source: person });
  const p = k.addFact({ node: 'service:billing', text: 'Billing invoices are sent at midnight', status: 'proposed', source: agent });
  k.addFact({ node: 'service:web', text: 'The web tier runs on nginx behind the proxy', status: 'confirmed', source: person, always: true });
  k.decideFact(p.id, 'confirmed', 'anna');
  k.updateFact(a.id, { text: 'Billing deploys through Flux now' }, 'anna');
  const n = k.upsertLearned({ kind: 'node', type: 'service', name: 'billing', title: 'Billing', node: 'service:billing', status: 'review', confidence: 0.6, source: { kind: 'task', ref: 'T-1', title: 'deploy', at: 1 }, by: 'dop' });
  k.upsertLearned({ kind: 'edge', type: 'service', name: 'billing', title: 'Billing uses web', node: 'service:billing', rel: 'uses', target: 'service:web', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'T-1', title: 'deploy', at: 1 }, by: 'dop' });
  k.decideLearned(n.item.id, 'anna', { to: 'accepted', title: 'Billing service' });
  return { a, p, n: n.item };
}

/** Every read of the knowledge store once (each is compared with the store's answer). */
function readAll(s: SqliteStateStore, ws = 'acme') {
  const k = s.knowledge(ws);
  const facts = k.listFacts();
  for (const f of facts) { k.getFact(f.id); k.history(f.id); }
  k.listFacts({ nodes: ['service:billing'], status: ['confirmed'] });
  k.alwaysOn(['service:web', 'service:billing']);
  const learned = k.listLearned();
  for (const l of learned) { k.getLearned(l.id); k.learnedByKey(l.key); k.learnedHistory(l.id); }
  k.listLearned({ status: ['accepted'], kind: 'edge' });
  k.search({ text: 'billing deploys', nodes: ['service:billing', 'service:web'], limit: 5 });
  return { facts, learned };
}

describe('the double-write switch', () => {
  it('is off unless DOP_STORE=kurwa-dual; parts not ready yet are refused', () => {
    expect(dualParts({})).toBeUndefined();
    expect(dualParts({ DOP_STORE: 'kurwa' })).toBeUndefined();
    expect([...dualParts({ DOP_STORE: 'kurwa-dual' })!]).toEqual(['knowledge']);
    expect([...dualParts({ DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: 'knowledge,spend' })!]).toEqual(['knowledge', 'spend']);
    expect([...dualParts({ DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: 'knowledge,spend,audit' })!]).toEqual(['knowledge', 'spend', 'audit']);
    expect(() => dualParts({ DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: 'knowledge,nope' })).toThrow(/nope/);
  });
  it('a store that cannot be loaded leaves dop on SQLite, with the reason in Health', () => {
    const s = openWorkspaceState(dir(), 'acme', { env: { DOP_STORE: 'kurwa-dual', DOP_KURWA_ADDON: '/nonexistent/kurwa' }, ...quiet });
    expect(s.knowledge('acme')).not.toBeInstanceOf(DualKnowledgeStore);
    fill(s);
    expect(s.storeHealth()).toMatchObject({ mode: 'dual', open: false, error: expect.stringMatching(/cannot be opened/) });
    s.close();
  });
});

describe.skipIf(!ADDON)('knowledge written to both stores (DOP_STORE=kurwa-dual)', () => {
  it('copies what SQLite has at the first start, verifies it and records it in audit; the next start only verifies', () => {
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {} });
    fill(plain);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    expect(s.knowledge('acme')).toBeInstanceOf(DualKnowledgeStore);
    const [m] = s.migrations;
    expect(m).toMatchObject({ part: 'knowledge', result: 'copied', ok: true });
    expect(m!.counts).toMatchObject({ knowledge_facts: { sqlite: 3, store: 3 }, knowledge_learned: { sqlite: 2, store: 2 }, knowledge_facts_hist: { sqlite: 5, store: 5 }, knowledge_learned_hist: { sqlite: 3, store: 3 } });
    for (const h of Object.values(m!.hashes)) expect(h.store).toBe(h.sqlite);
    expect(m!.searches!.same).toBe(m!.searches!.compared);
    expect(s.auditRows(1, 100).filter((r) => r.kind === 'store.migrate').map((r) => r.data)).toMatchObject([{ part: 'knowledge', result: 'copied', ok: true }]);
    expect(triggers(s)).toEqual(['store_kf_d', 'store_kf_i', 'store_kf_u', 'store_kl_d', 'store_kl_i', 'store_kl_u']);
    s.close();
    const again = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    expect(again.migrations[0]).toMatchObject({ result: 'already', ok: true });
    expect(again.auditRows(1, 100).filter((r) => r.kind === 'store.migrate')).toHaveLength(1);
    again.close();
  });

  it('every write reaches the store; every read is compared and agrees', () => {
    let t = 1_797_000_000_000;
    const s = openWorkspaceState(dir(), 'acme', { env: env(), now: () => t, ...quiet });
    const { a } = fill(s);
    t += 10;
    const k = s.knowledge('acme');
    k.markRead('fact', [a.id]);
    k.decideFact(a.id, 'retired', 'anna');
    const f2 = k.addFact({ node: 'service:web', text: 'Freeze of the web until Friday', status: 'confirmed', source: person, expires: t + 1000 });
    k.combine({ action: 'archive', items: [`F${f2.id}`], by: 'anna' });
    readAll(s);
    const h = s.storeHealth()!;
    expect(h).toMatchObject({ mode: 'dual', open: true, errors: 0, backlog: 0 });
    if (!('shadow' in h)) throw new Error('not open');
    expect(h.shadow.compared).toBeGreaterThan(15);
    expect(h.shadow.diffs).toBe(0);
    expect(h.searches.compared).toBeGreaterThan(0);
    expect(h.ops.count).toBeGreaterThan(0);
    expect(h.memory.docs).toBe(6);
    expect(h.flipEligibleAt).toBe(h.shadow.since + 7 * 86_400_000);
    s.close();
  });

  it('a write by another process (the store held here) reaches the store through the outbox', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    fill(s);
    const other = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    expect(other.knowledge('acme')).not.toBeInstanceOf(DualKnowledgeStore);
    expect(other.storeHealth()).toMatchObject({ open: false, error: expect.stringMatching(/held by another/) });
    other.knowledge('acme').addFact({ node: 'service:ops', text: 'Second process fact about runners', status: 'confirmed', source: person });
    other.knowledge('acme').upsertLearned({ kind: 'node', type: 'host', name: 'runner', title: 'Runner', node: 'host:runner', status: 'review', confidence: 0.5, source: { kind: 'task', ref: 'T-2', title: 'x', at: 1 }, by: 'dop' });
    other.close();
    expect((s.storeHealth() as { backlog: number }).backlog).toBeGreaterThan(0);
    readAll(s);
    const h = s.storeHealth() as { backlog: number; shadow: { diffs: number }; memory: { docs: number } };
    expect(h.backlog).toBe(0);
    expect(h.shadow.diffs).toBe(0);
    expect(h.memory.docs).toBe(7);
    s.close();
  });

  it('a difference is counted, named and kept across restarts', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    const { a } = fill(s);
    // the store's copy of one fact goes wrong behind dop's back
    const m = (s as unknown as { mirror: StoreMirror }).mirror;
    const r = m.factRow(a.id)!;
    m.kv.put('rec.facts', [{ id: a.id, body: JSON.stringify({ ...r, text: 'something else' }), fields: { ws: 'acme' } }]);
    s.knowledge('acme').getFact(a.id);
    const h = s.storeHealth() as { shadow: { diffs: number; recent: { what: string; key: string }[]; byKind: Record<string, { diffs: number }> } };
    expect(h.shadow.diffs).toBe(1);
    expect(h.shadow.recent[0]).toMatchObject({ what: 'fact', key: `acme:${a.id}` });
    expect(h.shadow.byKind.fact!.diffs).toBe(1);
    s.close();
    const again = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    // the restart verified, found the copy wrong (one more difference) and copied it again; the count stays
    expect(again.migrations[0]).toMatchObject({ ok: true, result: 'copied' });
    const h2 = again.storeHealth() as { shadow: { diffs: number; recent: { what: string }[]; lastDiffAt?: number }; flipEligibleAt: number };
    expect(h2.shadow.diffs).toBe(2);
    expect(h2.shadow.recent[0]!.what).toBe('verify:knowledge');
    expect(h2.flipEligibleAt).toBe(h2.shadow.lastDiffAt! + 7 * 86_400_000);
    again.close();
  });

  it('migrate-store: a dry run writes nothing; a second run is "already"; with the switch off the triggers go and the next switch-on copies again', () => {
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {} });
    fill(plain);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    const before = (s.storeHealth() as { memory: { docs: number; chainRows: number } }).memory;
    const [dry] = s.migrateStore({ dryRun: true, force: true });
    expect(dry).toMatchObject({ result: 'would copy', dryRun: true, ok: true });
    expect(dry!.counts.knowledge_facts).toEqual({ sqlite: 3, store: 3 });
    expect((s.storeHealth() as { memory: { docs: number; chainRows: number } }).memory).toMatchObject(before);
    expect(s.migrateStore()[0]).toMatchObject({ result: 'already', ok: true });
    expect((s.storeHealth() as { memory: { chainRows: number } }).memory.chainRows).toBe(before.chainRows);
    s.close();
    // the switch off: SQLite alone, no triggers, no record of the copy
    const off = openWorkspaceState(d, 'acme', { env: {} });
    expect(triggers(off)).toEqual([]);
    expect(off.db.prepare("SELECT name FROM sqlite_master WHERE name = 'store_outbox'").get()).toBeUndefined();
    off.knowledge('acme').addFact({ node: 'service:ops', text: 'Written while the switch was off', status: 'confirmed', source: person });
    off.close();
    // on again: copied again; the history chains continue after the rows they had
    const on = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    expect(on.migrations[0]).toMatchObject({ result: 'copied', ok: true });
    expect(on.migrations[0]!.counts.knowledge_facts_hist).toEqual({ sqlite: 6, store: 6 });
    readAll(on);
    expect((on.storeHealth() as { shadow: { diffs: number } }).shadow.diffs).toBe(0);
    on.close();
  });

  it('a copy cut short (the store fails mid-copy) leaves SQLite untouched and is made whole by the next run', () => {
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {} });
    fill(plain);
    plain.close();
    const db = new DatabaseSync(join(d, 'acme', 'state.db'));
    const mod = loadKurwa({ DOP_KURWA_ADDON: ADDON! });
    const raw = mod.Store.open(join(d, 'acme', 'kurwa'), { durability: 'group' }) as unknown as KurwaStore;
    let calls = 0;
    const flaky = new Proxy(raw, { get: (t, p, r) => (p === 'chainImportMany' ? (...a: unknown[]) => { if (++calls === 2) throw new Error('disk full'); return (t.chainImportMany as (...x: unknown[]) => number).apply(t, a); } : Reflect.get(t, p, r)) });
    const m = new StoreMirror(db, flaky as KurwaStore, new Set(['knowledge']), { dir: join(d, 'acme', 'kurwa'), vectors: false, shadowMs: 0 });
    const rep = m.migrate('knowledge');
    expect(rep).toMatchObject({ result: 'failed', ok: false });
    expect(rep.problems.join()).toMatch(/disk full/);
    expect(m.health()).toMatchObject({ open: false, error: expect.stringMatching(/disk full/) });
    // SQLite: no trigger, no record of a copy; the store holds a part of the history
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'store_%'").all()).toEqual([]);
    expect(raw.chainLast('knowledge.facts').seq).toBe(5);
    expect(raw.chainLast('knowledge.learned').seq).toBe(0);
    raw.close();
    db.close();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    expect(s.migrations[0]).toMatchObject({ result: 'copied', ok: true });
    expect(s.migrations[0]!.counts.knowledge_learned_hist).toEqual({ sqlite: 3, store: 3 });
    readAll(s);
    expect((s.storeHealth() as { shadow: { diffs: number } }).shadow.diffs).toBe(0);
    s.close();
  });

  it('a store ahead of the file (an older state.db restored) is refused, named, and dop goes on with SQLite', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    fill(s);
    s.backup(join(d, 'old.db'));
    s.knowledge('acme').addFact({ node: 'service:ops', text: 'Written after the backup', status: 'confirmed', source: person });
    s.close();
    // restore the older file: its history is shorter than the store's chain, and its last rows differ
    for (const x of ['state.db-wal', 'state.db-shm']) rmSync(join(d, 'acme', x), { force: true });
    renameSync(join(d, 'old.db'), join(d, 'acme', 'state.db'));
    const back = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    expect(back.migrations[0]).toMatchObject({ ok: false, result: 'failed' });
    expect(back.migrations[0]!.problems.join()).toMatch(/not the start of the file's|move the store directory aside/);
    expect(back.storeHealth()).toMatchObject({ open: false });
    // SQLite still works for everything
    expect(back.knowledge('acme').listFacts()).toHaveLength(3);
    back.close();
  });

  it.skipIf(!MODEL)('with a model the facts carry vectors; reads still agree', () => {
    const s = openWorkspaceState(dir(), 'acme', { env: env({ DOP_EMBED_MODEL: MODEL! }), ...quiet });
    fill(s);
    readAll(s);
    const h = s.storeHealth() as { shadow: { diffs: number }; memory: { vectors: number } };
    expect(h.memory.vectors).toBe(3);
    expect(h.shadow.diffs).toBe(0);
    s.close();
  });
});

describe.skipIf(!ADDON)('spend and quotas as counters (DOP_STORE_DUAL=knowledge,spend)', () => {
  const both = () => env({ DOP_STORE_DUAL: 'knowledge,spend' });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;

  it('copies spend and quota buckets at the first start, then every add and every check agrees', () => {
    let t = Date.parse('2026-12-21T10:00:00Z');
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {}, now: () => t });
    plain.addSpend('T-1', 0.1234567);
    plain.addSpend('T-1', 0.0000004);
    plain.addSpend('T-2', 1.5);
    plain.takeQuota('mcp-work:anna', 1, 600, 600 / 3600);
    t += 86_400_000;
    plain.addSpend('T-1', 0.25);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: both(), now: () => t, ...quiet });
    const m = s.migrations.find((x) => x.part === 'spend')!;
    expect(m).toMatchObject({ result: 'copied', ok: true });
    expect(m.counts.counters).toEqual({ sqlite: 6, store: 6 });
    expect(m.hashes.counters!.store).toBe(m.hashes.counters!.sqlite);
    expect(triggers(s)).toEqual(expect.arrayContaining(['store_sp_i', 'store_sp_u', 'store_sp_d', 'store_qt_i', 'store_qt_u', 'store_qt_d']));
    expect(mirrorOf(s).counter('spend:task:T-1')).toBe(123457 + 0 + 250000);
    expect(mirrorOf(s).counter('spend:day:2026-12-21')).toBe(123457 + 1500000);
    for (let i = 0; i < 20; i++) { s.addSpend(`T-${i % 3}`, 0.0123); s.spent(`T-${i % 3}`); s.takeQuota('mcp-work:anna', 1, 600, 600 / 3600); t += 1000; }
    s.spent();
    const h = s.storeHealth() as { shadow: { diffs: number; byKind: Record<string, { compared: number; diffs: number }> }; backlog: number };
    expect(h.shadow.byKind.spent!.compared).toBeGreaterThan(10);
    expect(h.shadow.byKind.quota!.compared).toBeGreaterThan(10);
    expect(h.shadow.diffs).toBe(0);
    expect(h.backlog).toBe(0);
    s.close();
  });

  it('a change applied twice is counted once; a copy made again sets, never adds', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: both(), ...quiet });
    s.addSpend('T-9', 2);
    const other = openWorkspaceState(d, 'acme', { env: both(), ...quiet });
    other.addSpend('T-9', 3);
    other.close();
    const m = mirrorOf(s);
    m.drain();
    m.drain();
    expect(m.counter('spend:task:T-9')).toBe(5_000_000);
    expect(s.migrateStore({ force: true, parts: ['spend'] })[0]).toMatchObject({ result: 'copied', ok: true });
    expect(m.counter('spend:task:T-9')).toBe(5_000_000);
    expect(s.migrateStore({ parts: ['spend'] })[0]).toMatchObject({ result: 'already', ok: true });
    s.spent('T-9');
    expect((s.storeHealth() as { shadow: { diffs: number } }).shadow.diffs).toBe(0);
    s.close();
  });

  it('a counter that went wrong in the store is a difference', () => {
    const s = openWorkspaceState(dir(), 'acme', { env: both(), ...quiet });
    s.addSpend('T-1', 1);
    mirrorOf(s).kv.counterAdd([{ name: 'spend:task:T-1', delta: 7 }]);
    s.spent('T-1');
    expect(s.storeHealth()).toMatchObject({ shadow: { diffs: 1, recent: [{ what: 'spent' }] } });
    s.close();
  });
});

describe.skipIf(!ADDON)('the audit chain in the store (DOP_STORE_DUAL=knowledge,spend,audit)', () => {
  const all = () => env({ DOP_STORE_DUAL: 'knowledge,spend,audit' });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;

  it('copies the chain row for row with the same hashes, follows every append, and the tail and pages agree', () => {
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {} });
    for (let i = 0; i < 1200; i++) plain.audit({ actor: 'core', kind: i % 2 ? 'mcp.call' : 'cred.probe', ...(i % 3 ? { task: `T-${i % 7}` } : {}), data: { i, note: 'ä ✓ "quoted"' } });
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: all(), ...quiet });
    const m = s.migrations.find((x) => x.part === 'audit')!;
    expect(m).toMatchObject({ result: 'copied', ok: true, counts: { audit: { sqlite: 1200, store: 1200 } } });
    expect(m.hashes.audit!.store).toBe(m.hashes.audit!.sqlite);
    // the store.migrate rows themselves are audit rows: followed too
    const top = s.auditTail(1)[0]!;
    expect(mirrorOf(s).auditTail(1)[0]).toMatchObject({ seq: top.seq, hash: top.hash });
    for (let i = 0; i < 50; i++) { s.audit({ actor: 'anna', kind: 'api.call', data: { i } }); s.auditTail(10); s.auditRows(1150 + i, 20); }
    expect(s.auditTail(300)).toHaveLength(300);
    expect(s.auditTail(300).at(-1)!.seq).toBe(s.verifyAudit().rows);
    const h = s.storeHealth() as { shadow: { diffs: number; byKind: Record<string, { compared: number }> }; backlog: number };
    expect(h.shadow.byKind['audit-tail']!.compared).toBeGreaterThan(10);
    expect(h.shadow.byKind['audit-rows']!.compared).toBeGreaterThan(10);
    expect(h.shadow.diffs).toBe(0);
    expect(h.backlog).toBe(0);
    expect(mirrorOf(s).kv.chainVerify('audit')).toMatchObject({ ok: true, rows: s.verifyAudit().rows });
    s.close();
  });

  it('a row whose hash does not continue the chain is refused by the store; dop goes on, and Health says why', () => {
    const s = openWorkspaceState(dir(), 'acme', { env: all(), ...quiet });
    s.audit({ actor: 'core', kind: 'start' });
    const last = s.auditTail(1)[0]!;
    // a row written behind dop's back with a hash that is not the chain's
    s.db.prepare('INSERT INTO audit (seq, at, task, actor, kind, data, prev, hash) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)').run(last.seq + 1, last.at, 'mallory', 'forged', '{}', last.hash, 'f'.repeat(64));
    s.audit({ actor: 'core', kind: 'after' });
    expect(s.storeHealth()).toMatchObject({ open: false, error: expect.stringMatching(/failed/) });
    expect(s.verifyAudit()).toMatchObject({ ok: false });
    expect(s.auditTail(1)[0]!.kind).toBe('after');
    s.close();
  });

  it('a copy is continued after the rows the store has; a store ahead of the file is refused', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: all(), ...quiet });
    for (let i = 0; i < 10; i++) s.audit({ actor: 'core', kind: 'x', data: { i } });
    s.close();
    // the switch off and on again: the chain continues, not copied twice
    openWorkspaceState(d, 'acme', { env: {} }).close();
    const on = openWorkspaceState(d, 'acme', { env: all(), ...quiet });
    expect(on.migrations.find((x) => x.part === 'audit')).toMatchObject({ result: 'copied', ok: true });
    expect(mirrorOf(on).kv.chainVerify('audit')).toMatchObject({ ok: true, rows: on.verifyAudit().rows });
    on.backup(join(d, 'old.db'));
    on.audit({ actor: 'core', kind: 'after the backup' });
    on.close();
    for (const x of ['state.db-wal', 'state.db-shm']) rmSync(join(d, 'acme', x), { force: true });
    renameSync(join(d, 'old.db'), join(d, 'acme', 'state.db'));
    const back = openWorkspaceState(d, 'acme', { env: all(), ...quiet });
    expect(back.migrations.find((x) => x.part === 'audit')).toMatchObject({ ok: false });
    expect(back.verifyAudit()).toMatchObject({ ok: true });
    back.close();
  });
});

describe('one text ranking for both', () => {
  it("FtsTerms gives the terms state.db's FTS table indexes, in order", () => {
    const s = openWorkspaceState(dir(), 'acme', { env: {} });
    const k = s.knowledge('acme');
    const texts = ['Billing deploys only through Argo CD, the runners’ logs are in Loki', 'Café résumé: naïve CI runs at 03:00 on runbook_url ä ✓', 'The the THE deploying deployed deployment'];
    const ids = texts.map((t) => k.addFact({ node: 'service:x', text: t, status: 'confirmed', source: person }).id);
    s.db.exec("CREATE VIRTUAL TABLE temp.fv USING fts5vocab(main, knowledge_facts_fts, 'instance')");
    const ft = new FtsTerms();
    for (const [i, id] of ids.entries()) {
      const want = (s.db.prepare('SELECT term FROM temp.fv WHERE doc = ? ORDER BY offset').all(id) as { term: string }[]).map((r) => r.term);
      expect(ft.terms(texts[i]!)).toEqual(want);
    }
    expect(ft.query('the deploying of runbook_url')).toEqual(['deploi', 'runbook', 'url']);
    ft.close(); s.close();
  });

  it('the fixed set has 50 queries or more and no names of hosts or people', () => {
    expect(SEARCH_EVAL_QUERIES.length).toBeGreaterThanOrEqual(50);
    expect(SEARCH_EVAL_QUERIES.join(' ')).not.toMatch(/\.(com|app|net|io)\b|@|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  });

  it('recall and cited facts: a cited fact SQLite ranks and the store drops fails the agreement', () => {
    const qs = [{ q: 'a', from: 'fixed' as const, cited: [] }, { q: 'b', from: 'task' as const, cited: [7] }];
    const same = searchEval(qs, () => [1, 7, 3], () => [3, 1, 7], 1);
    expect(same).toMatchObject({ scored: 2, recall: 1, cited: { total: 1, inSqlite: 1, kept: 1 }, ok: true });
    const off = searchEval(qs, () => [1, 7, 3], (q) => (q === 'b' ? [1, 3, 9] : [1, 7, 3]), 1);
    expect(off).toMatchObject({ recall: 0.833, below: 1, dropped: [{ query: 1, fact: 7 }], ok: false });
  });
});

describe.skipIf(!ADDON)('the search agreement in the store', () => {
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;

  it('the store ranks the facts as SQLite does: recall@10 1, cited facts kept, shown in Health', () => {
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {} });
    const k = plain.knowledge('acme');
    const words = ['deploy', 'runner', 'terraform', 'pool', 'certificate', 'disk', 'alert', 'backup', 'gitea', 'logs', 'restart', 'image', 'rollback', 'ingress', 'node'];
    let cited = 0;
    for (let i = 0; i < 120; i++) {
      const f = k.addFact({ node: `service:s${i % 6}`, text: `${words[i % 15]} ${words[(i * 7) % 15]} the ${words[(i * 11) % 15]}s of service ${i % 6} (${i})`, status: i % 9 ? 'confirmed' : 'proposed', source: person });
      if (i === 40) cited = f.id;
    }
    k.addFact({ node: 'service:x', text: 'another workspace fact about runners', status: 'confirmed', source: person });
    plain.db.prepare("INSERT INTO tasks (key, workspace, title, state, created, updated) VALUES ('T-1', 'acme', ?, 'done', 1, 1)").run(`grow the ${words[40 % 15]} ${words[(40 * 7) % 15]} pool`);
    plain.db.prepare("INSERT INTO plans (task, version, hash, steps, created) VALUES ('T-1', 1, 'h', '[]', 1)").run();
    plain.db.prepare("INSERT INTO steps (task, step, plan_version, tier, state, result, updated) VALUES ('T-1', 'apply', 1, 'W1', 'done', ?, 1)").run(`done, relied on [F${cited}]`);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    const h = s.storeHealth() as { searchEval: { recall: number; scored: number; queries: number; cited: { total: number; kept: number; inSqlite: number }; ok: boolean }; flipBlocked?: string };
    expect(h.searchEval.queries).toBeGreaterThanOrEqual(SEARCH_EVAL_QUERIES.length + 2);
    expect(h.searchEval.scored).toBeGreaterThan(10);
    expect(h.searchEval.recall).toBe(1);
    expect(h.searchEval.cited).toEqual({ total: 2, inSqlite: 2, kept: 2 });
    expect(h.searchEval.ok).toBe(true);
    expect(h.flipBlocked).toBeUndefined();
    // and the searches asked as they happen agree too
    for (const w of words) { s.knowledge('acme').search({ text: `${w} pool`, nodes: ['service:s1', 'service:s2'], limit: 5 }); mirrorOf(s).compareSearch('acme', `${w} service`, 10); }
    const live = (s.storeHealth() as { searches: { compared: number; same: number } }).searches;
    expect(live.same).toBe(live.compared);
    s.close();
  });

  it('a store indexed the earlier way is indexed again at the next start', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    fill(s);
    const kv = mirrorOf(s).kv;
    const old = JSON.parse(kv.cacheGet('meta:migrated:knowledge')!) as Record<string, unknown>;
    delete old.layout;
    kv.cacheSet('meta:migrated:knowledge', JSON.stringify(old));
    s.close();
    const again = openWorkspaceState(d, 'acme', { env: env(), ...quiet });
    expect(again.migrations.find((m) => m.part === 'knowledge')).toMatchObject({ result: 'copied', ok: true });
    expect((again.storeHealth() as { shadow: { diffs: number } }).shadow.diffs).toBe(0);
    again.close();
  });
});


describe('the read switch (DOP_STORE_READ)', () => {
  it('names the parts read from the store among those written double; anything else is held with a reason, never thrown', () => {
    const dual = dualParts({ DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: 'knowledge,spend' })!;
    expect(readParts({}, dual)).toEqual({ parts: new Set(), held: {} });
    expect(readParts({ DOP_STORE_READ: ' knowledge , spend ' }, dual)).toEqual({ parts: new Set(['knowledge', 'spend']), held: {} });
    const r = readParts({ DOP_STORE_READ: 'knowledge,audit,nope' }, dual);
    expect([...r.parts]).toEqual(['knowledge']);
    expect(r.held).toEqual({ audit: expect.stringMatching(/not written double/), nope: expect.stringMatching(/not a part/) });
    expect(readParts({ DOP_STORE_READ: 'knowledge' }, new Set()).held.knowledge).toMatch(/not written double/);
    // DOP_STORE_READ_WAIT_HOURS: 0–168 hours of clean side-by-side reads; anything else keeps the week
    expect(readParts({ DOP_STORE_READ: 'knowledge', DOP_STORE_READ_WAIT_HOURS: '24' }, dual).waitMs).toBe(24 * 3_600_000);
    expect(readParts({ DOP_STORE_READ: 'knowledge', DOP_STORE_READ_WAIT_HOURS: '0' }, dual).waitMs).toBe(0);
    expect(readParts({ DOP_STORE_READ: 'knowledge', DOP_STORE_READ_WAIT_HOURS: '200' }, dual).waitMs).toBeUndefined();
    expect(readParts({ DOP_STORE_READ: 'knowledge', DOP_STORE_READ_WAIT_HOURS: 'x' }, dual).waitMs).toBeUndefined();
  });
});

describe.skipIf(!ADDON)('reads answered by the store (DOP_STORE_READ)', () => {
  const DAY = 86_400_000;
  const all = (read = 'knowledge,spend,audit') => env({ DOP_STORE_DUAL: 'knowledge,spend,audit', DOP_STORE_READ: read });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
  type Reads = { requested: string[]; serving: string[]; held: Record<string, string>; store: number; fallbacks: number };
  const reads = (s: SqliteStateStore) => (s.storeHealth() as { reads: Reads }).reads;
  const work = (s: SqliteStateStore, t: () => number) => {
    readAll(s);
    for (let i = 0; i < 5; i++) { s.addSpend(`T-${i % 2}`, 0.0123); s.spent(`T-${i % 2}`); s.audit({ actor: 'anna', kind: 'api.call', data: { i, at: t() } }); s.auditTail(20); s.auditRows(1, 50); }
    return { tail: s.auditTail(300), spent: s.spent('T-1'), facts: s.knowledge('acme').listFacts() };
  };

  it('DOP_STORE_READ_WAIT_HOURS shortens the wait: 24 h of clean side-by-side reads, then the store answers', () => {
    let t = 1_797_000_000_000;
    const d = dir();
    const env = { ...all(), DOP_STORE_READ_WAIT_HOURS: '24' };
    const s = openWorkspaceState(d, 'acme', { env, now: () => t, ...quiet });
    fill(s);
    work(s, () => t);
    expect(reads(s).held.spend).toMatch(/not eligible before .* \(24 h of side-by-side reads/);
    s.close();
    t += 25 * 3_600_000;
    const again = openWorkspaceState(d, 'acme', { env, now: () => t, ...quiet });
    expect(reads(again).serving).toEqual(expect.arrayContaining(['spend', 'audit']));
    again.close();
  });

  it('holds every part on SQLite until a week of side-by-side reads without a difference, then the store answers and agrees', () => {
    let t = 1_797_000_000_000;
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    fill(s);
    work(s, () => t);
    let r = reads(s);
    expect(r).toMatchObject({ requested: ['knowledge', 'spend', 'audit'], serving: [], store: 0, fallbacks: 0 });
    for (const p of ['knowledge', 'spend', 'audit']) expect(r.held[p]).toMatch(/not eligible before/);
    s.close();
    t += 8 * DAY;
    const again = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    expect(reads(again)).toMatchObject({ serving: ['knowledge', 'spend', 'audit'], held: {} });
    const before = (again.storeHealth() as { shadow: { compared: number } }).shadow.compared;
    const out = work(again, () => t);
    const h = again.storeHealth() as { shadow: { compared: number; diffs: number }; reads: Reads };
    expect(h.reads.store).toBeGreaterThan(30);
    expect(h.reads.fallbacks).toBe(0);
    // every read was also asked of SQLite (shadowMs 0) and agreed
    expect(h.shadow.compared - before).toBe(h.reads.store);
    expect(h.shadow.diffs).toBe(0);
    expect(out.tail).toHaveLength(Math.min(300, again.verifyAudit().rows));
    expect(out.tail.at(-1)!.seq).toBe(again.verifyAudit().rows);
    expect(out.spent.task).toBeCloseTo(0.0123 * 2 + 0.0123 * 2, 9);
    again.close();
    // and SQLite alone gives the same answers
    const plain = openWorkspaceState(d, 'acme', { env: {}, now: () => t });
    expect(plain.auditTail(300)).toEqual(out.tail);
    expect(plain.knowledge('acme').listFacts()).toEqual(out.facts);
    plain.close();
  });

  it('knowledge stays on SQLite while the search agreement is not met', () => {
    let t = 1_797_000_000_000;
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: all('knowledge'), now: () => t, ...quiet });
    fill(s);
    mirrorOf(s).kv.cacheSet('meta:search-eval', JSON.stringify({ at: t, k: 10, queries: 66, scored: 60, recall: 0.8, below: 9, worst: 0.2, cited: { total: 0, inSqlite: 0, kept: 0 }, dropped: [], ok: false }));
    s.close();
    t += 8 * DAY;
    const again = openWorkspaceState(d, 'acme', { env: all('knowledge'), now: () => t, ...quiet });
    expect(reads(again)).toMatchObject({ serving: [], held: { knowledge: expect.stringMatching(/search agreement not met \(recall@10 0.8/) } });
    again.close();
  });

  it('a change made by another process is applied before the store answers', () => {
    let t = 1_797_000_000_000;
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    fill(s);
    s.close();
    t += 8 * DAY;
    const held = openWorkspaceState(d, 'acme', { env: all(), now: () => t, shadowMs: 1e12, log: () => undefined });
    expect(reads(held).serving).toEqual(['knowledge', 'spend', 'audit']);
    held.knowledge('acme').listFacts();
    held.spent('T-7');
    held.auditTail(5);
    const other = openWorkspaceState(d, 'acme', { env: all(), now: () => t });
    const f = other.knowledge('acme').addFact({ node: 'service:ops', text: 'Second process fact about runners', status: 'confirmed', source: person });
    other.addSpend('T-7', 0.5);
    other.audit({ actor: 'cli', kind: 'cli.run', data: { x: 1 } });
    other.close();
    expect(held.knowledge('acme').getFact(f.id)).toMatchObject({ id: f.id, text: 'Second process fact about runners' });
    expect(held.spent('T-7').task).toBe(0.5);
    expect(held.auditTail(1)[0]).toMatchObject({ actor: 'cli', kind: 'cli.run' });
    expect(reads(held)).toMatchObject({ fallbacks: 0, serving: ['knowledge', 'spend', 'audit'] });
    held.close();
  });

  it('a difference sends the part back to SQLite (its answer is returned) until restart; the other parts stay', () => {
    let t = 1_797_000_000_000;
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    const { a } = fill(s);
    s.close();
    t += 8 * DAY;
    const again = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    const m = mirrorOf(again);
    const r = m.factRow(a.id)!;
    m.kv.put('rec.facts', [{ id: a.id, body: JSON.stringify({ ...r, text: 'something else' }), fields: { ws: 'acme' } }]);
    expect(again.knowledge('acme').getFact(a.id)!.text).toBe('Billing deploys through Flux now');
    const x = reads(again);
    expect(x.fallbacks).toBe(1);
    expect(x.serving).toEqual(['spend', 'audit']);
    expect(x.held.knowledge).toMatch(/back on SQLite until restart: fact acme:\d+ differed/);
    // from now on SQLite answers knowledge reads (and the store is still compared)
    expect(again.knowledge('acme').getFact(a.id)!.text).toBe('Billing deploys through Flux now');
    expect(reads(again).fallbacks).toBe(1);
    again.close();
    // the difference moved the week of knowledge (copied again at the restart), not of the others
    const third = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    expect(reads(third)).toMatchObject({ serving: ['spend', 'audit'], held: { knowledge: expect.stringMatching(/not eligible before/) } });
    third.close();
  });

  it('an error of the store returns SQLite\'s answer; dop goes on and Health says why', () => {
    let t = 1_797_000_000_000;
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    s.audit({ actor: 'core', kind: 'start' });
    s.close();
    t += 8 * DAY;
    const again = openWorkspaceState(d, 'acme', { env: all(), now: () => t, ...quiet });
    expect(reads(again).serving).toContain('audit');
    const m = mirrorOf(again);
    const real = m.kv.chainRead.bind(m.kv);
    let fail = true;
    (m.kv as unknown as { chainRead: KurwaStore['chainRead'] }).chainRead = (...a) => { if (fail) throw new Error('KURWA_IO: disk gone'); return real(...a); };
    const tail = again.auditTail(5);
    fail = false;
    expect(tail.at(-1)!.seq).toBe(again.verifyAudit().rows);
    expect(again.storeHealth()).toMatchObject({ open: false, error: expect.stringMatching(/disk gone/), reads: { serving: [], fallbacks: 1 } });
    expect(again.auditTail(5)).toEqual(tail);
    again.close();
  });
});

describe.skipIf(!STEP0)('poller telemetry in the store (phase 3 step 1, DOP_STORE_DUAL=...,pollers)', () => {
  const DAY = 86_400_000;
  const withPollers = (more: Record<string, string> = {}) => env({ DOP_STORE_DUAL: 'knowledge,pollers', ...more });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
  const runs = (s: SqliteStateStore, n: number, step: number, tick: (ms: number) => void) => {
    for (let i = 0; i < n; i++) {
      s.addPollerRun({ component: ['intake:jira:x', 'watch:http', 'source:gitea'][i % 3]!, ok: i % 7 !== 0, ...(i % 7 ? {} : { error: `answered 50${i % 4}` }), read: i % 5, byCode: i % 3, byModel: i % 2, ...(i % 11 ? {} : { count: false }) });
      tick(step);
    }
  };
  const readPollers = (s: SqliteStateStore, t: number) => {
    const day = new Date(t).toISOString().slice(0, 10);
    const out = {
      stats: s.pollerStats(day), hours: s.pollerSeries({ from: t - 2 * DAY, step: 'hour' }), days: s.pollerSeries({ from: t - 30 * DAY, step: 'day' }),
      oneHours: s.pollerSeries({ from: t - 2 * DAY, step: 'hour', component: 'watch:http' }), oneDays: s.pollerSeries({ from: t - 30 * DAY, step: 'day', component: 'watch:http' }),
      runs: ['intake:jira:x', 'watch:http', 'source:gitea', 'none'].map((c) => s.pollerRuns(c)), few: s.pollerRuns('watch:http', 5),
    };
    return out;
  };

  it('is off unless named; with it the store changes format, without it the store keeps the old one', () => {
    const s = openWorkspaceState(dir(), 'acme', { env: env(), ...quiet });
    s.addPollerRun({ component: 'watch:http', ok: true });
    expect(mirrorOf(s).kv.stats()).toMatchObject({ v3: false });
    expect(s.migrations.map((m) => m.part)).toEqual(['knowledge']);
    s.close();
    const p = openWorkspaceState(dir(), 'acme', { env: withPollers(), ...quiet });
    expect(p.migrations.find((m) => m.part === 'pollers')).toMatchObject({ result: 'copied', ok: true });
    expect(mirrorOf(p).kv.stats()).toMatchObject({ v3: true });
    p.close();
  });

  it('copies runs, hours and days (the ring of 50 a component included), follows every run and sweep, and every read agrees', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const tick = (ms: number) => { t += ms; };
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {}, now: () => t });
    runs(plain, 400, 7 * 60_000, tick);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: withPollers(), now: () => t, ...quiet });
    const m = s.migrations.find((x) => x.part === 'pollers')!;
    expect(m).toMatchObject({ result: 'copied', ok: true });
    expect(m.counts.poller_run).toEqual({ sqlite: 150, store: 150 });
    expect(m.counts.poller_hour!.sqlite).toBeGreaterThan(40);
    for (const h of Object.values(m.hashes)) expect(h.store).toBe(h.sqlite);
    expect(triggers(s)).toEqual(expect.arrayContaining(['store_pd_i', 'store_ph_u', 'store_pr_d']));
    runs(s, 200, 13 * 60_000, tick);
    readPollers(s, t);
    t += 8 * DAY;
    expect(s.sweep()).toBeGreaterThan(0);
    runs(s, 20, 60_000, tick);
    const after = readPollers(s, t);
    expect(after.runs[3]).toEqual([]);
    expect(after.few).toHaveLength(5);
    // the sweep emptied poller_run, so SQLite gave the new runs low ids again (they must not fall out of the ring)
    expect(Number(s.db.prepare('SELECT MIN(id) AS m FROM poller_run').get()!.m)).toBe(1);
    expect(after.runs[1]).toHaveLength(7);
    const h = s.storeHealth() as { shadow: { diffs: number; byKind: Record<string, { compared: number; diffs: number }>; recent: unknown[] }; backlog: number; errors: number };
    for (const k of ['poller-stats', 'poller-hours', 'poller-days', 'poller-runs']) expect(h.shadow.byKind[k]!.compared).toBeGreaterThan(1);
    expect(h.shadow.recent).toEqual([]);
    expect(h.shadow.diffs).toBe(0);
    expect(h.backlog).toBe(0);
    expect(h.errors).toBe(0);
    // the ring in the store is the ring in SQLite: 50 a component
    expect(mirrorOf(s).kv.count('tele.poller_run')).toBe(Number((s.db.prepare('SELECT COUNT(*) AS n FROM poller_run').get() as { n: number }).n));
    s.close();
    // the next start only verifies
    const again = openWorkspaceState(d, 'acme', { env: withPollers(), now: () => t, ...quiet });
    expect(again.migrations.find((x) => x.part === 'pollers')).toMatchObject({ result: 'already', ok: true });
    again.close();
  });

  it('runs written by another process reach the store through the outbox; with DOP_STORE_READ the store answers', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const tick = (ms: number) => { t += ms; };
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withPollers(), now: () => t, ...quiet });
    runs(s, 30, 60_000, tick);
    s.close();
    t += 8 * DAY;
    const held = openWorkspaceState(d, 'acme', { env: withPollers({ DOP_STORE_READ: 'pollers' }), now: () => t, ...quiet });
    expect((held.storeHealth() as { reads: { serving: string[] } }).reads.serving).toEqual(['pollers']);
    const other = openWorkspaceState(d, 'acme', { env: withPollers(), now: () => t });
    other.addPollerRun({ component: 'intake:other', ok: false, error: 'from the CLI' });
    other.close();
    expect(held.pollerRuns('intake:other')).toMatchObject([{ ok: false, error: 'from the CLI' }]);
    readPollers(held, t);
    const h = held.storeHealth() as { shadow: { diffs: number }; reads: { store: number; fallbacks: number } };
    expect(h.reads.store).toBeGreaterThan(5);
    expect(h.reads.fallbacks).toBe(0);
    expect(h.shadow.diffs).toBe(0);
    held.close();
  });
});

describe.skipIf(!ADDON)('poller telemetry with a store module without schemas', () => {
  it('a store module without schemas cannot hold the part: it fails, is named, and dop goes on with SQLite', () => {
    const d = dir();
    const plain = new SqliteStateStore(join(d, 'state.db'), { env: {} });
    plain.addPollerRun({ component: 'watch:http', ok: true });
    const kv = loadKurwa({ DOP_KURWA_ADDON: ADDON! }).Store.open(join(d, 'kurwa'), { durability: 'never' });
    const old = new Proxy(kv, { get: (o, p) => (p === 'schemaSet' ? undefined : Reflect.get(o, p)) }) as KurwaStore;
    const m = new StoreMirror(plain.db, old, new Set(['pollers']), { dir: join(d, 'kurwa'), vectors: false, log: () => undefined });
    const [rep] = m.start();
    expect(rep).toMatchObject({ part: 'pollers', ok: false, result: 'failed' });
    expect(rep!.problems.join(' ')).toMatch(/predates ADR 0017 step 0/);
    expect(m.health()).toMatchObject({ open: false, error: expect.stringMatching(/pollers/) });
    expect(plain.pollerRuns('watch:http')).toHaveLength(1);
    m.close(); kv.close(); plain.close();
  });
  it('nor the fleet part', () => {
    const d = dir();
    const plain = new SqliteStateStore(join(d, 'state.db'), { env: {} });
    plain.putMachineReport({ workspace: 'acme', source: 'skt-hosts', node: 'web-1', report: {}, improvement: 0, events: [] });
    const kv = loadKurwa({ DOP_KURWA_ADDON: ADDON! }).Store.open(join(d, 'kurwa'), { durability: 'never' });
    const old = new Proxy(kv, { get: (o, p) => (p === 'schemaSet' ? undefined : Reflect.get(o, p)) }) as KurwaStore;
    const m = new StoreMirror(plain.db, old, new Set(['fleet']), { dir: join(d, 'kurwa'), vectors: false, log: () => undefined });
    const [rep] = m.start();
    expect(rep).toMatchObject({ part: 'fleet', ok: false, result: 'failed' });
    expect(rep!.problems.join(' ')).toMatch(/fleet part needs a newer one/);
    expect(plain.listMachines('acme', 'skt-hosts')).toHaveLength(1);
    m.close(); kv.close(); plain.close();
  });
});

describe.skipIf(!STEP0)('machine telemetry in the store (phase 3 step 1, DOP_STORE_DUAL=...,fleet)', () => {
  const DAY = 86_400_000;
  const withFleet = (more: Record<string, string> = {}) => env({ DOP_STORE_DUAL: 'knowledge,fleet', ...more });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
  const NODES = [['skt-hosts', 'web-1'], ['skt-hosts', 'web-2'], ['skt-staging', 'db-1']] as const;
  /** n reports, round the machines; every fourth brings events, two of them at one time (ties), one older than a year (dropped at once). */
  const reports = (s: SqliteStateStore, n: number, step: number, now: () => number, tick: (ms: number) => void) => {
    for (let i = 0; i < n; i++) {
      const [source, node] = NODES[i % NODES.length]!;
      const at = now();
      const events = i % 4 ? [] : [
        { at: at - 1000, reason: 'Tuned', message: `net.core.somaxconn → ${1024 + i}` },
        { at: at - 1000, reason: 'Applied', message: `sysctl set ${i}` },
        { at: 1000, reason: 'Booted', message: 'long ago' },
      ];
      s.putMachineReport({ workspace: 'acme', source, node, report: { node, cpu: i % 8, improvement: (i % 10) / 10, kernel: '6.8' }, improvement: (i % 10) / 10, events });
      tick(step);
    }
  };
  const readFleet = (s: SqliteStateStore, t: number) => ({
    machines: ['skt-hosts', 'skt-staging', 'none'].map((src) => s.listMachines('acme', src)),
    history: NODES.map(([src, node]) => s.machineHistory('acme', src, node, t - 30 * DAY)),
    recent: s.machineHistory('acme', 'skt-hosts', 'web-1', t - 2 * 3_600_000),
    other: s.listMachines('other', 'skt-hosts'),
  });

  it('copies machines, events and gauge, follows every report, the retention and a forgotten machine, and every read agrees', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const now = () => t;
    const tick = (ms: number) => { t += ms; };
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {}, now });
    reports(plain, 300, 11 * 60_000, now, tick);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: withFleet(), now, ...quiet });
    const m = s.migrations.find((x) => x.part === 'fleet')!;
    expect(m).toMatchObject({ result: 'copied', ok: true });
    expect(m.counts.machines).toEqual({ sqlite: 3, store: 3 });
    expect(m.counts.machine_events).toEqual({ sqlite: 150, store: 150 });
    expect(m.counts.machine_gauge!.sqlite).toBeGreaterThan(200);
    for (const h of Object.values(m.hashes)) expect(h.store).toBe(h.sqlite);
    expect(triggers(s)).toEqual(expect.arrayContaining(['store_mc_i', 'store_me_d', 'store_mg_u']));
    expect(mirrorOf(s).kv.stats()).toMatchObject({ v3: true });
    reports(s, 60, 7 * 60_000, now, tick);
    const before = readFleet(s, t);
    // events of one time come newest id first on both sides
    expect(before.history[0]!.events.slice(0, 2).map((e) => e.reason)).toEqual(['Applied', 'Tuned']);
    // 91 days on: the gauge slots older than 90 days go with the next report (and the store's with them)
    t += 91 * DAY;
    reports(s, 6, 60_000, now, tick);
    s.forgetMachine('acme', 'skt-staging', 'db-1');
    const after = readFleet(s, t);
    expect(after.machines[1]).toEqual([]);
    expect(after.history[0]!.gauge.length).toBeLessThan(5);
    const h = s.storeHealth() as { shadow: { diffs: number; byKind: Record<string, { compared: number; diffs: number }>; recent: unknown[] }; backlog: number; errors: number };
    for (const k of ['machines', 'machine-history']) expect(h.shadow.byKind[k]!.compared).toBeGreaterThan(1);
    expect(h.shadow.recent).toEqual([]);
    expect(h.shadow.diffs).toBe(0);
    expect(h.backlog).toBe(0);
    expect(h.errors).toBe(0);
    s.close();
    // the next start only verifies; a year on the events go too
    const again = openWorkspaceState(d, 'acme', { env: withFleet(), now, ...quiet });
    expect(again.migrations.find((x) => x.part === 'fleet')).toMatchObject({ result: 'already', ok: true });
    t += 366 * DAY;
    reports(again, 3, 60_000, now, tick);
    readFleet(again, t);
    expect((again.storeHealth() as { shadow: { diffs: number } }).shadow.diffs).toBe(0);
    expect(again.migrateStore({ parts: ['fleet'] })).toMatchObject([{ result: 'already', ok: true }]);
    again.close();
  });

  it('reports written by another process reach the store through the outbox; with DOP_STORE_READ the store answers', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const now = () => t;
    const tick = (ms: number) => { t += ms; };
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withFleet(), now, ...quiet });
    reports(s, 30, 60_000, now, tick);
    s.close();
    t += 8 * DAY;
    const held = openWorkspaceState(d, 'acme', { env: withFleet({ DOP_STORE_READ: 'fleet' }), now, ...quiet });
    expect((held.storeHealth() as { reads: { serving: string[] } }).reads.serving).toEqual(['fleet']);
    const other = openWorkspaceState(d, 'acme', { env: withFleet(), now });
    other.putMachineReport({ workspace: 'acme', source: 'skt-hosts', node: 'new-1', report: { node: 'new-1' }, improvement: 0.3, events: [{ at: t, reason: 'Joined', message: 'from the CLI' }] });
    other.close();
    expect(held.listMachines('acme', 'skt-hosts').map((x) => x.node)).toEqual(['new-1', 'web-1', 'web-2']);
    expect(held.machineHistory('acme', 'skt-hosts', 'new-1', 0).events).toMatchObject([{ reason: 'Joined', message: 'from the CLI' }]);
    readFleet(held, t);
    const h = held.storeHealth() as { shadow: { diffs: number }; reads: { store: number; fallbacks: number } };
    expect(h.reads.store).toBeGreaterThan(5);
    expect(h.reads.fallbacks).toBe(0);
    expect(h.shadow.diffs).toBe(0);
    held.close();
  });
});

describe.skipIf(!STEP0)('worker sessions in the store (phase 3 step 1, DOP_STORE_DUAL=...,sessions)', () => {
  const DAY = 86_400_000;
  const withSessions = (more: Record<string, string> = {}) => env({ DOP_STORE_DUAL: 'knowledge,sessions', ...more });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
  /** A worker's session: steps, commands with output (enough of it to be trimmed at maxBytes), exits. */
  const work = (s: SqliteStateStore, task: string, n: number, tick: () => void) => {
    s.appendSession({ task, workspace: 'acme', kind: 'worker', text: 'pod worker-1' });
    for (let i = 0; i < n; i++) {
      const step = `s${i % 3}`;
      s.appendSession({ task, workspace: 'acme', kind: 'step', text: '', step, data: { phase: 'start', agent: 'claude', model: 'm' } });
      const cmd = s.appendSession({ task, workspace: 'acme', kind: 'cmd', text: `kubectl get pods -n app-${i}`, step, data: { by: 'agent' } });
      s.appendSession({ task, workspace: 'acme', kind: 'out', text: `line ${i} `.repeat(40), step, stream: i % 4 ? 'stdout' : 'stderr', ref: cmd.seq }, { maxBytes: 2000 });
      s.appendSession({ task, workspace: 'acme', kind: 'exit', text: '', step, ref: cmd.seq, data: { code: i % 5 ? 0 : 1, ms: 10 + i } });
      tick();
    }
  };
  const readSessions = (s: SqliteStateStore, tasks: string[]) => ({
    all: tasks.map((t) => s.sessionEvents(t)), paged: tasks.map((t) => s.sessionEvents(t, { after: 5, limit: 7 })),
    step: tasks.map((t) => s.sessionEvents(t, { step: 's1' })), heads: s.sessionHeads(0), headsLate: s.sessionHeads(20), last: s.lastSessionSeq(),
  });
  const chain = (s: SqliteStateStore) => mirrorOf(s).kv.chainRead(SESSION_EVENTS, 1, 100_000);

  it('copies the events (trimmed ones too), follows every append, trim and sweep; the chain keeps every event as it came', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const tick = () => { t += 60_000; };
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {}, now: () => t });
    work(plain, 'T-1', 12, tick);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: withSessions(), now: () => t, ...quiet });
    const m = s.migrations.find((x) => x.part === 'sessions')!;
    expect(m).toMatchObject({ result: 'copied', ok: true });
    expect(m.counts.session_events).toEqual({ sqlite: 49, store: 49 });
    expect(m.counts.session_chain).toEqual({ sqlite: 49, store: 49 });
    for (const h of Object.values(m.hashes)) expect(h.store).toBe(h.sqlite);
    expect(triggers(s)).toEqual(expect.arrayContaining(['store_se_i', 'store_se_u', 'store_se_d']));
    // an event that was trimmed before the copy: the chain has its size, not the hash of a text it no longer has
    const trimmedBefore = s.sessionEvents('T-1').find((e) => e.trimmed);
    expect(trimmedBefore).toBeDefined();
    const link = JSON.parse(chain(s).find((r) => (JSON.parse(r.data) as { seq: number }).seq === trimmedBefore!.seq)!.data) as Record<string, unknown>;
    expect(link).toMatchObject({ seq: trimmedBefore!.seq, trimmed: trimmedBefore!.trimmed, bytes: trimmedBefore!.trimmed });
    expect(link.text).toBeUndefined();
    work(s, 'T-2', 10, tick);
    work(s, 'T-1', 4, tick);
    const before = readSessions(s, ['T-1', 'T-2', 'none']);
    expect(before.heads.map((x) => x.task)).toEqual(['T-1', 'T-2']);
    // output trimmed after it was chained keeps its first link: the hash of the text it had, its size
    const out = s.sessionEvents('T-2').find((e) => e.kind === 'out' && e.trimmed)!;
    expect(JSON.parse(chain(s).find((r) => (JSON.parse(r.data) as { seq: number }).seq === out.seq)!.data)).toMatchObject({ bytes: out.trimmed, text: expect.stringMatching(/^[0-9a-f]{64}$/) });
    s.endSession('T-1', 'done');
    t += 10 * DAY;
    expect(s.sweepSessions(t - DAY)).toBe(1);
    const after = readSessions(s, ['T-1', 'T-2']);
    expect(after.all[0]).toEqual([]);
    const h = s.storeHealth() as { shadow: { diffs: number; byKind: Record<string, { compared: number; diffs: number }>; recent: unknown[] }; backlog: number; errors: number };
    for (const k of ['session-events', 'session-heads', 'session-last']) expect(h.shadow.byKind[k]!.compared).toBeGreaterThan(1);
    expect(h.shadow.recent).toEqual([]);
    expect(h.shadow.diffs).toBe(0);
    expect(h.backlog).toBe(0);
    expect(h.errors).toBe(0);
    // every event ever written while the part was on is in the chain, once; the sweep took the records only
    const n = chain(s).length;
    expect(n).toBe(49 + 41 + 17);
    expect(mirrorOf(s).kv.chainVerify(SESSION_EVENTS)).toMatchObject({ ok: true, rows: n });
    expect(mirrorOf(s).kv.count(SESSION_EVENTS)).toBe(41);
    s.close();
    // the next start only verifies; a copy made again continues the chain, it does not repeat it
    const again = openWorkspaceState(d, 'acme', { env: withSessions(), now: () => t, ...quiet });
    expect(again.migrations.find((x) => x.part === 'sessions')).toMatchObject({ result: 'already', ok: true });
    expect(again.migrateStore({ parts: ['sessions'], force: true })).toMatchObject([{ result: 'copied', ok: true }]);
    expect(chain(again)).toHaveLength(n);
    again.close();
  });

  it('a sweep that empties the table: SQLite gives the seqs again, the records follow and the chain goes on', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const tick = () => { t += 60_000; };
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withSessions(), now: () => t, ...quiet });
    work(s, 'T-1', 3, tick);
    s.endSession('T-1', 'done');
    t += 10 * DAY;
    s.sweepSessions(t - DAY);
    work(s, 'T-9', 2, tick);
    expect(s.sessionEvents('T-9')[0]!.seq).toBe(1);
    readSessions(s, ['T-1', 'T-9']);
    expect((s.storeHealth() as { shadow: { diffs: number } }).shadow.diffs).toBe(0);
    expect(chain(s)).toHaveLength(13 + 9);
    s.close();
    const again = openWorkspaceState(d, 'acme', { env: withSessions(), now: () => t, ...quiet });
    expect(again.migrations.find((x) => x.part === 'sessions')).toMatchObject({ result: 'already', ok: true });
    again.close();
  });

  it('events written by another process reach the store through the outbox; with DOP_STORE_READ the store answers', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const tick = () => { t += 60_000; };
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withSessions(), now: () => t, ...quiet });
    work(s, 'T-1', 5, tick);
    s.close();
    t += 8 * DAY;
    const held = openWorkspaceState(d, 'acme', { env: withSessions({ DOP_STORE_READ: 'sessions' }), now: () => t, ...quiet });
    expect((held.storeHealth() as { reads: { serving: string[] } }).reads.serving).toEqual(['sessions']);
    const other = openWorkspaceState(d, 'acme', { env: withSessions(), now: () => t });
    other.appendSession({ task: 'T-2', workspace: 'acme', kind: 'note', text: 'from the CLI' });
    other.close();
    expect(held.sessionEvents('T-2')).toMatchObject([{ kind: 'note', text: 'from the CLI' }]);
    expect(held.lastSessionSeq()).toBe(22);
    readSessions(held, ['T-1', 'T-2']);
    const h = held.storeHealth() as { shadow: { diffs: number }; reads: { store: number; fallbacks: number } };
    expect(h.reads.store).toBeGreaterThan(5);
    expect(h.reads.fallbacks).toBe(0);
    expect(h.shadow.diffs).toBe(0);
    held.close();
  });
});

describe.skipIf(!SETS)('the effect ledger in the store (phase 3 step 2, DOP_STORE_DUAL=...,dedup)', () => {
  const DAY = 86_400_000;
  const withDedup = (more: Record<string, string> = {}) => env({ DOP_STORE_DUAL: 'knowledge,dedup', ...more });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
  const ledger = (s: SqliteStateStore, n: number, from = 0) => {
    for (let i = from; i < from + n; i++) {
      s.markSeen('gitea', `issue-${i}`);
      if (i % 3 === 0) s.markSeen('jira', `OPS-${i}`, 60_000);
      if (i % 4 === 0) s.markPosted(`post:${i}`);
    }
    s.addDeny('repo:frozen', 'release freeze');
    s.addDeny('ns:prod', 'owner said no');
    s.addDeny('é:ünicode', 'not ascii');
  };
  const reads = (s: SqliteStateStore) => ({
    seen: ['issue-0', 'issue-5', 'issue-99', 'nope'].map((id) => s.hasSeen('gitea', id)), jira: ['OPS-0', 'OPS-3'].map((id) => s.hasSeen('jira', id)),
    denied: [s.isDenied(['x', 'repo:frozen', 'ns:prod']), s.isDenied(['repo:frozen']), s.isDenied(['nope']), s.isDenied(['é:ünicode', 'z'])],
  });

  it('copies seen, once_post and deny, follows every mark, revive, sweep and deny change, and every read agrees', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {}, now: () => t });
    ledger(plain, 40);
    plain.close();
    const s = openWorkspaceState(d, 'acme', { env: withDedup(), now: () => t, ...quiet });
    const rep = s.migrations.find((m) => m.part === 'dedup')!;
    expect(rep).toMatchObject({ result: 'copied', ok: true });
    expect(rep.counts).toMatchObject({ seen: { sqlite: 54, store: 54 }, once_post: { sqlite: 10, store: 10 }, deny: { sqlite: 3, store: 3 } });
    const kv = mirrorOf(s).kv;
    expect(kv.setCount!(DEDUP_SETS.seen)).toBe(54);
    // the same answers on both sides
    expect(reads(s)).toEqual({ seen: [true, true, false, false], jira: [true, true], denied: [{ key: 'ns:prod', reason: 'owner said no' }, { key: 'repo:frozen', reason: 'release freeze' }, undefined, { key: 'é:ünicode', reason: 'not ascii' }] });
    // marks, a second mark (no change), an expiry passing (a revive), a sweep, deny changes
    expect(s.markSeen('gitea', 'issue-100')).toBe(true);
    expect(s.markSeen('gitea', 'issue-100')).toBe(false);
    t += 2 * 60_000;
    expect(s.hasSeen('jira', 'OPS-3')).toBe(false);
    expect(s.markSeen('jira', 'OPS-3', 60_000)).toBe(true);
    s.addDeny('repo:frozen', 'freeze until Monday');
    s.removeDeny('ns:prod');
    t += 8 * DAY;
    s.sweep();
    reads(s);
    expect(s.isDenied(['repo:frozen', 'ns:prod'])).toEqual({ key: 'repo:frozen', reason: 'freeze until Monday' });
    const h = s.storeHealth() as { shadow: { diffs: number; compared: number }; backlog: number; dedup: { seen: number; oncePost: number; deny: number; memoryKb?: number } };
    expect(h.shadow.diffs).toBe(0);
    expect(h.shadow.compared).toBeGreaterThan(8);
    expect(h.backlog).toBe(0);
    // the jira marks of 60 s and the once_post marks of 7 days are swept with SQLite
    const left = Number((s.db.prepare('SELECT COUNT(*) AS n FROM seen').get() as { n: number }).n);
    expect(h.dedup).toMatchObject({ seen: left, oncePost: 0, deny: 2 });
    expect(mirrorOf(s).migrate('dedup')).toMatchObject({ result: 'already', ok: true });
    s.close();
    const again = openWorkspaceState(d, 'acme', { env: withDedup(), now: () => t, ...quiet });
    expect(again.migrations.find((m) => m.part === 'dedup')).toMatchObject({ result: 'already', ok: true });
    again.close();
  });

  it('the check finds an entry that differs, row by row, without holding the rows', () => {
    const t = Date.parse('2026-12-20T08:00:00Z');
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withDedup(), now: () => t, ...quiet });
    ledger(s, 20);
    const m = mirrorOf(s);
    m.drain();
    for (const h of Object.values(m.migrate('dedup', { dryRun: true }).hashes)) expect(h.store).toBe(h.sqlite);
    // the same count, one entry with another time: the counts agree, the rows do not
    const row = s.db.prepare('SELECT key, at FROM once_post LIMIT 1').get() as { key: string; at: number };
    m.kv.setPut!(DEDUP_SETS.once, [{ key: row.key, at: Number(row.at) + 1, exp: 0 }]);
    const rep = m.migrate('dedup', { dryRun: true });
    expect(rep.counts.once_post).toMatchObject({ sqlite: 5, store: 5 });
    expect(rep.hashes.once_post!.sqlite).not.toBe(rep.hashes.once_post!.store);
    expect(rep.hashes.once_post!.store).toContain(row.key.slice(0, 20));
    expect(rep.hashes.seen!.sqlite).toBe(rep.hashes.seen!.store);
    s.close();
  });

  it('marks made by another process reach the store through the outbox; with DOP_STORE_READ the store answers', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withDedup(), now: () => t, ...quiet });
    ledger(s, 10);
    s.close();
    t += 8 * DAY;
    const held = openWorkspaceState(d, 'acme', { env: withDedup({ DOP_STORE_READ: 'dedup' }), now: () => t, ...quiet });
    expect((held.storeHealth() as { reads: { serving: string[] } }).reads.serving).toEqual(['dedup']);
    const other = openWorkspaceState(d, 'acme', { env: withDedup(), now: () => t });
    other.markSeen('gitea', 'from-cli');
    other.addDeny('team:x', 'from the CLI');
    other.close();
    expect(held.hasSeen('gitea', 'from-cli')).toBe(true);
    expect(held.isDenied(['team:x'])).toEqual({ key: 'team:x', reason: 'from the CLI' });
    // 8 days on, the 7-day once_post marks and 60 s jira marks no longer count; the 30-day seen marks do
    expect(held.hasSeen('gitea', 'issue-1')).toBe(true);
    expect(held.hasSeen('jira', 'OPS-3')).toBe(false);
    reads(held);
    const h = held.storeHealth() as { shadow: { diffs: number }; reads: { store: number; fallbacks: number } };
    expect(h.reads.store).toBeGreaterThan(5);
    expect(h.reads.fallbacks).toBe(0);
    expect(h.shadow.diffs).toBe(0);
    held.close();
  });

  it('a key that went wrong in the store is a difference; a store module without key sets cannot hold the part', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withDedup(), ...quiet });
    ledger(s, 3);
    // marks reach the store through the outbox (applied before a read): apply them, then lose one
    mirrorOf(s).drain();
    mirrorOf(s).kv.setDel!(DEDUP_SETS.seen, ['gitea\u0000issue-1']);
    s.hasSeen('gitea', 'issue-1');
    expect((s.storeHealth() as { shadow: { diffs: number } }).shadow.diffs).toBe(1);
    s.close();
    const d2 = dir();
    const plain = new SqliteStateStore(join(d2, 'state.db'), { env: {} });
    plain.markSeen('gitea', 'x');
    const kv = loadKurwa({ DOP_KURWA_ADDON: ADDON! }).Store.open(join(d2, 'kurwa'), { durability: 'never' });
    const old = new Proxy(kv, { get: (o, p) => (p === 'setPut' ? undefined : Reflect.get(o, p)) }) as KurwaStore;
    const m = new StoreMirror(plain.db, old, new Set(['dedup']), { dir: join(d2, 'kurwa'), vectors: false, log: () => undefined });
    const [rep] = m.start();
    expect(rep).toMatchObject({ part: 'dedup', ok: false, result: 'failed' });
    expect(rep!.problems.join(' ')).toMatch(/predates ADR 0017 step 2/);
    expect(plain.hasSeen('gitea', 'x')).toBe(true);
    m.close(); kv.close(); plain.close();
  });
});

describe('the chain key (checkpoints of the sessions chain)', () => {
  const key = (n: number) => Buffer.alloc(32, n).toString('base64');
  it('a keys file: the first line signs, every line checks; else derived from the store key; else none', () => {
    const d = dir();
    writeFileSync(join(d, 'chain.keys'), `# newest first\nk2 ${key(2)}\nk1 ${key(1)}\n`);
    const f = chainKeys({ DOP_STORE_CHAIN_KEYS_FILE: join(d, 'chain.keys') });
    expect(f.source).toBe('file');
    expect(f.current!.id).toBe('k2');
    expect(Object.keys(f.all)).toEqual(['k2', 'k1']);
    writeFileSync(join(d, 'store.key'), `${key(7)}\n`);
    const a = chainKeys({ DOP_STORE_KEY_FILE: join(d, 'store.key') });
    const b = chainKeys({ DOP_STORE_KEY_FILE: join(d, 'store.key') });
    expect(a.source).toBe('derived');
    expect(a.current!.id).toMatch(/^store-[0-9a-f]{12}$/);
    expect(a.current!.key.equals(b.current!.key)).toBe(true);
    // not the master key itself
    expect(a.current!.key.equals(Buffer.alloc(32, 7))).toBe(false);
    expect(chainKeys({})).toEqual({ all: {}, source: 'none' });
    writeFileSync(join(d, 'bad.keys'), 'k1 c2hvcnQ=\n');
    expect(chainKeys({ DOP_STORE_CHAIN_KEYS_FILE: join(d, 'bad.keys') })).toMatchObject({ source: 'none', error: expect.stringMatching(/32 bytes/) });
  });
});

describe.skipIf(!COLD)('worker sessions with bodies on disk and a signed chain (ADR 0017 §5.1 needs)', () => {
  const withSessions = (more: Record<string, string> = {}) => env({ DOP_STORE_DUAL: 'knowledge,sessions', ...more });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
  const work = (s: SqliteStateStore, task: string, n: number, tick: () => void) => {
    for (let i = 0; i < n; i++) {
      const cmd = s.appendSession({ task, workspace: 'acme', kind: 'cmd', text: `kubectl get pods -n app-${i} — «${i}»`, step: `s${i % 3}` });
      s.appendSession({ task, workspace: 'acme', kind: 'out', text: `line ${i} `.repeat(30), step: `s${i % 3}`, stream: 'stdout', ref: cmd.seq }, { maxBytes: 4000 });
      tick();
    }
  };
  const reads = (s: SqliteStateStore, tasks: string[]) => tasks.flatMap((t) => [s.sessionEvents(t), s.sessionEvents(t, { after: 3, limit: 5 }), s.sessionEvents(t, { step: 's1' })]);
  const keysFile = (d: string, text: string) => { writeFileSync(join(d, 'chain.keys'), text); return join(d, 'chain.keys'); };
  const key = (n: number) => Buffer.alloc(32, n).toString('base64');

  it('lays the events out cold, answers pages as SQLite does, closes the chain past 2 × keep and verifies it with the keys', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const tick = () => { t += 60_000; };
    const d = dir();
    const keys = keysFile(mkdtempSync(join(tmpdir(), 'dop-keys-')), `k1 ${key(1)}\n`);
    const e = withSessions({ DOP_STORE_CHAIN_KEYS_FILE: keys, DOP_STORE_CHAIN_KEEP: '10', DOP_STORE_READ: 'sessions' });
    const s = openWorkspaceState(d, 'acme', { env: e, now: () => t, ...quiet });
    expect(s.migrations.find((x) => x.part === 'sessions')).toMatchObject({ result: 'copied', ok: true });
    expect(mirrorOf(s).kv.schema!(SESSION_EVENTS)).toMatchObject({ version: 2, coldBodies: true, fieldIndex: false });
    work(s, 'T-1', 8, tick);
    work(s, 'T-2', 6, tick);
    const sqliteFirst = reads(s, ['T-1', 'T-2']);
    // 28 rows > 2 × 10: all but the newest 10 are closed, signed with k1
    expect(mirrorOf(s).checkpointSessions()).toMatchObject({ ok: true, checkpoints: 1, unchecked: 0 });
    let h = (s.storeHealth() as { sessionsChain: ChainHealth }).sessionsChain;
    expect(h).toMatchObject({ first: 19, last: 28, checkpoints: 1, lastCheckpoint: { seq: 18, keyId: 'k1' }, signing: 'file', keyId: 'k1', verify: { ok: true } });
    expect(h.held).toBeUndefined();
    // a second look with nothing new closes nothing
    mirrorOf(s).checkpointSessions();
    expect((s.storeHealth() as { sessionsChain: ChainHealth }).sessionsChain.checkpoints).toBe(1);
    work(s, 'T-1', 3, tick);
    s.close();
    t += 8 * 86_400_000;
    // key rotation: a new key signs, the old line still checks
    writeFileSync(keys, `k2 ${key(2)}\nk1 ${key(1)}\n`);
    const again = openWorkspaceState(d, 'acme', { env: e, now: () => t, ...quiet });
    expect(again.migrations.find((x) => x.part === 'sessions')).toMatchObject({ result: 'already', ok: true });
    expect((again.storeHealth() as { reads: { serving: string[] } }).reads.serving).toEqual(['sessions']);
    work(again, 'T-3', 10, tick);
    const m = mirrorOf(again);
    expect(m.checkpointSessions()).toMatchObject({ ok: true, checkpoints: 2, unchecked: 0 });
    h = (again.storeHealth() as { sessionsChain: ChainHealth }).sessionsChain;
    expect(h).toMatchObject({ checkpoints: 2, lastCheckpoint: { keyId: 'k2' }, last: 54, first: 45 });
    // the store answers the pages (and they are SQLite's): no difference, no fallback
    const now = reads(again, ['T-1', 'T-2', 'T-3']);
    expect(now.slice(3, 6)).toEqual(sqliteFirst.slice(3, 6));
    const hh = again.storeHealth() as { shadow: { diffs: number }; reads: { store: number; fallbacks: number } };
    expect(hh.shadow.diffs).toBe(0);
    expect(hh.reads.fallbacks).toBe(0);
    expect(hh.reads.store).toBeGreaterThan(5);
    // a copy made again leaves out the events the closed rows hold: the chain does not grow
    expect(again.migrateStore({ parts: ['sessions'], force: true })).toMatchObject([{ result: 'copied', ok: true }]);
    expect(m.kv.chainLast(SESSION_EVENTS).seq).toBe(54);
    // without the old key the first checkpoint is not checked (counted), with a wrong one the chain does not verify
    expect(m.kv.chainVerify(SESSION_EVENTS, { k2: Buffer.alloc(32, 2) })).toMatchObject({ ok: true, checkpoints: 2, unchecked: 1 });
    expect(m.kv.chainVerify(SESSION_EVENTS, { k1: Buffer.alloc(32, 9), k2: Buffer.alloc(32, 2) })).toMatchObject({ ok: false });
    again.close();
  });

  it('a copy laid out before (bodies in memory) is made again cold; without a key no checkpoint is made and Health says why', () => {
    let t = Date.parse('2026-12-20T08:00:00Z');
    const tick = () => { t += 60_000; };
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: withSessions({ DOP_STORE_CHAIN_KEEP: '5' }), now: () => t, ...quiet });
    work(s, 'T-1', 10, tick);
    // as an older build left it: the report without a layout, the schema without bodies on disk
    const kv = mirrorOf(s).kv;
    const rep = JSON.parse(kv.cacheGet('meta:migrated:sessions')!) as Record<string, unknown>;
    delete rep.layout;
    kv.cacheSet('meta:migrated:sessions', JSON.stringify(rep));
    kv.schemaSet!(SESSION_EVENTS, { version: 1, indexes: [{ name: 'by_task', fields: ['task', 'seq'] }, { name: 'by_step', fields: ['task', 'step', 'seq'] }, { name: 'by_seq', fields: ['seq'] }] });
    s.close();
    const again = openWorkspaceState(d, 'acme', { env: withSessions({ DOP_STORE_CHAIN_KEEP: '5' }), now: () => t, ...quiet });
    expect(again.migrations.find((x) => x.part === 'sessions')).toMatchObject({ result: 'copied', ok: true });
    expect(mirrorOf(again).kv.schema!(SESSION_EVENTS)).toMatchObject({ coldBodies: true, fieldIndex: false });
    expect(mirrorOf(again).checkpointSessions()).toMatchObject({ ok: true, checkpoints: 0 });
    const h = (again.storeHealth() as { sessionsChain: ChainHealth }).sessionsChain;
    expect(h).toMatchObject({ first: 1, last: 20, checkpoints: 0, signing: 'none', held: expect.stringMatching(/no chain key/) });
    again.close();
  });
});
