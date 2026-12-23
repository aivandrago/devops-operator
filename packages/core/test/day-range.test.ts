import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { DAY_RANGES, UiPrefs, dayRange, dayView } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = 3_600_000;

describe('day timeline ranges: 24 h, 7 days, 30 days', () => {
  it('the ranges of before read as 24h; anything else is refused', () => {
    expect(['24h', '7d', '30d'].map(dayRange)).toEqual(['24h', '7d', '30d']);
    expect(['8h', '1h', '15m'].map(dayRange)).toEqual(['24h', '24h', '24h']);
    expect([undefined, '', '90d', 7, '24H'].map(dayRange)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(Object.fromEntries(Object.entries(DAY_RANGES).map(([k, r]) => [k, r.ms / r.bucketMs]))).toEqual({ '24h': 24, '7d': 28, '30d': 30 });
  });

  it('kept preferences of before read as 24h, and an old browser\'s value is kept as 24h', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-range-prefs-'));
    const file = join(dir, 'ui-prefs.json');
    writeFileSync(file, JSON.stringify({ v: 1, people: { anna: { global: {}, profiles: { acme: { range: '15m', usage: '7' } }, at: 1 } } }));
    const p = new UiPrefs(file);
    expect(p.get('anna', 'acme').profile).toEqual({ range: '24h', usage: '7' });
    // a write of other keys keeps working with the old value on file
    expect(p.put('anna', 'acme', { profile: { usage: '30' } }).profile).toEqual({ range: '24h', usage: '30' });
    expect(p.put('anna', 'acme', { profile: { range: '8h' } }).profile.range).toBe('24h');
    expect(p.put('anna', 'acme', { profile: { range: '30d' } }).profile.range).toBe('30d');
    expect(() => p.put('anna', 'acme', { profile: { range: '90d' } })).toThrow('not a value');
  });

  it('bars per hour, 6 hours, day; history that begins inside the window says when', () => {
    const now0 = Date.UTC(2026, 11, 22, 12, 0);
    let now = now0 - 10 * 24 * H;
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const cat = loadCatalogue(EXAMPLES);
    store.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'Rotate', state: 'New' });
    const ev = (t: number, to: string) => { now = t; store.audit({ task: 'OPS-1', actor: 'core', kind: 'task.state', data: { to } }); };
    ev(now0 - 10 * 24 * H, 'Executing'); // 10 days ago: history starts here
    ev(now0 - 3 * 24 * H - 30 * 60_000, 'AwaitingApproval'); // 3 days and half an hour ago
    ev(now0 - 90 * 60_000, 'Executing'); // an hour and a half ago
    ev(now0 - 10 * 60_000, 'Done'); // 10 minutes ago
    now = now0;
    const view = (r: keyof typeof DAY_RANGES) => dayView(store, { workspace: 'acme', cat, rangeMs: DAY_RANGES[r].ms, bucketMs: DAY_RANGES[r].bucketMs, me: 'anna', now });

    const d = view('24h');
    expect([d.bucketMs, d.buckets.length]).toEqual([H, 24]);
    expect(d.buckets[23]).toBe(1); // the last hour: Done
    expect(d.buckets[22]).toBe(1); // the hour before: Executing
    expect(d.buckets.reduce((a, b) => a + b, 0)).toBe(2);
    expect(d.since).toBeUndefined();

    const w = view('7d');
    expect([w.bucketMs, w.buckets.length]).toEqual([6 * H, 28]);
    expect(w.buckets[27]).toBe(2);
    expect(w.buckets[28 - 1 - Math.floor((3 * 24 * H + 30 * 60_000) / (6 * H))]).toBe(1);
    expect(w.buckets.reduce((a, b) => a + b, 0)).toBe(3);
    expect(w.since).toBeUndefined();

    const m = view('30d');
    expect([m.bucketMs, m.buckets.length]).toEqual([24 * H, 30]);
    expect(m.buckets.reduce((a, b) => a + b, 0)).toBe(4);
    expect(m.buckets[29]).toBe(2);
    expect(m.buckets[19]).toBe(1); // 10 days ago
    // the audit begins 10 days ago: the 30 days show what exists from there
    expect(m.since).toBe(now0 - 10 * 24 * H);
    expect(m.groups[0]!.lanes[0]!.segments[0]!.from).toBe(now0 - 10 * 24 * H);
  });
});
