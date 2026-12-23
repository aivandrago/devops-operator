import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigStore, openConfigStore } from '../src/index.js';

const doc = (enabled: boolean) => ({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Source', metadata: { name: 's' }, spec: { type: 'skt', enabled } });

describe('config.db', () => {
  it('a save adds a version and keeps the one before', () => {
    let t = 1000;
    const c = new ConfigStore(':memory:', { now: () => t++ });
    const v1 = c.save({ kind: 'Source', workspace: 'acme', name: 's', doc: doc(false), by: 'anna', why: 'off' });
    const v2 = c.save({ kind: 'Source', workspace: 'acme', name: 's', doc: doc(true), by: 'anna', why: 'on' });
    expect([v1.version, v2.version]).toEqual([1, 2]);
    expect(c.current('Source', 'acme', 's')).toMatchObject({ version: 2, by: 'anna', why: 'on', doc: doc(true) });
    expect(c.history('Source', 'acme', 's').map((v) => v.status)).toEqual(['superseded', 'running']);
    expect(c.running()).toHaveLength(1);
    expect(() => c.db.exec('DELETE FROM versions')).toThrow('config versions are kept');
  });

  it('a proposal counts only when a second person approves it, against the version it was made on', () => {
    const c = new ConfigStore(':memory:');
    const p = c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(true), by: 'anna', why: 'new' });
    expect(c.current('Source', '', 's')).toBeUndefined();
    expect(c.pending()).toHaveLength(1);
    expect(() => c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(true), by: 'boris', why: 'x' })).toThrow('already has a proposal');
    expect(() => c.decide(p.id, 'anna', 'approved')).toThrow('a second person');
    expect(c.decide(p.id, 'boris', 'approved')).toMatchObject({ status: 'running', decidedBy: 'boris' });
    expect(() => c.decide(p.id, 'boris', 'approved')).toThrow('no proposal');

    const q = c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(false), by: 'anna', why: 'later' });
    c.save({ kind: 'Source', workspace: '', name: 's', doc: doc(true), by: 'carl', why: 'meanwhile' });
    expect(() => c.decide(q.id, 'boris', 'approved')).toThrow('changed since');
    expect(c.decide(q.id, 'boris', 'rejected', 'stale')).toMatchObject({ status: 'rejected', comment: 'stale' });
  });

  it('solo owner: the author approves their own proposal only with self, and it is marked solo', () => {
    const c = new ConfigStore(':memory:');
    const p = c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(true), by: 'anna', why: 'new' });
    expect(() => c.decide(p.id, 'anna', 'approved')).toThrow('a second person');
    expect(() => c.decide(p.id, 'boris', 'approved', undefined, { self: true })).toThrow('proposed by anna');
    expect(c.decide(p.id, 'anna', 'approved', 'alone', { self: true })).toMatchObject({ status: 'running', decidedBy: 'anna', solo: true });
    expect(c.history('Source', '', 's').at(-1)!.solo).toBe(true);
    const q = c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(false), by: 'anna', why: 'off' });
    expect(c.decide(q.id, 'boris', 'approved').solo).toBeUndefined();
  });

  it('lives next to state.db and survives a reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-config-'));
    const a = openConfigStore(dir, 'acme');
    a.save({ kind: 'Intake', name: 'slack', doc: doc(false), by: 'anna', why: 'quiet' });
    a.close();
    const b = openConfigStore(dir, 'acme');
    expect(b.current('Intake', '', 'slack')!.why).toBe('quiet');
    b.close();
    expect(() => openConfigStore(dir, '../x')).toThrow('bad workspace');
  });
});
