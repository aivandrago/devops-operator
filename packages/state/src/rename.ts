/**
 * Renaming a work profile (SPEC §9.1.7): the rows of its state.db and config.db that carry its name are moved to the
 * new name, and its stored connections are encrypted again under the new name (their key and their authenticated
 * data are derived from it). One transaction per database: all or nothing. The opposite rename undoes it.
 *
 * - The audit is a hash chain and append-only: its rows keep the name they were written with. Readers of the audit
 *   accept a profile's former names (spec.aliases).
 * - Everything else that names the profile is moved: every `workspace` column of every table (also tables added
 *   later), the keys that start with it (decisions, work items, chat issues in the outbox, the kill switch), the
 *   resource keys a task pinned, and in config.db the versions, their `metadata.workspace` and the Workspace itself.
 * - Nothing else changes: a repository, a Policy or an environment that happens to share the old name keeps it.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openSqlite } from './sqlite-load.js';
import { canonicalJson, sha256 } from './hash.js';

type Row = Record<string, string | number | null | Uint8Array>;

export interface RenameCounts { [what: string]: number }

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function check(from: string, to: string): void {
  if (!NAME.test(from) || !NAME.test(to)) throw new Error(`a profile name is lower case letters, digits and dashes: "${from}" → "${to}"`);
  if (from === to) throw new Error(`"${from}" is already the name`);
}

function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const q = (t: string) => `"${t.replace(/"/g, '""')}"`;

/** Tables with a column of that name. */
function tablesWith(db: DatabaseSync, column: string): string[] {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Row[]).map((r) => String(r.name));
  return tables.filter((t) => {
    try { return (db.prepare(`PRAGMA table_info(${q(t)})`).all() as Row[]).some((c) => c.name === column); } catch { return false; }
  });
}

const has = (db: DatabaseSync, table: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
const hasColumn = (db: DatabaseSync, table: string, column: string) => has(db, table) && (db.prepare(`PRAGMA table_info(${q(table)})`).all() as Row[]).some((c) => c.name === column);

/** Moves the rows of state.db that name the profile `from` to `to`. Safe to run again: a second run changes nothing. */
export function renameInStateDb(path: string, from: string, to: string): RenameCounts {
  check(from, to);
  const db = openSqlite(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return tx(db, () => {
      const n: RenameCounts = {};
      const add = (k: string, c: number | bigint) => { if (Number(c)) n[k] = (n[k] ?? 0) + Number(c); };
      for (const t of tablesWith(db, 'workspace')) {
        if (t === 'audit') continue;
        add(t, db.prepare(`UPDATE ${q(t)} SET workspace = ? WHERE workspace = ?`).run(to, from).changes);
      }
      // keys made of the profile's name, a NUL, the asker and their own key
      for (const t of ['decisions', 'work_items']) {
        if (!hasColumn(db, t, 'once')) continue;
        // read as bytes, changed in JavaScript: SQLite's text functions, and some Node versions, stop at the NUL
        const put = db.prepare(`UPDATE ${t} SET once = ? WHERE id = ?`);
        for (const r of db.prepare(`SELECT id, CAST(once AS BLOB) AS once FROM ${t} WHERE once IS NOT NULL`).all() as Row[]) {
          const once = Buffer.from(r.once as Uint8Array).toString('utf8');
          if (once.startsWith(`${from}\0`)) add(`${t}.once`, put.run(`${to}\0${once.slice(from.length + 1)}`, Number(r.id)).changes);
        }
      }
      if (hasColumn(db, 'outbox', 'once')) {
        const p = `chat-issue:${from}:`;
        add('outbox.once', db.prepare('UPDATE outbox SET once = ? || substr(once, ?) WHERE substr(once, 1, ?) = ?').run(`chat-issue:${to}:`, p.length + 1, p.length, p).changes);
      }
      if (has(db, 'deny') && db.prepare('SELECT 1 FROM deny WHERE key = ?').get(`workspace:${from}`)) {
        // the kill switch: one row per profile
        db.prepare('DELETE FROM deny WHERE key = ?').run(`workspace:${to}`);
        add('deny', db.prepare('UPDATE deny SET key = ? WHERE key = ?').run(`workspace:${to}`, `workspace:${from}`).changes);
      }
      // the resources a task pinned: "Kind/<workspace>/name" → hash
      if (hasColumn(db, 'tasks', 'pins')) {
        const rows = db.prepare('SELECT key, pins FROM tasks WHERE instr(pins, ?) > 0').all(`/${from}/`) as Row[];
        const put = db.prepare('UPDATE tasks SET pins = ? WHERE key = ?');
        for (const r of rows) {
          let pins: unknown;
          try { pins = JSON.parse(String(r.pins)); } catch { continue; }
          if (!pins || typeof pins !== 'object' || Array.isArray(pins)) continue;
          let changed = false;
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(pins as Record<string, unknown>)) {
            const parts = k.split('/');
            if (parts.length === 3 && parts[1] === from) { out[`${parts[0]}/${to}/${parts[2]}`] = v; changed = true; } else out[k] = v;
          }
          if (changed) add('tasks.pins', put.run(JSON.stringify(out), String(r.key)).changes);
        }
      }
      return n;
    });
  } finally { db.close(); }
}

/** The key of a profile's connections, as connections.ts derives it. */
function connectionKey(master: Buffer, workspace: string): { key: Buffer; id: string } {
  const derive = (info: string, len: number) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `devops-operator/connections/v1/${info}/${workspace}`, len));
  return { key: derive('key', 32), id: derive('id', 8).toString('hex') };
}
const aad = (workspace: string, r: Row) => Buffer.from(canonicalJson({ workspace, name: String(r.name), provider: String(r.provider), version: Number(r.version), public: JSON.parse(String(r.public)) as Record<string, string> }));

export interface ConfigRenameOptions {
  /** The install's master key of the credential store; needed only when connections are stored. */
  masterKey?: () => Buffer | undefined;
  /**
   * The Workspace as the resource folder now declares it (metadata.name = `to`): its spec is laid over the renamed
   * Workspace in a new version, so a title or the aliases given with the rename count at once.
   */
  workspaceDoc?: Record<string, unknown>;
  by?: string;
  now?: () => number;
}

/**
 * Moves config.db from `from` to `to`: versions, their metadata.workspace, the Workspace resource, and the stored
 * connections (decrypted under the old name, encrypted under the new one; every row is checked before one is
 * written). Safe to run again.
 */
export function renameInConfigDb(path: string, from: string, to: string, o: ConfigRenameOptions = {}): RenameCounts {
  check(from, to);
  const db = openSqlite(path);
  const now = o.now ?? Date.now;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return tx(db, () => {
      const n: RenameCounts = {};
      const add = (k: string, c: number) => { if (c) n[k] = (n[k] ?? 0) + c; };
      if (has(db, 'versions')) {
        const rows = db.prepare("SELECT id, kind, workspace, name, doc FROM versions WHERE workspace = ? OR (kind = 'Workspace' AND name = ?)").all(from, from) as Row[];
        const put = db.prepare('UPDATE versions SET workspace = ?, name = ?, doc = ?, hash = ? WHERE id = ?');
        for (const r of rows) {
          const doc = JSON.parse(String(r.doc)) as { metadata?: Record<string, unknown> } & Record<string, unknown>;
          const isWs = r.kind === 'Workspace' && r.name === from;
          if (doc.metadata) {
            if (doc.metadata.workspace === from) doc.metadata.workspace = to;
            if (isWs && doc.metadata.name === from) doc.metadata.name = to;
          }
          put.run(r.workspace === from ? to : String(r.workspace), isWs ? to : String(r.name), JSON.stringify(doc), sha256(canonicalJson(doc)), Number(r.id));
          add(isWs ? 'versions.Workspace' : 'versions', 1);
        }
        // the folder's Workspace (name `to`) over the one in force: its title, colour and aliases count now
        const wd = o.workspaceDoc as { metadata?: { name?: unknown }; spec?: Record<string, unknown> } | undefined;
        const cur = db.prepare("SELECT * FROM versions WHERE kind = 'Workspace' AND workspace = '' AND name = ? AND status = 'running'").get(to) as Row | undefined;
        if (wd?.spec && wd.metadata?.name === to && cur) {
          const doc = JSON.parse(String(cur.doc)) as { spec?: Record<string, unknown> } & Record<string, unknown>;
          const next = { ...doc, spec: { ...(doc.spec ?? {}), ...wd.spec } };
          if (canonicalJson(next) !== canonicalJson(doc)) {
            const v = Number((db.prepare("SELECT max(version) v FROM versions WHERE kind = 'Workspace' AND workspace = '' AND name = ?").get(to) as Row).v) + 1;
            db.prepare("UPDATE versions SET status = 'superseded' WHERE id = ?").run(Number(cur.id));
            db.prepare("INSERT INTO versions (kind, workspace, name, version, doc, hash, by_whom, at, why, status, file) VALUES ('Workspace', '', ?, ?, ?, ?, ?, ?, ?, 'running', ?)")
              .run(to, v, JSON.stringify(next), sha256(canonicalJson(next)), o.by ?? 'core', now(), `profile renamed from ${from} to ${to}: title and aliases from the resource folder`, cur.file ?? null);
            add('versions.Workspace', 1);
          }
        }
      }
      if (has(db, 'connections')) {
        const rows = db.prepare('SELECT * FROM connections').all() as Row[];
        if (rows.length) {
          const master = o.masterKey?.();
          if (!master || master.length !== 32) throw new Error('the profile has stored connections: the key of the credential store is needed to rename it');
          const old = connectionKey(master, from);
          const neu = connectionKey(master, to);
          const plain: { r: Row; text: Buffer }[] = [];
          for (const r of rows) {
            if (r.key_id === neu.id) continue; // moved already
            if (r.key_id !== old.id) throw new Error(`connection ${String(r.name)} was not encrypted for profile ${from}: nothing was changed`);
            const data = Buffer.from(r.data as Uint8Array);
            try {
              const d = createDecipheriv('aes-256-gcm', old.key, Buffer.from(r.nonce as Uint8Array));
              d.setAAD(aad(from, r));
              d.setAuthTag(data.subarray(-16));
              plain.push({ r, text: Buffer.concat([d.update(data.subarray(0, -16)), d.final()]) });
            } catch { throw new Error(`connection ${String(r.name)} does not decrypt: nothing was changed`); }
          }
          const put = db.prepare('UPDATE connections SET key_id = ?, nonce = ?, data = ? WHERE name = ?');
          for (const { r, text } of plain) {
            const nonce = randomBytes(12);
            const c = createCipheriv('aes-256-gcm', neu.key, nonce);
            c.setAAD(aad(to, r));
            put.run(neu.id, nonce, Buffer.concat([c.update(text), c.final(), c.getAuthTag()]), String(r.name));
            text.fill(0);
            add('connections', 1);
          }
        }
      }
      return n;
    });
  } finally { db.close(); }
}
