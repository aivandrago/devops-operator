import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { AuditKindCache, AuditTaskIndex, auditKinds, auditSince, auditTop } from '../src/audit-scan.js';

function store(n: number, step = 60_000) {
  let now = Date.UTC(2026, 11, 1);
  const s = new SqliteStateStore(':memory:', { now: () => now });
  for (let i = 1; i <= n; i++) { now += step; s.audit({ task: `T-${i % 7}`, actor: 'core', kind: i % 3 ? 'task.state' : 'run', data: { i } }); }
  return { s, now: () => now, at: (t: number) => { now = t; } };
}

describe('audit reads without a full scan', () => {
  it('auditTop: the newest seq, 0 when empty, for any length', () => {
    expect(auditTop(new SqliteStateStore(':memory:'))).toBe(0);
    for (const n of [1, 2, 3, 7, 8, 9, 1000, 1025]) expect(auditTop(store(n).s)).toBe(n);
  });

  it('auditSince: exactly the rows at or after the time, oldest first, the same as a full scan', () => {
    const { s, now } = store(2500);
    for (const back of [0, 1, 59_999, 60_000, 8 * 3_600_000, 10 * 86_400_000]) {
      const since = now() - back;
      const want = s.auditRows(1, 1_000_000).filter((r) => r.at >= since).map((r) => r.seq);
      expect([...auditSince(s, since)].map((r) => r.seq)).toEqual(want);
    }
    expect([...auditSince(new SqliteStateStore(':memory:'), 0)]).toEqual([]);
  });

  it('auditSince reads few rows: bisection, then only the window', () => {
    const { s, now } = store(3000);
    let read = 0;
    const counted = { auditRows: (from?: number, limit?: number) => { const r = s.auditRows(from, limit); read += r.length; return r; } };
    expect([...auditSince(counted, now() - 30 * 60_000)].length).toBe(31);
    expect(read).toBeLessThan(120);
  });

  it('AuditTaskIndex: the newest rows of a task, kept from the tail, again from the start after a restore', () => {
    const { s } = store(100);
    const idx = new AuditTaskIndex(s);
    const want = (t: string, n: number) => s.auditRows(1, 1_000_000).filter((r) => r.task === t).slice(-n);
    expect(idx.rows('T-3', 5)).toEqual(want('T-3', 5));
    s.audit({ task: 'T-3', actor: 'core', kind: 'late', data: {} });
    expect(idx.rows('T-3', 5)).toEqual(want('T-3', 5));
    expect(idx.rows('T-3', 5).at(-1)?.kind).toBe('late');
    expect(idx.rows('none')).toEqual([]);
    // another chain under the same index (a restore): read again, never a row of the old one
    const other = store(10).s;
    (idx as unknown as { store: unknown }).store = other;
    expect(idx.rows('T-3', 50)).toEqual(other.auditRows(1, 100).filter((r) => r.task === 'T-3'));
  });

  it('AuditKindCache: the same rows as auditOf, new rows from the tail, again after a restore', () => {
    const w = store(300);
    const c = new AuditKindCache(w.s);
    const same = (kinds: string[], sinceMs?: number) => expect(c.of(kinds, sinceMs === undefined ? {} : { sinceMs })).toEqual(w.s.auditOf(kinds, sinceMs === undefined ? {} : { sinceMs }));
    same(['task.state']); same(['run']); same(['run', 'task.state']); same(['task.state'], w.now() - 3_600_000); same(['nothing']);
    w.at(w.now() + 1000);
    w.s.audit({ task: 'T-1', actor: 'core', kind: 'run', data: { late: true } });
    w.s.audit({ actor: 'core', kind: 'other', data: {} });
    same(['run']); same(['other']); same(['run', 'task.state'], w.now() - 120_000);
    expect(c.of(['run']).at(-1)?.data).toEqual({ late: true });
    (c as unknown as { store: unknown }).store = store(20).s;
    const fresh = (c as unknown as { store: SqliteStateStore }).store;
    expect(c.of(['run'])).toEqual(fresh.auditOf(['run']));
    expect(auditKinds(w.s)).toBe(auditKinds(w.s));
  });

  it('the audit table has an index by kind, made without a new schema version', () => {
    const s = new SqliteStateStore(':memory:');
    const db = (s as unknown as { db: { prepare(q: string): { all(): { name: string }[]; get(): Record<string, number> } } }).db;
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit'").all().map((r) => r.name)).toContain('audit_kind');
    const plan = JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT * FROM audit WHERE kind IN ('a', 'b') AND at >= 0 ORDER BY seq").all());
    expect(plan).toContain('audit_kind');
  });
});
