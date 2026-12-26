/**
 * The config store `config.db` (SPEC §5.10.6): one row per resource version, never overwritten.
 * A version is `running` (in force), `proposed` (W1, waits for a second person), `rejected`, or `superseded`
 * (a running version that a later one replaced). The version in force for a resource is its running row.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openSqlite } from './sqlite-load.js';
import { canonicalJson, sha256 } from './hash.js';
import { StateError } from './store.js';
import { newerSchema } from './sqlite.js';
import { attachConfigDb, configWritten, detachConfigDb, dirKey } from './store-rows.js';

/**
 * The schema version of config.db, kept in its meta table under `schema`. Raise it with every change of the tables
 * that an older build could not read correctly; an older build then refuses the file instead of misreading it.
 *   1: versions (+ file, solo), meta, connections (0.1.0)
 */
export const CONFIG_SCHEMA = 1;

export type ConfigStatus = 'running' | 'proposed' | 'rejected' | 'superseded';

export interface ConfigVersion {
  id: number;
  kind: string;
  /** '' for a shared resource. */
  workspace: string;
  name: string;
  version: number;
  doc: Record<string, unknown>;
  hash: string;
  by: string;
  at: number;
  why: string;
  status: ConfigStatus;
  /** For a proposal: the running version it was made against (0: none). */
  base: number;
  decidedBy?: string;
  decidedAt?: number;
  comment?: string;
  /** The folder file the resource came from: relative paths in it (an agent's instructions) resolve from there. */
  file?: string;
  /** Approved by its own author in solo owner mode (the profile has one person). */
  solo?: boolean;
}

export interface ConfigInput {
  kind: string;
  workspace?: string;
  name: string;
  doc: Record<string, unknown>;
  by: string;
  why: string;
  file?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS versions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL, workspace TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
  doc TEXT NOT NULL, hash TEXT NOT NULL, by_whom TEXT NOT NULL, at INTEGER NOT NULL, why TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','proposed','rejected','superseded')),
  base INTEGER NOT NULL DEFAULT 0, decided_by TEXT, decided_at INTEGER, comment TEXT,
  UNIQUE (kind, workspace, name, version)
);
CREATE INDEX IF NOT EXISTS versions_key ON versions (kind, workspace, name, status);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS versions_no_delete BEFORE DELETE ON versions BEGIN SELECT RAISE(ABORT, 'config versions are kept'); END;
`;

type Row = Record<string, string | number | null>;

function toVersion(r: Row): ConfigVersion {
  return {
    id: Number(r.id), kind: String(r.kind), workspace: String(r.workspace), name: String(r.name), version: Number(r.version),
    doc: JSON.parse(String(r.doc)) as Record<string, unknown>, hash: String(r.hash), by: String(r.by_whom), at: Number(r.at), why: String(r.why),
    status: String(r.status) as ConfigStatus, base: Number(r.base),
    ...(r.decided_by !== null && r.decided_by !== undefined ? { decidedBy: String(r.decided_by) } : {}),
    ...(r.decided_at !== null && r.decided_at !== undefined ? { decidedAt: Number(r.decided_at) } : {}),
    ...(r.comment !== null && r.comment !== undefined ? { comment: String(r.comment) } : {}),
    ...(r.file !== null && r.file !== undefined ? { file: String(r.file) } : {}),
    ...(Number(r.solo) === 1 ? { solo: true } : {}),
  };
}

export class ConfigStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(readonly path: string, opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = openSqlite(path);
    this.db.exec('PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    // a newer file is refused before anything is written to it, the journal mode and the tables included
    const hasMeta = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
    const schema = hasMeta ? Number(this.meta('schema') ?? 0) : 0;
    if (schema > CONFIG_SCHEMA) {
      this.db.close();
      throw new StateError(newerSchema(path, 'config', schema, CONFIG_SCHEMA), 'invalid');
    }
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(SCHEMA);
    const cols = (this.db.prepare('PRAGMA table_info(versions)').all() as Row[]).map((c) => String(c.name));
    if (!cols.includes('file')) this.db.exec('ALTER TABLE versions ADD COLUMN file TEXT');
    if (!cols.includes('solo')) this.db.exec('ALTER TABLE versions ADD COLUMN solo INTEGER');
    if (schema < CONFIG_SCHEMA) this.setMeta('schema', String(CONFIG_SCHEMA));
    // part config of the double write: every table of this file kept as rows in the profile's store too (store-rows.ts)
    if (path !== ':memory:') attachConfigDb(dirKey(path), this.db);
  }

  /** A setting of the store itself, e.g. when the folder was imported. */
  meta(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    return r ? String(r.value) : undefined;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /** No version at all: a fresh store. */
  isEmpty(): boolean {
    return !(this.db.prepare('SELECT 1 FROM versions LIMIT 1').get());
  }

  close(): void {
    if (this.path !== ':memory:') detachConfigDb(dirKey(this.path), this.db);
    this.db.close();
  }

  /** Several saves in one transaction: all or none, and one sync to disk (the folder import). */
  batch<T>(fn: () => T): T { return this.tx(fn); }

  private inTx = false;

  private tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      configWritten(this.db);
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already gone */ }
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  private nextVersion(kind: string, ws: string, name: string): number {
    const r = this.db.prepare('SELECT coalesce(max(version), 0) AS v FROM versions WHERE kind = ? AND workspace = ? AND name = ?').get(kind, ws, name) as Row;
    return Number(r.v) + 1;
  }

  /** The version in force, if the store has one. */
  current(kind: string, workspace: string | undefined, name: string): ConfigVersion | undefined {
    const r = this.db.prepare("SELECT * FROM versions WHERE kind = ? AND workspace = ? AND name = ? AND status = 'running'").get(kind, workspace ?? '', name) as Row | undefined;
    return r ? toVersion(r) : undefined;
  }

  /** Every version in force: what overlays the resource folder. */
  running(): ConfigVersion[] {
    return (this.db.prepare("SELECT * FROM versions WHERE status = 'running' ORDER BY id").all() as Row[]).map(toVersion);
  }

  pending(): ConfigVersion[] {
    return (this.db.prepare("SELECT * FROM versions WHERE status = 'proposed' ORDER BY id").all() as Row[]).map(toVersion);
  }

  get(id: number): ConfigVersion | undefined {
    const r = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(id) as Row | undefined;
    return r ? toVersion(r) : undefined;
  }

  /**
   * Rewrite the apiVersion of every stored version (running, proposed, superseded, rejected) from one of `from` to
   * `to`, with its hash; nothing else of a version changes. Idempotent: a second run finds nothing. `dryRun` only
   * counts. Before it writes, the file is copied with VACUUM INTO to `backup` (if given), so the copy is consistent.
   * The rename to dop (docs/cli.md); dop reads both, so this is tidiness, and `from`/`to` swapped undoes it.
   */
  rewriteApiVersion(from: readonly string[], to: string, o: { dryRun?: boolean; backup?: string } = {}): { versions: number; rewritten: number; backup?: string } {
    const rows = this.db.prepare('SELECT id, doc FROM versions ORDER BY id').all() as Row[];
    const hits: { id: number; doc: Record<string, unknown> }[] = [];
    for (const r of rows) {
      const doc = JSON.parse(String(r.doc)) as Record<string, unknown>;
      if (typeof doc.apiVersion === 'string' && from.includes(doc.apiVersion)) hits.push({ id: Number(r.id), doc: { ...doc, apiVersion: to } });
    }
    if (o.dryRun || !hits.length) return { versions: rows.length, rewritten: hits.length };
    if (o.backup) this.db.prepare('VACUUM INTO ?').run(o.backup);
    this.tx(() => {
      const up = this.db.prepare('UPDATE versions SET doc = ?, hash = ? WHERE id = ?');
      for (const h of hits) up.run(JSON.stringify(h.doc), sha256(canonicalJson(h.doc)), h.id);
    });
    return { versions: rows.length, rewritten: hits.length, ...(o.backup ? { backup: o.backup } : {}) };
  }

  history(kind: string, workspace: string | undefined, name: string): ConfigVersion[] {
    return (this.db.prepare('SELECT * FROM versions WHERE kind = ? AND workspace = ? AND name = ? ORDER BY version').all(kind, workspace ?? '', name) as Row[]).map(toVersion);
  }

  /** Save a version that takes effect at once; the version in force before it is kept as superseded. */
  save(i: ConfigInput): ConfigVersion {
    return this.tx(() => {
      const ws = i.workspace ?? '';
      const v = this.nextVersion(i.kind, ws, i.name);
      const file = i.file ?? this.current(i.kind, ws, i.name)?.file ?? null;
      this.db.prepare("UPDATE versions SET status = 'superseded' WHERE kind = ? AND workspace = ? AND name = ? AND status = 'running'").run(i.kind, ws, i.name);
      const r = this.db.prepare("INSERT INTO versions (kind, workspace, name, version, doc, hash, by_whom, at, why, status, file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?) RETURNING *")
        .get(i.kind, ws, i.name, v, JSON.stringify(i.doc), sha256(canonicalJson(i.doc)), i.by, this.now(), i.why, file) as Row;
      return toVersion(r);
    });
  }

  /** Store a W1 version as proposed: it counts only when a second person approves it. */
  propose(i: ConfigInput): ConfigVersion {
    return this.tx(() => {
      const ws = i.workspace ?? '';
      const open = this.db.prepare("SELECT id FROM versions WHERE kind = ? AND workspace = ? AND name = ? AND status = 'proposed'").get(i.kind, ws, i.name) as Row | undefined;
      if (open) throw new StateError(`${i.kind} ${i.name} already has a proposal waiting (#${open.id})`, 'conflict', { pending: Number(open.id) });
      const base = this.current(i.kind, ws, i.name)?.version ?? 0;
      const v = this.nextVersion(i.kind, ws, i.name);
      const file = i.file ?? this.current(i.kind, ws, i.name)?.file ?? null;
      const r = this.db.prepare("INSERT INTO versions (kind, workspace, name, version, doc, hash, by_whom, at, why, status, base, file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?) RETURNING *")
        .get(i.kind, ws, i.name, v, JSON.stringify(i.doc), sha256(canonicalJson(i.doc)), i.by, this.now(), i.why, base, file) as Row;
      return toVersion(r);
    });
  }

  /**
   * Decide a proposal. Approving makes it the version in force, but only if nothing changed since it was proposed
   * ("version changed, reload"); the author never approves their own proposal, except with `self` (solo owner mode,
   * checked by the caller: the profile has one person and they confirmed it). Such a version is marked solo.
   */
  decide(id: number, by: string, decision: 'approved' | 'rejected', comment?: string, opts: { self?: boolean } = {}): ConfigVersion {
    return this.tx(() => {
      const p = this.get(id);
      if (!p || p.status !== 'proposed') throw new StateError(`no proposal #${id} waits`, 'not-found');
      if (decision === 'approved') {
        if (p.by === by && !opts.self) throw new StateError(`${by} proposed #${id}: a second person approves it`, 'forbidden');
        if (opts.self && p.by !== by) throw new StateError(`#${id} was proposed by ${p.by}, not ${by}: approve it the usual way`, 'invalid');
        const cur = this.current(p.kind, p.workspace, p.name)?.version ?? 0;
        if (cur !== p.base) throw new StateError(`${p.kind} ${p.name} changed since #${id} was proposed (v${p.base} → v${cur}): propose again`, 'conflict');
        this.db.prepare("UPDATE versions SET status = 'superseded' WHERE kind = ? AND workspace = ? AND name = ? AND status = 'running'").run(p.kind, p.workspace, p.name);
      }
      this.db.prepare('UPDATE versions SET status = ?, decided_by = ?, decided_at = ?, comment = ?, solo = ? WHERE id = ?')
        .run(decision === 'approved' ? 'running' : 'rejected', by, this.now(), comment ?? null, decision === 'approved' && opts.self ? 1 : null, id);
      return this.get(id)!;
    });
  }
}

export function openConfigStore(dataDir: string, workspace: string, opts?: { now?: () => number }): ConfigStore {
  if (!/^[a-z0-9-]+$/.test(workspace)) throw new StateError(`bad workspace name "${workspace}"`, 'invalid');
  return new ConfigStore(`${dataDir}/${workspace}/config.db`, opts);
}
