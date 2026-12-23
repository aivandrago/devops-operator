import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConnectionStore } from '../src/index.js';

const SECRET = 'lin_api_very-secret-value-123';
const put = (s: ConnectionStore, name = 'linear', token = SECRET) => s.put({ name, provider: 'linear', public: { site: 'x' }, secret: { token }, by: 'anna' });

describe('ConnectionStore', () => {
  it('keeps values encrypted on disk and gives them back only to open()', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-conn-'));
    const db = new DatabaseSync(join(dir, 'config.db'));
    db.exec('PRAGMA journal_mode = WAL');
    const key = randomBytes(32);
    const s = new ConnectionStore(db, 'acme', () => key);
    const c = put(s);
    expect(c).toMatchObject({ name: 'linear', version: 1, secretFields: ['token'], updatedBy: 'anna' });
    expect(JSON.stringify([c, s.list()])).not.toContain(SECRET);
    expect(s.open('linear').secret).toEqual({ token: SECRET });
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f)).includes(SECRET), f).toBe(false);
    db.close();
  });

  it('a replacement is a new version and forgets the old test', () => {
    const key = randomBytes(32);
    const s = new ConnectionStore(new DatabaseSync(':memory:'), 'acme', () => key);
    put(s);
    s.recordTest('linear', 1, true, 'anna');
    expect(s.get('linear')!.test).toMatchObject({ ok: true, note: 'anna' });
    expect(put(s, 'linear', 'other-value').version).toBe(2);
    expect(s.get('linear')!.test).toBeUndefined();
    s.recordTest('linear', 1, true, 'late answer for the old value');
    expect(s.get('linear')!.test).toBeUndefined();
    expect(s.open('linear').secret.token).toBe('other-value');
  });

  it('another key, another workspace, a changed or a swapped row: none decrypts', () => {
    const db = new DatabaseSync(':memory:');
    const key = randomBytes(32);
    const s = new ConnectionStore(db, 'acme', () => key);
    put(s); put(s, 'second', 'second-value');
    expect(() => new ConnectionStore(db, 'acme', () => randomBytes(32)).open('linear')).toThrow(/another key/);
    expect(() => put(new ConnectionStore(db, 'acme', () => randomBytes(32)), 'third')).toThrow(/another key/);
    expect(() => new ConnectionStore(db, 'globex', () => key).open('linear')).toThrow(/another key/);
    expect(() => new ConnectionStore(db, 'acme', () => undefined).open('linear')).toThrow(/key of the credential store is missing/);
    db.exec(`UPDATE connections SET public = '{"site":"evil"}' WHERE name = 'linear'`);
    expect(() => s.open('linear')).toThrow(/does not decrypt/);
    db.exec(`UPDATE connections SET data = (SELECT data FROM connections WHERE name = 'linear'), nonce = (SELECT nonce FROM connections WHERE name = 'linear') WHERE name = 'second'`);
    expect(() => s.open('second')).toThrow(/does not decrypt/);
    expect(s.remove('linear')).toBe(true);
    expect(() => s.open('linear')).toThrow(/no connection/);
  });

  it('the key is made only with the first connection', () => {
    const asked: boolean[] = [];
    const key = randomBytes(32);
    const s = new ConnectionStore(new DatabaseSync(':memory:'), 'acme', (create) => { asked.push(create); return key; });
    s.list();
    put(s); put(s, 'b'); s.open('b');
    expect(asked).toEqual([true, false, false]);
    expect(() => put(s, 'Bad Name')).toThrow(/lower case/);
  });
});
