import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { FtsTerms, SEARCH_EVAL_QUERIES, SqliteStateStore, StoreMirror, dualParts, loadEmbedded, openWorkspaceState, searchEval, type EmbeddedStore } from '../src/index.js';
import { DualKnowledgeStore } from '../src/knowledge-dual.js';

// The embedded store is a native module built elsewhere; these tests run when DOP_EMBEDDED_ADDON names it.
const ADDON = process.env.DOP_EMBEDDED_ADDON;
const MODEL = process.env.DOP_EMBED_MODEL;
const env = (more: Record<string, string> = {}) => ({ DOP_STORE: 'embedded-dual', ...(ADDON ? { DOP_EMBEDDED_ADDON: ADDON } : {}), ...more });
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
  it('is off unless DOP_STORE=embedded-dual; parts not ready yet are refused', () => {
    expect(dualParts({})).toBeUndefined();
    expect(dualParts({ DOP_STORE: 'embedded' })).toBeUndefined();
    expect([...dualParts({ DOP_STORE: 'embedded-dual' })!]).toEqual(['knowledge']);
    expect([...dualParts({ DOP_STORE: 'embedded-dual', DOP_STORE_DUAL: 'knowledge,spend' })!]).toEqual(['knowledge', 'spend']);
    expect([...dualParts({ DOP_STORE: 'embedded-dual', DOP_STORE_DUAL: 'knowledge,spend,audit' })!]).toEqual(['knowledge', 'spend', 'audit']);
    expect(() => dualParts({ DOP_STORE: 'embedded-dual', DOP_STORE_DUAL: 'knowledge,nope' })).toThrow(/nope/);
  });
  it('a store that cannot be loaded leaves dop on SQLite, with the reason in Health', () => {
    const s = openWorkspaceState(dir(), 'acme', { env: { DOP_STORE: 'embedded-dual', DOP_EMBEDDED_ADDON: '/nonexistent/embedded' }, ...quiet });
    expect(s.knowledge('acme')).not.toBeInstanceOf(DualKnowledgeStore);
    fill(s);
    expect(s.storeHealth()).toMatchObject({ mode: 'dual', open: false, error: expect.stringMatching(/cannot be opened/) });
    s.close();
  });
});

describe.skipIf(!ADDON)('knowledge written to both stores (DOP_STORE=embedded-dual)', () => {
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
    const mod = loadEmbedded({ DOP_EMBEDDED_ADDON: ADDON! });
    const raw = mod.Store.open(join(d, 'acme', 'embedded'), { durability: 'group' }) as unknown as EmbeddedStore;
    let calls = 0;
    const flaky = new Proxy(raw, { get: (t, p, r) => (p === 'chainImportMany' ? (...a: unknown[]) => { if (++calls === 2) throw new Error('disk full'); return (t.chainImportMany as (...x: unknown[]) => number).apply(t, a); } : Reflect.get(t, p, r)) });
    const m = new StoreMirror(db, flaky as EmbeddedStore, new Set(['knowledge']), { dir: join(d, 'acme', 'embedded'), vectors: false, shadowMs: 0 });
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

