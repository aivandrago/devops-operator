/**
 * Loads a resource folder (SPEC §5.10.3): every *.yaml / *.yml file, multi-document, except files under `prompts/`.
 * Each document is validated against its kind's schema; references between resources are checked afterwards (refs.ts).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import { parseAllDocuments } from 'yaml';
import { API_VERSION, KINDS, SCHEMAS, type Kind, type Resource } from './kinds.js';
import { canonicalJson, sha256 } from './hash.js';
import { checkReferences } from './refs.js';

export type Status = 'Ready' | 'Invalid' | 'Degraded';

export interface Entry {
  kind: Kind | string;
  name: string;
  /** Workspace the resource belongs to; undefined = shared by every workspace. */
  workspace?: string;
  file: string;
  /** Index of the YAML document inside the file (0-based). */
  doc: number;
  resource?: Resource;
  status: Status;
  errors: string[];
  warnings: string[];
  /** sha256 of the canonical resource (+ instruction file for agents); pinned by tasks. */
  hash?: string;
  /** Set when the file is invalid and the last good version is served instead (hot reload). */
  stale?: boolean;
}

const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
const validators = new Map<string, ValidateFunction>(KINDS.map((k) => [k, ajv.compile(SCHEMAS[k])]));

export function formatAjvError(e: ErrorObject): string {
  const at = e.instancePath || '/';
  if (e.keyword === 'additionalProperties') return `${at}: unknown field "${(e.params as { additionalProperty: string }).additionalProperty}"`;
  if (e.keyword === 'enum' || e.keyword === 'const') return `${at}: ${e.message} (${JSON.stringify((e.params as { allowedValues?: unknown; allowedValue?: unknown }).allowedValues ?? (e.params as { allowedValue?: unknown }).allowedValue)})`;
  return `${at}: ${e.message}`;
}

/** Collapse the noisy anyOf/const errors of a union into one message per path. */
function summarise(errors: ErrorObject[]): string[] {
  const unionPaths = new Set(errors.filter((e) => e.keyword === 'anyOf').map((e) => e.instancePath));
  const out: string[] = [];
  for (const e of errors) {
    if (unionPaths.has(e.instancePath) && e.keyword === 'const') continue;
    if (e.keyword === 'anyOf') {
      const allowed = errors.filter((x) => x.instancePath === e.instancePath && x.keyword === 'const').map((x) => (x.params as { allowedValue: unknown }).allowedValue);
      out.push(`${e.instancePath || '/'}: must be one of ${allowed.map((a) => JSON.stringify(a)).join(', ')}`);
      continue;
    }
    out.push(formatAjvError(e));
  }
  return [...new Set(out)];
}

function listYaml(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === 'prompts' || name.startsWith('.') || name === 'node_modules') continue;
      out.push(...listYaml(p));
    } else if (/\.ya?ml$/.test(name)) out.push(p);
  }
  return out;
}

export function entryKey(kind: string, name: string, workspace?: string): string {
  return `${kind}/${workspace ?? '_shared'}/${name}`;
}

/** Parse and schema-check one YAML text. `file` is used for messages only. */
export function parseResources(text: string, file: string): Entry[] {
  const entries: Entry[] = [];
  const docs = parseAllDocuments(text);
  docs.forEach((d, i) => {
    const base = { file, doc: i, warnings: [] as string[] };
    if (d.errors.length) {
      entries.push({ ...base, kind: '?', name: '?', status: 'Invalid', errors: d.errors.map((e) => `YAML: ${e.message.split('\n')[0]}`) });
      return;
    }
    const obj = d.toJS() as Record<string, unknown> | null;
    if (obj === null || obj === undefined) return; // empty document (e.g. a trailing ---)
    const meta = (obj.metadata ?? {}) as { name?: unknown; workspace?: unknown };
    const kind = typeof obj.kind === 'string' ? obj.kind : '?';
    const name = typeof meta.name === 'string' ? meta.name : '?';
    const workspace = typeof meta.workspace === 'string' ? meta.workspace : undefined;
    const e: Entry = { ...base, kind, name, workspace, status: 'Invalid', errors: [] };
    if (obj.apiVersion !== API_VERSION) e.errors.push(`/apiVersion: must be "${API_VERSION}"`);
    const v = validators.get(kind);
    if (!v) e.errors.push(`/kind: unknown kind "${kind}" (one of ${KINDS.join(', ')})`);
    else if (!v(obj)) e.errors.push(...summarise(v.errors ?? []));
    if (!e.errors.length) {
      e.resource = obj as unknown as Resource;
      e.status = 'Ready';
      e.hash = sha256(canonicalJson(obj));
    }
    entries.push(e);
  });
  return entries;
}

export interface LoadOptions {
  /** Read a file relative to the resource folder (instructions). Defaults to the file system. */
  readText?: (path: string) => string | undefined;
}

export class Catalogue {
  constructor(
    readonly root: string,
    readonly entries: Entry[],
  ) {}

  get ok(): boolean {
    return this.entries.every((e) => e.status !== 'Invalid');
  }

  get invalid(): Entry[] {
    return this.entries.filter((e) => e.status === 'Invalid');
  }

  ofKind<K extends Kind>(kind: K): Entry[] {
    return this.entries.filter((e) => e.kind === kind);
  }

  /** Resolve a name the way a resource in `workspace` sees it: its own workspace first, then the shared resources. */
  find(kind: Kind, name: string, workspace?: string): Entry | undefined {
    const usable = (e: Entry) => e.kind === kind && e.name === name && e.resource;
    if (workspace) {
      return this.entries.find((e) => usable(e) && e.workspace === workspace) ?? this.entries.find((e) => usable(e) && !e.workspace);
    }
    return this.entries.find((e) => usable(e) && !e.workspace) ?? this.entries.find((e) => usable(e));
  }

  /** The hashes a task pins when it starts (SPEC §5.10.2). */
  pins(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of this.entries) if (e.hash) out[entryKey(e.kind, e.name, e.workspace)] = e.hash;
    return out;
  }
}

/** Load and fully check a resource folder. */
export function loadCatalogue(root: string, opts: LoadOptions = {}): Catalogue {
  const readText = opts.readText ?? ((p: string) => {
    try { return readFileSync(p, 'utf8'); } catch { return undefined; }
  });
  const entries: Entry[] = [];
  for (const f of listYaml(root)) {
    const rel = relative(root, f).split(sep).join('/');
    entries.push(...parseResources(readText(f) ?? '', rel));
  }
  // duplicates: the same kind/workspace/name twice is ambiguous, so both are invalid
  const seen = new Map<string, Entry>();
  for (const e of entries) {
    if (e.status !== 'Ready') continue;
    const k = entryKey(e.kind, e.name, e.workspace);
    const first = seen.get(k);
    if (first) {
      for (const x of [first, e]) {
        x.status = 'Invalid';
        x.errors.push(`duplicate ${e.kind} "${e.name}"${e.workspace ? ` in workspace ${e.workspace}` : ''} (${first.file}#${first.doc} and ${e.file}#${e.doc})`);
      }
    } else seen.set(k, e);
  }
  const cat = new Catalogue(root, entries);
  checkReferences(cat, (rel) => readText(join(root, rel)));
  return cat;
}

/**
 * Hot reload rule (SPEC §5.10.2): an invalid new version never replaces the last good version of the same resource.
 * Returns the catalogue to serve: the new one, with each invalid entry replaced by its previous good version (marked stale).
 */
export function keepLastGood(prev: Catalogue | undefined, next: Catalogue): Catalogue {
  if (!prev) return next;
  const good = new Map(prev.entries.filter((e) => e.status !== 'Invalid').map((e) => [entryKey(e.kind, e.name, e.workspace), e]));
  const entries = next.entries.map((e) => {
    if (e.status !== 'Invalid') return e;
    const old = good.get(entryKey(e.kind, e.name, e.workspace));
    return old ? { ...old, stale: true, errors: e.errors, warnings: [...old.warnings, 'serving the last good version: the file on disk is invalid'] } : e;
  });
  return new Catalogue(next.root, entries);
}
