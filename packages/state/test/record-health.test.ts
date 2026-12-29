import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backupGate, backupThresholds, liveBackup, openProfileState, recordCluster, recordStatus, type ClusterView, type RecordBackup, type RecordHealth } from '../src/index.js';

// Health in the record mode on a store cluster: the backup is the newest one the cluster reports now (not the one the
// start was checked with), and the replicas, leader, voters, lag and placement are shown.
const H = 3_600_000;
const now = 100 * H;

describe('record mode Health: the backup while the profile is open', () => {
  const atOpen: RecordBackup = { ok: true, at: now - 3 * H, lastOkAt: now - 3 * H, target: 'kurwa-cluster/old', by: 1 };

  it('shows the newest backup the cluster reports, not the one checked at the start', () => {
    const b = liveBackup(atOpen, { lastBackup: { ok: true, at: now - 10 * 60_000, target: 'kurwa-cluster/new' } as never }, {}, now);
    expect(b).toMatchObject({ ok: true, lastOkAt: now - 10 * 60_000, target: 'kurwa-cluster/new' });
  });

  it('the daily backup: fresh up to 26 h with the next one expected, late (still ok) up to 50 h, then bad, with the reason', () => {
    const at = (age: number) => liveBackup({ ...atOpen, at: now - 30 * 60_000, lastOkAt: now - 30 * 60_000 }, { lastBackup: { ok: true, at: now - age } as never }, {}, now);
    expect(at(150 * 60_000)).toMatchObject({ ok: true, lastOkAt: now - 150 * 60_000, nextAt: now - 150 * 60_000 + 24 * H, periodMs: 24 * H, warnMs: 26 * H, badMs: 50 * H });
    expect(at(150 * 60_000)).not.toHaveProperty('stale');
    expect(at(26 * H)).not.toHaveProperty('stale');
    expect(at(30 * H)).toMatchObject({ ok: true, stale: true, why: 'the last successful backup of the store cluster is 30 h old (a daily backup is expected; a warning after 26 h)' });
    expect(at(50 * H)).toMatchObject({ ok: true, stale: true });
    expect(at(52 * H)).toMatchObject({ ok: false, why: 'the last successful backup of the store cluster is 52 h old (a daily backup is expected; bad after 50 h)' });
    expect(at(52 * H)).not.toHaveProperty('stale');
    expect(at(80 * H).why).toMatch(/3 days old/);
  });

  it('the thresholds: from the period, or set in hours (bad never below warn)', () => {
    expect(backupThresholds({})).toEqual({ periodMs: 24 * H, warnMs: 26 * H, badMs: 50 * H });
    expect(backupThresholds({ DOP_STORE_BACKUP_PERIOD_MS: String(H) })).toEqual({ periodMs: H, warnMs: 3 * H, badMs: 4 * H });
    expect(backupThresholds({ DOP_STORE_BACKUP_WARN_HOURS: '30', DOP_STORE_BACKUP_BAD_HOURS: '72' })).toEqual({ periodMs: 24 * H, warnMs: 30 * H, badMs: 72 * H });
    expect(backupThresholds({ DOP_STORE_BACKUP_WARN_HOURS: '1.5' })).toMatchObject({ warnMs: 1.5 * H, badMs: 50 * H });
    expect(backupThresholds({ DOP_STORE_BACKUP_WARN_HOURS: '60' })).toMatchObject({ warnMs: 60 * H, badMs: 60 * H });
    expect(backupThresholds({ DOP_STORE_BACKUP_WARN_HOURS: 'x', DOP_STORE_BACKUP_BAD_HOURS: '-1' })).toEqual({ periodMs: 24 * H, warnMs: 26 * H, badMs: 50 * H });
    // set warn: a 3 h old backup is late; an hourly period speaks of an hourly backup
    expect(backupGate({ lastBackup: { ok: true, at: now - 3 * H } }, { DOP_STORE_BACKUP_WARN_HOURS: '2' }, now)).toMatchObject({ ok: true, stale: true, why: expect.stringMatching(/3 h old \(a daily backup is expected; a warning after 2 h\)/) });
    expect(backupGate({ lastBackup: { ok: true, at: now - 5 * H } }, { DOP_STORE_BACKUP_PERIOD_MS: String(H) }, now)).toMatchObject({ ok: false, why: expect.stringMatching(/5 h old \(an hourly backup is expected; bad after 4 h\)/) });
  });

  it('a failed run keeps the last good one and its age', () => {
    const b = liveBackup(atOpen, { lastBackup: { ok: false, at: now - 60_000, lastOkAt: now - 50 * 60_000, error: 'x failed' } as never }, {}, now);
    expect(b).toMatchObject({ ok: true, lastOkAt: now - 50 * 60_000, error: 'x failed' });
  });

  it('nothing reported yet: the start\'s backup, aged; started without one on purpose: kept as it was', () => {
    expect(liveBackup(atOpen, { lastBackup: null }, {}, now)).toMatchObject({ ok: true, lastOkAt: now - 3 * H, target: 'kurwa-cluster/old' });
    expect(liveBackup({ ...atOpen, lastOkAt: now - 60 * H }, { lastBackup: null }, {}, now)).toMatchObject({ ok: false, lastOkAt: now - 60 * H, target: 'kurwa-cluster/old', why: expect.stringMatching(/60 h old/) });
    expect(liveBackup({ ...atOpen, lastOkAt: now - 20 * 60_000 }, undefined, {}, now)).toMatchObject({ ok: true, lastOkAt: now - 20 * 60_000 });
    const accepted: RecordBackup = { ok: true, accepted: true, why: 'no backup' };
    expect(liveBackup(accepted, { lastBackup: null }, { DOP_STORE_RECORD_NO_BACKUP: 'accept' }, now)).toBe(accepted);
  });
});

describe('record mode Health: the cluster', () => {
  it('replicas, leader, voters, lag, placement and the client, nothing else', () => {
    const rep = (id: number, ok = true) => ({ addr: `kurwa-${id}:7700`, ok, at: now, id, state: id === 1 ? 'Leader' : 'Follower', applied: 90 - id, lag: ok ? id : null });
    const v = { addrs: 3, namespace: 'hs', at: now - 2000, reachable: 2, leader: 1, term: 4, voters: [0, 1, 2], learners: [], clusterId: 'c', replicas: [rep(0), rep(1), rep(2, false)],
      lastSnapshotIndex: 80, lastBackup: null, lease: { held: true }, client: { tls: true, token: false, features: ['tls'] } } as unknown as ClusterView;
    expect(recordCluster(v, { pods: 3, ready: 3, nodes: 1 })).toEqual({
      addrs: 3, reachable: 2, leader: 1, voters: [0, 1, 2], at: now - 2000,
      replicas: [{ addr: 'kurwa-0:7700', id: 0, ok: true, lag: 0 }, { addr: 'kurwa-1:7700', id: 1, ok: true, lag: 1 }, { addr: 'kurwa-2:7700', id: 2, ok: false, lag: null }],
      placement: { pods: 3, ready: 3, nodes: 1 }, client: { tls: true, token: false },
    });
    expect(recordCluster({ ...v, down: { since: now - 5000, why: 'no answer' } })).toMatchObject({ down: { since: now - 5000, why: 'no answer' } });
    expect(recordCluster(v)).not.toHaveProperty('placement');
  });
});

describe('record mode: the store page and its card (GET /api/store/metrics)', () => {
  const base: RecordHealth = {
    mode: 'record', backend: 'kurwa', open: true, lease: { held: true }, backup: { ok: true, lastOkAt: now - 10 * 60_000 },
    opened: { at: now - H, ms: 900, rows: 10, fresh: false }, txns: { count: 3, ops: 5, avgMs: 1, conflicts: 0, readBacks: 0, failures: 0 }, tables: [],
    cluster: { addrs: 3, reachable: 3, leader: 1, voters: [0, 1, 2], at: now, replicas: [] },
  };

  it('healthy: written, a fresh backup, every replica answers', () => {
    expect(recordStatus(base)).toEqual({ status: 'healthy', why: 'every part of the state is kept in the store' });
  });

  it('degraded: the backup too old (or none on purpose), a replica away, no leader, reads only; every reason named', () => {
    const old = recordStatus({ ...base, backup: { ok: false, lastOkAt: now - 52 * H, why: 'the last successful backup of the store cluster is 52 h old' } });
    expect(old).toEqual({ status: 'degraded', why: 'the last successful backup of the store cluster is 52 h old' });
    expect(recordStatus({ ...base, backup: { ok: true, stale: true, lastOkAt: now - 30 * H, why: '30 h old' } })).toEqual({ status: 'degraded', why: '30 h old' });
    expect(recordStatus({ ...base, backup: { ok: true, accepted: true, why: 'no backup' } })).toMatchObject({ status: 'degraded', why: 'no backup' });
    const two = recordStatus({ ...base, readOnly: 'the lease is held by core-2', cluster: { ...base.cluster!, reachable: 2, leader: null } });
    expect(two.status).toBe('degraded');
    expect(two.why).toBe('reads only: the lease is held by core-2; 2 of 3 replicas answer; no leader');
  });

  it('down: closed, an error, or no replica answers', () => {
    expect(recordStatus({ ...base, open: false })).toMatchObject({ status: 'down' });
    expect(recordStatus({ ...base, error: 'KURWA_TIMEOUT' })).toEqual({ status: 'down', why: 'KURWA_TIMEOUT' });
    expect(recordStatus({ ...base, cluster: { ...base.cluster!, reachable: 0, down: { since: now, why: 'no answer' } } })).toEqual({ status: 'down', why: 'no replica answers: no answer' });
  });

  it.runIf(!!process.env.DOP_KURWA_ADDON)('an embedded record answers the metrics as the record, not as off', () => {
    const s = openProfileState(mkdtempSync(join(tmpdir(), 'dop-rec-m-')), 'acme', { env: { DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_KURWA_ADDON: process.env.DOP_KURWA_ADDON! }, log: () => undefined });
    try {
      const m = s.storeMetrics() as unknown as Record<string, unknown>;
      expect(m).toMatchObject({ mode: 'record', backend: 'kurwa-embedded', open: true, status: 'degraded', why: expect.stringMatching(/no backup of its own/), now: expect.any(Number) });
      expect(m).not.toHaveProperty('view');
      expect((m.tables as unknown[]).length).toBeGreaterThan(0);
    } finally { s.close(); }
  });
});
