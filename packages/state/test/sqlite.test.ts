import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SqliteStateStore, openWorkspaceState } from '../src/index.js';
import { stateStoreContract } from './contract.js';

stateStoreContract('sqlite :memory:', (clock) => new SqliteStateStore(':memory:', { now: () => clock.t }));

describe('sqlite specifics', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'dop-state-'));

  it('one file per workspace, WAL, FULL sync, foreign keys', () => {
    const dir = tmp();
    const s = openWorkspaceState(dir, 'acme');
    expect(existsSync(join(dir, 'acme', 'state.db'))).toBe(true);
    const pragma = (p: string) => Object.values(s.db.prepare(`PRAGMA ${p}`).get() as object)[0];
    expect(pragma('journal_mode')).toBe('wal');
    expect(pragma('synchronous')).toBe(2);
    expect(pragma('foreign_keys')).toBe(1);
    s.close();
    expect(() => openWorkspaceState(dir, '../etc')).toThrow(/bad workspace/);
  });

  it('survives a reopen (migrations are idempotent)', () => {
    const file = join(tmp(), 'state.db');
    const a = new SqliteStateStore(file);
    a.markSeen('jira', 'x');
    a.audit({ actor: 'core', kind: 'start' });
    a.close();
    const b = new SqliteStateStore(file);
    expect(b.markSeen('jira', 'x')).toBe(false);
    expect(b.verifyAudit().ok).toBe(true);
    b.close();
  });

  it('audit rows cannot be updated or deleted through SQL', () => {
    const s = new SqliteStateStore(':memory:');
    s.audit({ actor: 'core', kind: 'x' });
    expect(() => s.db.exec(`UPDATE audit SET actor = 'evil'`)).toThrow(/append-only/);
    expect(() => s.db.exec('DELETE FROM audit')).toThrow(/append-only/);
  });

  it('detects tampering done behind the triggers', () => {
    const file = join(tmp(), 'state.db');
    const s = new SqliteStateStore(file);
    for (let i = 1; i <= 4; i++) s.audit({ task: 'PLAT-1', actor: 'core', kind: 'decision', data: { verdict: 'ask', i } });
    s.close();

    // an attacker with file access drops the triggers and edits a row
    const raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete;');
    raw.exec(`UPDATE audit SET data = '{"i":2,"verdict":"allow"}' WHERE seq = 2`);
    raw.close();
    const t = new SqliteStateStore(file);
    expect(t.verifyAudit()).toMatchObject({ ok: false, brokenAt: 2, reason: expect.stringContaining('hash') });
    t.close();

    // a deleted row is found too
    const raw2 = new DatabaseSync(file);
    raw2.exec('DELETE FROM audit WHERE seq = 3');
    raw2.close();
    const u = new SqliteStateStore(file);
    expect(u.verifyAudit()).toMatchObject({ ok: false, brokenAt: 2 });
    u.close();
  });

  it('detects a deleted row in an otherwise valid chain', () => {
    const file = join(tmp(), 'state.db');
    const s = new SqliteStateStore(file);
    for (let i = 1; i <= 3; i++) s.audit({ actor: 'core', kind: 'k', data: { i } });
    s.close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER audit_no_delete; DELETE FROM audit WHERE seq = 2;');
    raw.close();
    const t = new SqliteStateStore(file);
    expect(t.verifyAudit()).toMatchObject({ ok: false, brokenAt: 3, reason: 'missing row 2' });
    t.close();
  });

  it('backup writes a consistent copy', () => {
    const dir = tmp();
    const s = new SqliteStateStore(join(dir, 'state.db'));
    s.audit({ actor: 'core', kind: 'k' });
    s.backup(join(dir, 'backup', 'state-copy.db'));
    s.close();
    const b = new SqliteStateStore(join(dir, 'backup', 'state-copy.db'));
    expect(b.verifyAudit()).toEqual({ ok: true, rows: 1 });
    b.close();
  });

  it('a claim race between two connections has exactly one winner', () => {
    const file = join(tmp(), 'state.db');
    const a = new SqliteStateStore(file);
    const b = new SqliteStateStore(file);
    const results = [a.claimStep('PLAT-1/apply', 'wa', 60_000), b.claimStep('PLAT-1/apply', 'wb', 60_000)];
    expect(results.filter((r) => r.won)).toHaveLength(1);
    a.close();
    b.close();
  });
});
