import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StoreHistory, type HistoryCounts } from '../src/index.js';
import { stateIn } from './stores.js';

// The history of the store's page: counts per hour, kept over a restart; an hour nobody counted is null, not zero.
const H = 3_600_000;
const T = 500_000 * H + 20 * 60_000;
const c = (o: Partial<HistoryCounts> = {}): HistoryCounts => ({ txns: 0, ops: 0, us: 0, maxUs: 0, conflicts: 0, failures: 0, searches: 0, searchUs: 0, ...o });

describe('StoreHistory', () => {
  it('adds up an hour, keeps the slowest, says averages in ms, leaves gaps as null', () => {
    const h = new StoreHistory();
    h.add(T - 3 * H, c({ txns: 1, ops: 2, us: 1000, maxUs: 1000 }), 10);
    h.add(T, c({ txns: 2, ops: 5, us: 6000, maxUs: 4000, searches: 2, searchUs: 3000 }), 12);
    h.add(T + 60_000, c({ txns: 2, ops: 1, us: 2000, maxUs: 1500, conflicts: 1, failures: 2 }), 13);
    const s = h.series('24h', T + 60_000);
    expect(s.at).toHaveLength(24);
    expect(s.at.at(-1)).toBe(T - (T % H));
    expect(s.since).toBe(T - (T % H) - 3 * H);
    expect(s.ops.slice(-4)).toEqual([2, null, null, 6]);
    expect(s.avgMs.at(-1)).toBe(2);
    expect(s.maxMs.at(-1)).toBe(4);
    expect(s.problems.at(-1)).toBe(3);
    expect(s.searches.at(-1)).toBe(2);
    expect(s.searchMs.at(-1)).toBe(1.5);
    expect(s.searchMs.at(-4)).toBeNull();
    expect(s.records.slice(-4)).toEqual([10, null, null, 13]);
    expect(h.series('7d', T).at).toHaveLength(168);
  });

  it('keeps seven days; reads its own file back; another file is a new history', () => {
    const h = new StoreHistory();
    for (let i = 0; i < 200; i++) h.add(T + i * H, c({ ops: 1 }));
    const back = StoreHistory.read(h.text());
    expect((JSON.parse(back.text()) as { hours: unknown[] }).hours).toHaveLength(168);
    expect(back.series('7d', T + 199 * H).ops.every((v) => v === 1)).toBe(true);
    for (const bad of [undefined, '', 'x', '{}', '{"v":2,"hours":[]}', '{"v":1,"hours":[{"at":1},null]}']) expect(StoreHistory.read(bad).series('24h', T).since, String(bad)).toBeNull();
  });
});

describe('the store page of a profile', () => {
  it('counts writes and searches, the records of each table and the engine; a restart keeps them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-hist-'));
    let now = T;
    const a = stateIn(dir, { now: () => now });
    a.audit({ actor: 'test', kind: 'x', data: {} });
    a.audit({ actor: 'test', kind: 'x', data: {} });
    a.profile.searched(2000);
    const m = a.storeMetrics('24h');
    expect(m.series!.ops.at(-1)).toBeGreaterThanOrEqual(2);
    expect(m.series!.searches.at(-1)).toBe(1);
    expect(m.series!.searchMs.at(-1)).toBe(2);
    expect(m.records!.audit).toBe(2);
    expect(m.series!.records.at(-1)).toBe(Object.values(m.records!).reduce((x, y) => x + y, 0));
    expect(m.engine).toMatchObject({ scope: 'profile' });
    expect(m.engine!.docs).toBeGreaterThan(0);
    // asked twice: nothing is counted twice
    expect(a.storeMetrics('24h').series!.ops).toEqual(m.series!.ops);
    // the card asks without the history
    expect(a.storeMetrics('24h', { series: false })).not.toHaveProperty('series');
    a.close();

    now = T + 2 * H;
    const b = stateIn(dir, { now: () => now });
    const s = b.storeMetrics('7d').series!;
    expect(s.at).toHaveLength(168);
    expect(s.ops.at(-3)).toBe(m.series!.ops.at(-1));
    expect(s.searches.at(-3)).toBe(1);
    expect(s.ops.at(-2)).toBeNull();
    b.close();
  });
});
