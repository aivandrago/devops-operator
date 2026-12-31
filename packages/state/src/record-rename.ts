/**
 * Renaming a work profile whose record is the store (SPEC §9.1.7): in the state and the config, on the
 * records. It works on a copy of the store that nobody else has open (core's profile-rename.ts makes it and puts it in
 * place): a rename that stops half way leaves the profile as it was.
 *
 * - Moved: every `workspace` column of every table (also of tables added later) and the keys that hold it, the links of
 *   knowledge-base files, the `once` keys that start with the name, the kill switch, a task's pins, the versions of the
 *   resources with their metadata, and the Workspace itself.
 * - Encrypted again under the new name: the stored connections and the seeds of the people who sign in with a code.
 * - Not touched: the audit (a hash chain; its readers accept a profile's former names) and the profile's files (tokens…).
 * - The indexes and the text index are made again at the next open: their marks are dropped.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { canonicalJson, sha256 } from './hash.js';
import type { KurwaTxnOp } from './kurwa.js';
import type { RecordDb, RecTable, Row } from './record-db.js';
import { RecordKnowledgeStore } from './record-knowledge.js';
import { RecordProfile } from './record-profile.js';
import { RecordStateStore } from './record-state.js';
import { hashId } from './store-rows.js';
import { profileMaster } from './profile-key.js';

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const LINKS = 'row.x.knowledge_kb_links';
export interface RenameCounts { [what: string]: number }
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

/** Records 3 and 4 of the meta collection: the ordered indexes, the text index (record-db.ts, record-knowledge.ts). */
const MARKS = [3, 4];

/** A key of the profile for its connections or its people, as connections.ts and people.ts derive it. */
function keyOf(master: Buffer, what: 'connections' | 'people', workspace: string): { key: Buffer; id: string } {
  const derive = (info: string, n: number) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `devops-operator/${what}/v1/${info}/${workspace}`, n));
  return { key: derive('key', 32), id: derive('id', 8).toString('hex') };
}
const aadOf = (what: 'connections' | 'people', workspace: string, r: Row): Buffer => Buffer.from(what === 'people'
  ? JSON.stringify({ workspace, name: String(r.name) })
  : canonicalJson({ workspace, name: String(r.name), provider: String(r.provider), version: Number(r.version), public: JSON.parse(String(r.public)) as Record<string, string> }));

/** Move the record in `dir` (`<dir>/kurwa`, a copy) from profile `from` to `to`. Safe to run again. */
export function renameInRecord(dir: string, from: string, to: string, o: ConfigRenameOptions & { env?: NodeJS.ProcessEnv; log?: (s: string) => void } = {}): { state: RenameCounts; config: RenameCounts } {
  if (!NAME.test(from) || !NAME.test(to)) throw new Error(`a profile name is lower case letters, digits and dashes: "${from}" → "${to}"`);
  if (from === to) throw new Error(`"${from}" is already the name`);
  // a copy needs no backups of its own
  const env = { ...(o.env ?? process.env), DOP_STORE: 'kurwa-embedded', DOP_BACKUP_DIR: '', DOP_STORE_RECORD_NO_BACKUP: 'accept' };
  const open = () => RecordProfile.open(dir, env, { log: o.log ?? (() => {}) });
  const state: RenameCounts = {}, config: RenameCounts = {};
  const p = open();
  let rowsBefore: number;
  try {
    if (p.readOnly) throw new Error(`the copy of the store is in use: ${p.readOnly}`);
    rowsBefore = records(p);
    moveTables(p.rows, state, (t, r) => stateRow(t.name, r, from, to), from, to);
    moveLinks(p, state, from, to);
    const master = lazy(() => {
      const m = o.masterKey?.();
      if (!m || m.length !== 32) throw new Error('the profile has stored connections or people who sign in with a code: the key of the credential store is needed to rename it');
      // a profile with a key of its own (profile-key.ts): its secrets derive from that key, which a rename keeps
      const meta = p.config.t('meta');
      return profileMaster({ meta: (k) => { const r = meta.get(k); return r ? String(r.value) : undefined; } }, () => m)(false)!;
    });
    moveTables(p.config, config, (t, r) => configRow(t.name, r, from, to, master), from, to);
    if (o.workspaceDoc) layWorkspace(p.config, config, from, to, o);
    for (const db of [p.rows, p.config]) for (const id of MARKS) if (p.kv.get(db.meta, id)) p.kv.delete(db.meta, id);
  } finally { p.release(); }
  // opened as core will open it: the indexes and the text index are made, the audit chain is checked
  const q = open();
  try {
    new RecordKnowledgeStore(q, to);
    const chain = new RecordStateStore(q).verifyAudit();
    if (!chain.ok) throw new Error(`the audit chain does not verify (row ${chain.brokenAt}: ${chain.reason}): see dop admin audit verify`);
    const after = records(q) - (config['versions.added'] ?? 0);
    if (after !== rowsBefore) throw new Error(`the copy holds ${after} rows, the profile ${rowsBefore}`);
  } finally { q.release(); }
  delete config['versions.added'];
  return { state, config };
}

const records = (p: RecordProfile): number => [p.rows, p.config].reduce((n, db) => n + [...db.tables.values()].reduce((m, t) => m + p.kv.count(t.coll), 0), 0);
function lazy<T>(f: () => T): () => T { let v: T | undefined; return () => (v ??= f()); }

/** Every table but the audit: the rows `change` changes are put again, under their new id when the key holds the name. */
function moveTables(db: RecordDb, n: RenameCounts, change: (t: RecTable, r: Row) => Record<string, unknown> | undefined, from: string, to: string): void {
  for (const t of db.tables.values()) {
    if (t.name === 'audit') continue;
    const ws = t.colDefs.has('workspace');
    const ids = db.kv.ids(t.coll);
    const have = new Set(ids);
    for (let i = 0; i < ids.length; i += 250) {
      const part = ids.slice(i, i + 250);
      const ops: KurwaTxnOp[] = [];
      db.kv.getBodies(t.coll, part).forEach((b, j) => {
        const row = t.decode(b);
        const set = { ...(ws && row.workspace === from ? { workspace: to } : {}), ...(change(t, row) ?? {}) };
        if (!Object.keys(set).length) return;
        const next = t.normalize({ ...row, ...set }, { fill: false });
        const id = t.idOf(next.row);
        if (id !== part[j]) {
          if (have.has(id)) throw new Error(`table ${t.name} already holds a row of ${to} with the same key`);
          ops.push({ delete: t.coll, id: part[j]! });
        }
        ops.push({ put: t.coll, record: { id, body: next.body, ...(Object.keys(next.fields).length ? { fields: next.fields } : {}) } });
        n[t.name] = (n[t.name] ?? 0) + 1;
      });
      if (ops.length && !db.kv.txn!(ops, []).ok) throw new Error(`table ${t.name}: the rows were not written`);
    }
  }
}

/** What else names the profile in a row of the state. */
function stateRow(table: string, r: Row, from: string, to: string): Record<string, unknown> | undefined {
  const swap = (v: unknown, a: string, b: string) => (typeof v === 'string' && v.startsWith(a) ? b + v.slice(a.length) : undefined);
  if (table === 'decisions' || table === 'work_items') { const once = swap(r.once, `${from}\0`, `${to}\0`); return once === undefined ? undefined : { once }; }
  if (table === 'outbox') { const once = swap(r.once, `chat-issue:${from}:`, `chat-issue:${to}:`); return once === undefined ? undefined : { once }; }
  if (table === 'deny') return r.key === `workspace:${from}` ? { key: `workspace:${to}` } : undefined;
  if (table === 'tasks' && typeof r.pins === 'string' && r.pins.includes(`/${from}/`)) {
    let pins: unknown;
    try { pins = JSON.parse(r.pins); } catch { return undefined; }
    if (!pins || typeof pins !== 'object' || Array.isArray(pins)) return undefined;
    // the resources a task pinned: "Kind/<workspace>/name" → hash
    return { pins: JSON.stringify(Object.fromEntries(Object.entries(pins).map(([k, v]) => { const x = k.split('/'); return [x.length === 3 && x[1] === from ? `${x[0]}/${to}/${x[2]}` : k, v]; }))) };
  }
  return undefined;
}

function configRow(table: string, r: Row, from: string, to: string, master: () => Buffer): Record<string, unknown> | undefined {
  if (table === 'versions') {
    const isWs = r.kind === 'Workspace' && r.name === from;
    if (r.workspace !== from && !isWs) return undefined;
    const doc = JSON.parse(String(r.doc)) as { metadata?: Record<string, unknown> } & Record<string, unknown>;
    if (doc.metadata?.workspace === from) doc.metadata.workspace = to;
    if (isWs && doc.metadata?.name === from) doc.metadata.name = to;
    return { ...(isWs ? { name: to } : {}), doc: JSON.stringify(doc), hash: sha256(canonicalJson(doc)) };
  }
  if (table !== 'connections' && table !== 'people') return undefined;
  const what = table;
  const old = keyOf(master(), what, from), neu = keyOf(master(), what, to);
  if (r.key_id === neu.id) return undefined;   // moved already
  const which = `${what === 'people' ? 'the seed of' : 'connection'} ${String(r.name)}`;
  if (r.key_id !== old.id) throw new Error(`${which} was not encrypted for profile ${from}`);
  const data = Buffer.from(r.data as Uint8Array);
  let text: Buffer;
  try {
    const d = createDecipheriv('aes-256-gcm', old.key, Buffer.from(r.nonce as Uint8Array));
    d.setAAD(aadOf(what, from, r));
    d.setAuthTag(data.subarray(-16));
    text = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  } catch { throw new Error(`${which} does not decrypt`); }
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', neu.key, nonce);
  c.setAAD(aadOf(what, to, r));
  const sealed = Buffer.concat([c.update(text), c.final(), c.getAuthTag()]);
  text.fill(0);
  return { key_id: neu.id, nonce, data: sealed };
}

/** The links of knowledge-base files: their own collection, the name in the key and in the fields. */
function moveLinks(p: RecordProfile, n: RenameCounts, from: string, to: string): void {
  const ids = p.kv.ids(LINKS);
  for (let i = 0; i < ids.length; i += 250) {
    const part = ids.slice(i, i + 250);
    const ops: KurwaTxnOp[] = [];
    p.kv.getBodies(LINKS, part).forEach((b, j) => {
      const l = JSON.parse(b) as Record<string, string | number>;
      if (l.workspace !== from) return;
      const next = { ...l, workspace: to };
      const fields = { workspace: to, service: l.service!, repo: l.repo!, from_path: l.from_path!, ord: l.ord!, to_path: l.to_path! };
      ops.push({ delete: LINKS, id: part[j]! }, { put: LINKS, record: { id: hashId([to, l.service, l.repo, l.from_path, l.ord]), body: JSON.stringify(next), fields } });
      n.knowledge_kb_links = (n.knowledge_kb_links ?? 0) + 1;
    });
    if (ops.length && !p.kv.txn!(ops, []).ok) throw new Error('the links of the knowledge base were not written');
  }
}

/** The folder's Workspace (name `to`) over the one in force, as a new version: its title and aliases count now. */
function layWorkspace(db: RecordDb, n: RenameCounts, from: string, to: string, o: ConfigRenameOptions): void {
  const wd = o.workspaceDoc as { metadata?: { name?: unknown }; spec?: Record<string, unknown> };
  if (!wd.spec || wd.metadata?.name !== to) return;
  const t = db.t('versions');
  const ids = db.kv.ids(t.coll);
  const all: Row[] = [];
  for (let i = 0; i < ids.length; i += 1000) for (const b of db.kv.getBodies(t.coll, ids.slice(i, i + 1000))) { const r = t.decode(b); if (r.kind === 'Workspace' && r.workspace === '' && r.name === to) all.push(r); }
  const cur = all.find((r) => r.status === 'running');
  if (!cur) return;
  const doc = JSON.parse(String(cur.doc)) as { spec?: Record<string, unknown> } & Record<string, unknown>;
  const next = { ...doc, spec: { ...(doc.spec ?? {}), ...wd.spec } };
  if (canonicalJson(next) === canonicalJson(doc)) return;
  const id = Math.max(...ids) + 1;
  const put = (row: Record<string, unknown>, fill: boolean): KurwaTxnOp => { const x = t.normalize(row, { fill }); return { put: t.coll, record: { id: Number(row.id), body: x.body, ...(Object.keys(x.fields).length ? { fields: x.fields } : {}) } }; };
  const r = db.kv.txn!([
    put({ ...cur, status: 'superseded' }, false),
    put({ id, kind: 'Workspace', workspace: '', name: to, version: Math.max(...all.map((x) => Number(x.version))) + 1, doc: JSON.stringify(next), hash: sha256(canonicalJson(next)), by_whom: o.by ?? 'core', at: (o.now ?? Date.now)(), why: `profile renamed from ${from} to ${to}: title and aliases from the resource folder`, status: 'running', file: cur.file ?? null }, true),
  ], []);
  if (!r.ok) throw new Error('the new version of the Workspace was not written');
  n.versions = (n.versions ?? 0) + 1;
  n['versions.added'] = 1;
}
