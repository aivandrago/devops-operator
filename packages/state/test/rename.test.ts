import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigStore, ConnectionStore, openWorkspaceState, renameInConfigDb, renameInStateDb } from '../src/index.js';

// read as bytes: some Node versions (22) stop a text value at the NUL
const onceOf = (db: DatabaseSync) => Buffer.from((db.prepare('SELECT CAST(once AS BLOB) AS once FROM decisions').get() as { once: Uint8Array }).once).toString('utf8');

describe('renaming a profile in its databases', () => {
  it('moves workspace columns, keys and pins; leaves the audit; runs again without change; undoes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-rn-st-'));
    const st = openWorkspaceState(dir, 'sandbox');
    st.upsertTask({ key: 'acme/dop-sandbox#1', workspace: 'sandbox', title: 't', state: 'New', env: 'sandbox', pins: { 'Agent/sandbox/a': 'h', 'Agent/_shared/b': 'h2' } });
    st.addDecision({ workspace: 'sandbox', once: 'k', createdBy: 'bot', title: 'Q', question: 'q?', options: [{ id: 'y', label: 'Y' }], allowText: false, urgency: 'normal', answerers: [], tags: [] } as never);
    st.addDeny('workspace:sandbox', 'stop');
    st.audit({ actor: 'core', kind: 'x', data: { workspace: 'sandbox' } });
    st.close();
    const path = join(dir, 'sandbox', 'state.db');
    const n = renameInStateDb(path, 'sandbox', 'hs');
    expect(n).toMatchObject({ tasks: 1, decisions: 1, 'decisions.once': 1, deny: 1, 'tasks.pins': 1 });
    expect(renameInStateDb(path, 'sandbox', 'hs')).toEqual({});
    const db = new DatabaseSync(path);
    const t = db.prepare('SELECT workspace, env, key, pins FROM tasks').get() as Record<string, string>;
    // the environment and a repository that share the old name keep it
    expect(t).toMatchObject({ workspace: 'hs', env: 'sandbox', key: 'acme/dop-sandbox#1' });
    expect(JSON.parse(t.pins!)).toEqual({ 'Agent/hs/a': 'h', 'Agent/_shared/b': 'h2' });
    expect(onceOf(db)).toBe('hs\0bot\0k');
    expect(db.prepare('SELECT key FROM deny').all()).toEqual([{ key: 'workspace:hs' }]);
    expect(String((db.prepare("SELECT data FROM audit WHERE kind = 'x'").get() as { data: string }).data)).toContain('"sandbox"');
    db.close();
    const s2 = openWorkspaceState(dir, 'sandbox');
    expect(s2.verifyAudit().ok).toBe(true);
    s2.close();
    renameInStateDb(path, 'hs', 'sandbox');
    const db2 = new DatabaseSync(path);
    expect(db2.prepare('SELECT workspace FROM tasks').get()).toEqual({ workspace: 'sandbox' });
    expect(onceOf(db2)).toBe('sandbox\0bot\0k');
    db2.close();
  });

  it('moves config versions and encrypts connections again; refuses without the key, changing nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-rn-cf-'));
    const path = join(dir, 'config.db');
    const c = new ConfigStore(path);
    c.save({ kind: 'Workspace', workspace: '', name: 'sandbox', doc: { kind: 'Workspace', metadata: { name: 'sandbox' }, spec: { title: 'Sandbox', policy: 'sandbox' } }, by: 'import', why: 'x' });
    c.save({ kind: 'Policy', workspace: 'sandbox', name: 'sandbox', doc: { kind: 'Policy', metadata: { name: 'sandbox', workspace: 'sandbox' }, spec: { environments: { sandbox: {} } } }, by: 'import', why: 'x' });
    const key = randomBytes(32);
    new ConnectionStore(c.db, 'sandbox', () => key).put({ name: 'claude', provider: 'claude', public: {}, secret: { token: 's3cret' }, by: 'a' });
    c.close();
    expect(() => renameInConfigDb(path, 'sandbox', 'hs')).toThrow(/key of the credential store/);
    expect(() => renameInConfigDb(path, 'sandbox', 'hs', { masterKey: () => randomBytes(32) })).toThrow(/not encrypted for profile sandbox/);
    const n = renameInConfigDb(path, 'sandbox', 'hs', { masterKey: () => key, workspaceDoc: { kind: 'Workspace', metadata: { name: 'hs' }, spec: { title: 'Hypersurgery', aliases: ['sandbox'] } } });
    expect(n).toMatchObject({ connections: 1, versions: 1, 'versions.Workspace': 2 });
    expect(renameInConfigDb(path, 'sandbox', 'hs', { masterKey: () => key })).toEqual({});
    const c2 = new ConfigStore(path);
    expect(c2.current('Workspace', undefined, 'hs')!.doc).toMatchObject({ metadata: { name: 'hs' }, spec: { title: 'Hypersurgery', aliases: ['sandbox'], policy: 'sandbox' } });
    expect(c2.history('Workspace', undefined, 'hs')).toHaveLength(2);
    // the Policy keeps its name and its environment; only its profile changes
    expect(c2.current('Policy', 'hs', 'sandbox')!.doc).toMatchObject({ metadata: { name: 'sandbox', workspace: 'hs' }, spec: { environments: { sandbox: {} } } });
    expect(new ConnectionStore(c2.db, 'hs', () => key).open('claude').secret).toEqual({ token: 's3cret' });
    c2.close();
  });
});
