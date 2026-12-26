/**
 * The KurwaDB page's numbers (store-metrics.ts): calls by kind, the store against SQLite per kind and hour, the minute
 * sampler (24 h by the minute, 7 days by ten minutes), sizes and format from the store's files, the module's commit.
 * Pure parts with sample data; with DOP_KURWA_ADDON also the mirror's own metrics on a real store.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KindTimings, SAMPLE_FIELDS, Sampler, Versus, addonSha, diskOf, opKind, openWorkspaceState, snapshotFormat, type Sample, type StoreMetrics } from '../src/index.js';

const ADDON = process.env.DOP_KURWA_ADDON;
const sample = (at: number, over: Partial<Sample> = {}): Sample => ({ at, ...Object.fromEntries(SAMPLE_FIELDS.map((f) => [f, 1])), ...over }) as Sample;

describe('calls of the store by kind', () => {
  it('maps every method to its kind; stats and sync only count in the total', () => {
    expect([opKind('getBodies'), opKind('listIndexJson'), opKind('txn'), opKind('search'), opKind('chainVerify'), opKind('stats'), opKind('sync')]).toEqual(['get', 'list', 'put', 'search', 'chain', undefined, undefined]);
    const t = new KindTimings();
    const now = 1_800_000_000_000;
    for (let i = 0; i < 100; i++) t.add('get', 10, now - 1000);
    t.add('get', 1000, now - 1000);
    t.add('put', 50, now - 120_000); // older than a minute: in the count, not in ops/s
    t.add('stats', 5, now);
    const v = t.view(now);
    expect(v.count).toBe(103);
    expect(v.byKind.get).toMatchObject({ count: 101, p50us: 10, p99us: 10 });
    expect(v.byKind.get.opsPerSec).toBeCloseTo(101 / 60, 1);
    expect(v.byKind.put).toMatchObject({ count: 1, opsPerSec: 0, p50us: 50 });
    expect(v.byKind.search.count).toBe(0);
  });
});

describe('the store against SQLite', () => {
  it('per kind: p50/p99 of each side, the ratio (above 1: the store is faster), writes against SQLite transactions', () => {
    let t = Date.parse('2026-12-26T10:15:00Z');
    const v = new Versus(() => t);
    for (let i = 0; i < 99; i++) v.read('knowledge', 'fact-get', 8, 32);
    v.read('knowledge', 'fact-get', 4000, 32);
    for (let i = 0; i < 10; i++) v.read('audit', 'audit-tail', 900, 450);
    for (let i = 0; i < 20; i++) v.sqliteWrite(200);
    v.storeApply('knowledge', 500, 10); // 10 changes of 50 µs
    v.storeApply('spend', 0, 0); // nothing applied: nothing counted
    const rows = v.table(86_400_000);
    const get = rows.find((r) => r.kind === 'fact-get')!;
    expect(get).toMatchObject({ op: 'read', part: 'knowledge', store: { n: 100 }, sqlite: { n: 100 } });
    // log buckets of √2: within that of the true values
    expect(get.store.p50us).toBeGreaterThanOrEqual(8);
    expect(get.store.p50us).toBeLessThan(8 * Math.SQRT2 + 0.1);
    expect(get.store.p99us).toBeLessThan(20);
    expect(get.sqlite.p50us).toBeGreaterThanOrEqual(32);
    expect(get.ratio!).toBeGreaterThan(2.5);
    const tail = rows.find((r) => r.kind === 'audit-tail')!;
    expect(tail.ratio!).toBeLessThan(1);
    const w = rows.find((r) => r.kind === 'write:knowledge')!;
    expect(w).toMatchObject({ op: 'write', part: 'knowledge', store: { n: 10 }, sqlite: { n: 20 } });
    expect(w.ratio!).toBeGreaterThan(2);
    expect(rows.some((r) => r.kind === 'write:spend')).toBe(false);
    expect(rows.map((r) => r.op)).toEqual(['read', 'read', 'write']);
    // per hour; an hour of 8 days ago is gone, the range keeps only its hours
    expect(v.hourly(86_400_000)).toEqual([expect.objectContaining({ at: Date.parse('2026-12-26T10:00:00Z'), n: 110 })]);
    t += 3_600_000;
    v.read('knowledge', 'fact-get', 8, 32);
    expect(v.hourly(86_400_000)).toHaveLength(2);
    expect(v.hourly(10 * 60_000)).toHaveLength(1);
    t += 8 * 86_400_000;
    v.read('knowledge', 'fact-get', 8, 32);
    expect(v.hourly(30 * 86_400_000)).toHaveLength(1);
    expect(v.table(86_400_000).find((r) => r.kind === 'fact-get')!.store.n).toBe(1);
  });
});

describe('the minute sampler', () => {
  it('keeps 24 h by the minute and 7 days by ten minutes: rates averaged, p99 the highest, counters the last', () => {
    const s = new Sampler();
    const t0 = Date.parse('2026-12-26T00:00:00Z');
    for (let m = 0; m < 25 * 60; m++) s.add(sample(t0 + m * 60_000, { ops: m % 10, p99: m % 10 === 3 ? 900 : 10, records: m }));
    const day = s.series('24h', t0 + 25 * 60 * 60_000);
    expect(day.stepMs).toBe(60_000);
    expect(day.points).toHaveLength(24 * 60);
    expect(day.points[0]!.at).toBe(t0 + 60 * 60_000);
    const week = s.series('7d', t0 + 25 * 60 * 60_000);
    expect(week.stepMs).toBe(600_000);
    const first = week.points[0]!;
    expect(first).toMatchObject({ at: t0, ops: 4.5, p99: 900, records: 9 });
    // 149 ten-minute rows done, the 10 minutes of the slot under way as they are
    expect(week.points).toHaveLength(149 + 10);
    expect(s.tens.length).toBe(149);
    // the ring of minutes stays bounded
    for (let m = 0; m < 2000; m++) s.add(sample(t0 + (25 * 60 + m) * 60_000));
    expect(s.minutes.length).toBe(1440);
  });
});

describe('files and module', () => {
  it('sizes by file kind (snapshot, log, chains, cold bodies) and state.db; the snapshot format; the module commit', () => {
    const d = mkdtempSync(join(tmpdir(), 'dop-kwm-'));
    const k = join(d, 'kurwa');
    mkdirSync(k);
    writeFileSync(join(k, 'snapshot'), Buffer.concat([Buffer.from('KWS3'), Buffer.alloc(96)]));
    writeFileSync(join(k, 'wal-00000002.log'), Buffer.alloc(50));
    writeFileSync(join(k, 'chain-audit.log'), Buffer.alloc(30));
    writeFileSync(join(k, 'chain-knowledge.facts.log'), Buffer.alloc(20));
    writeFileSync(join(k, 'bodies-00000002.seg'), Buffer.alloc(10));
    writeFileSync(join(k, 'LOCK'), '');
    writeFileSync(join(d, 'state.db'), Buffer.alloc(4096));
    writeFileSync(join(d, 'state.db-wal'), Buffer.alloc(100));
    expect(diskOf(k, join(d, 'state.db'), 5)).toEqual({ at: 5, bytes: 210, snapshotBytes: 100, walBytes: 50, coldBytes: 10, chains: { audit: 30, 'knowledge.facts': 20 }, stateDbBytes: 4196 });
    expect(diskOf(join(d, 'none'), undefined, 1).bytes).toBe(0);
    expect(snapshotFormat(k)).toBe('KWS3');
    expect(snapshotFormat(d)).toBeNull();
    writeFileSync(join(k, 'KURWADB_SHA'), '7ab4b8c1234\n');
    expect(addonSha({ DOP_KURWA_ADDON: k })).toBe('7ab4b8c1234');
    expect(addonSha({ DOP_KURWA_ADDON: join(k, 'index.js') })).toBe('7ab4b8c1234');
    expect(addonSha({ DOP_KURWA_ADDON: d, KURWADB_SHA: 'f879e65' })).toBe('f879e65');
    expect(addonSha({ KURWADB_SHA: 'not a sha' })).toBeNull();
  });

  it('with the double write off there are no metrics (the card is not shown)', () => {
    const s = openWorkspaceState(mkdtempSync(join(tmpdir(), 'dop-kwm-off-')), 'acme', { env: {} });
    expect(s.storeMetrics()).toBeUndefined();
    s.close();
  });
});

describe.skipIf(!ADDON)('the mirror\'s metrics on a real store (DOP_STORE=kurwa-dual)', () => {
  it('kinds, the store against SQLite on side-by-side reads and writes, records, chains verified, a sample, no difference', () => {
    const d = mkdtempSync(join(tmpdir(), 'dop-kwm-real-'));
    const s = openWorkspaceState(d, 'acme', { env: { DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: 'knowledge,spend,audit', DOP_KURWA_ADDON: ADDON! }, shadowMs: 0, log: () => undefined });
    const k = s.knowledge('acme');
    for (let i = 0; i < 5; i++) k.addFact({ node: 'service:billing', text: `Billing fact ${i}`, status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    s.addSpend('T-1', 0.25);
    for (let i = 0; i < 20; i++) s.audit({ actor: 'core', kind: 'x', data: { i } });
    for (const f of k.listFacts()) k.getFact(f.id);
    s.spent('T-1');
    s.auditTail(10);
    const m = s.storeMetrics('24h') as StoreMetrics;
    expect(m).toMatchObject({ mode: 'dual', open: true, status: 'healthy', parts: ['knowledge', 'spend', 'audit'] });
    expect(m.ops.byKind.get.count + m.ops.byKind.list.count).toBeGreaterThan(0);
    expect(m.ops.byKind.chain.count).toBeGreaterThan(0);
    expect(m.versus.rows.filter((r) => r.op === 'read').length).toBeGreaterThan(0);
    expect(m.versus.rows.every((r) => r.op === 'write' || (r.store.n > 0 && r.sqlite.n > 0))).toBe(true);
    expect(m.versus.rows.find((r) => r.kind === 'write:knowledge')!.sqlite.n).toBeGreaterThan(0);
    expect(m.collections.find((c) => c.name === 'rec.facts')).toBeDefined();
    expect(m.chains.map((c) => c.name)).toContain('audit');
    expect(m.disk.bytes).toBeGreaterThan(0);
    expect(m.disk.stateDbBytes).toBeGreaterThan(0);
    expect(m.shadow.byPart.knowledge!.compared).toBeGreaterThan(0);
    expect(m.flip.map((f) => [f.part, f.state])).toEqual([['knowledge', 'not asked'], ['spend', 'not asked'], ['audit', 'not asked']]);
    expect(m.series.points.length).toBeGreaterThanOrEqual(1);
    expect(m.errors).toEqual({ count: 0, list: [] });
    // the Fleet card's call: no samples
    expect((s.storeMetrics('24h', { series: false }) as StoreMetrics).series.points).toEqual([]);
    s.close();
  });
});
