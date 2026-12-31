/**
 * Loads a resource folder (SPEC §5.10.3): every *.yaml / *.yml file, multi-document, except files under `prompts/`.
 * Each document is validated against its kind's schema; references between resources are checked afterwards (refs.ts).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import { parseAllDocuments } from 'yaml';
import { API_VERSION, KINDS, LEGACY_API_VERSIONS, SCHEMAS, type Intake, type Kind, type Resource } from './kinds.js';
import { canonicalJson, sha256 } from './hash.js';
import { checkReferences } from './refs.js';
import { expandIntake } from './repos.js';
import { applyDefaults, type DefaultsContext, type Filled } from './defaults.js';
import { builtinPlaybook } from './builtin.js';
import { mergeGiteaPairs, type GiteaMergeReport } from './merge-gitea.js';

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
  /** An agent's instructions: the text of its spec.instructions file, read with the resource. */
  instructions?: string;
  /** Set when the file is invalid and the last good version is served instead (hot reload). */
  stale?: boolean;
  /** Set when the version comes from the store rather than the folder, e.g. "store (v3)". */
  source?: string;
  /** Fields the person left out that were filled in by default (defaults.ts); the resource holds the filled values. */
  defaults?: Filled[];
  /** A run-time intake of one repository, expanded from the gitea Intake of this name that lists them (SPEC §5.20). */
  via?: string;
  /** Its index in that Intake's `repositories`. */
  viaIndex?: number;
  /** A gitea Intake that lists repositories: the names of the intakes it is read as. */
  expanded?: string[];
  /** A built-in fallback playbook (builtin.ts): shipped with dop, found by name, never listed or exported. */
  builtin?: boolean;
}

const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true, verbose: true });

/** Plain words for a field that is missing, so the message says what to do rather than which property. */
const HINTS: Record<string, string> = {
  tier: 'say how much the tool may do: R reads, W0 makes small changes, W1 needs a second person (there is no default: guessing could let a tool write)',
  type: 'say which type it is',
  instructions: 'the file with the agent\'s instructions, relative to the resource folder, e.g. prompts/task.md, or the instructions themselves in several lines',
  name: 'give it a name: lower case letters, digits and dashes',
  do: 'say what the step does, in words',
  id: 'give the step a short id, e.g. look',
  steps: 'add at least one step',
  repository: 'owner/name of the repository',
  tools: 'list the tools of the server, each with a name and a tier',
  model: 'name a ModelConfig; by default the workspace\'s model is used, and this workspace names none (Workspace spec.model)',
};
const validators = new Map<string, ValidateFunction>(KINDS.map((k) => [k, ajv.compile(SCHEMAS[k])]));

export function formatAjvError(e: ErrorObject): string {
  const at = e.instancePath || '/';
  if (e.keyword === 'required') {
    const f = (e.params as { missingProperty: string }).missingProperty;
    const path = `${e.instancePath}/${f}`.replace(/^\//, '').replace(/\/(\d+)/g, '[$1]').replace(/\//g, '.');
    return `${path}: required${HINTS[f] ? `: ${HINTS[f]}` : ''}`;
  }
  if (e.keyword === 'pattern') {
    const d = (e.parentSchema as { description?: string } | undefined)?.description;
    return `${at}: does not look right (${d ?? `it must match ${(e.params as { pattern: string }).pattern}`})`;
  }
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

/** Parse and schema-check one YAML text. `file` is used for messages only; `ctx` lets defaults use other resources. */
export function parseResources(text: string, file: string, ctx: DefaultsContext = {}): Entry[] {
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
    // the old apiVersion is read as the current one, so it hashes, compares and exports the same (docs/cli.md)
    if (typeof obj.apiVersion === 'string' && LEGACY_API_VERSIONS.includes(obj.apiVersion)) obj.apiVersion = API_VERSION;
    const meta = (obj.metadata ?? {}) as { name?: unknown; workspace?: unknown };
    const kind = typeof obj.kind === 'string' ? obj.kind : '?';
    const name = typeof meta.name === 'string' ? meta.name : '?';
    const workspace = typeof meta.workspace === 'string' ? meta.workspace : undefined;
    const e: Entry = { ...base, kind, name, workspace, status: 'Invalid', errors: [] };
    const filled = applyDefaults(obj, ctx);
    if (filled.length) e.defaults = filled;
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

/** A version from the config store that replaces the folder's document of the same kind, workspace and name. */
export interface Override {
  kind: string;
  workspace?: string;
  name: string;
  doc: Record<string, unknown>;
  /** Shown as the entry's source, e.g. "store (v3)". */
  label: string;
  /** The folder file it came from, the base for relative paths when the folder's own document is not loaded. */
  file?: string;
}

/** A stored version that deletes the resource: `{ kind, metadata, deleted: true }`. */
export function isTombstone(doc: Record<string, unknown>): boolean {
  return doc.deleted === true;
}

export interface LoadOptions {
  /** Read a file relative to the resource folder (instructions). Defaults to the file system. */
  readText?: (path: string) => string | undefined;
  /** Versions from the store (SPEC §5.10.6) laid over the folder. */
  overrides?: Override[];
  /**
   * false: the folder's YAML is not read, only the overrides (the store is the source of truth once the folder was
   * imported). The folder still holds the files resources point at, such as agent instructions.
   */
  folder?: boolean;
}

export class Catalogue {
  /** The run-time intakes of gitea Intakes that list repositories (SPEC §5.20), by the Intake's entry. */
  readonly derived: Entry[];
  /** What the load migrated in memory (merge-gitea.ts): the documents as written are unchanged. */
  migrations: GiteaMergeReport = { merged: [], skipped: [] };
  constructor(
    readonly root: string,
    /** The documents people wrote: what is edited, saved, exported and copied. */
    readonly entries: Entry[],
  ) {
    this.derived = [];
    for (const e of entries) {
      const kids = expandIntake(e);
      if (e.kind !== 'Intake' || (!kids.length && !(e.resource as Intake | undefined)?.spec?.repositories)) continue;
      e.expanded = kids.map((k) => k.name);
      this.derived.push(...kids);
    }
  }

  /** What runs: the documents, with each gitea Intake that lists repositories replaced by its one-repository intakes. */
  get running(): Entry[] {
    // an Intake that lists repositories none of which is read for tickets (knowledge bases only) runs as nothing
    if (!this.derived.length && !this.entries.some((e) => e.expanded)) return this.entries;
    return this.entries.flatMap((e) => (e.expanded ? this.derived.filter((d) => d.via === e.name && d.workspace === e.workspace) : [e]));
  }

  get ok(): boolean {
    return this.entries.every((e) => e.status !== 'Invalid');
  }

  get invalid(): Entry[] {
    return this.entries.filter((e) => e.status === 'Invalid');
  }

  /** The entries of a kind as they run: an Intake that lists repositories is its one-repository intakes. */
  ofKind<K extends Kind>(kind: K): Entry[] {
    return (kind === 'Intake' ? this.running : this.entries).filter((e) => e.kind === kind);
  }

  /** Off in Settings → Operators: a Source or Intake with enabled: false. */
  isOff(e: Entry): boolean {
    return (e.kind === 'Source' || e.kind === 'Intake') && (e.resource?.spec as { enabled?: boolean } | undefined)?.enabled === false;
  }

  /** The Sources and Intakes one workspace sees (its own, then shared ones not shadowed by its own). */
  operatorsOf(workspace: string): Entry[] {
    const all = this.running;
    const own = all.filter((e) => (e.kind === 'Source' || e.kind === 'Intake') && e.resource && e.workspace === workspace);
    const shared = all.filter((e) => (e.kind === 'Source' || e.kind === 'Intake') && e.resource && !e.workspace && !own.some((o) => o.kind === e.kind && o.name === e.name));
    return [...own, ...shared];
  }

  /** Tool servers that come with a Source that is off in this workspace: agents do not get them. */
  toolServersOff(workspace: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const e of this.operatorsOf(workspace)) {
      if (e.kind !== 'Source' || !this.isOff(e)) continue;
      for (const t of (e.resource!.spec as { toolServers?: string[] }).toolServers ?? []) out.set(t, e.name);
    }
    return out;
  }

  /** Resolve a name the way a resource in `workspace` sees it: its own workspace first, then the shared resources. */
  /** Also finds a one-repository intake of an Intake that lists repositories, by its name. */
  find(kind: Kind, name: string, workspace?: string): Entry | undefined {
    const usable = (e: Entry) => e.kind === kind && e.name === name && e.resource;
    const all = kind === 'Intake' && this.derived.length ? [...this.entries, ...this.derived] : this.entries;
    const hit = workspace ? all.find((e) => usable(e) && e.workspace === workspace) ?? all.find((e) => usable(e) && !e.workspace)
      : all.find((e) => usable(e) && !e.workspace) ?? all.find((e) => usable(e));
    // a built-in fallback playbook (SPEC §7.3) when the profile has none of that name
    return hit ?? (kind === 'Playbook' ? builtinPlaybook(this, name, workspace) : undefined);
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
  const files = opts.folder !== false ? listYaml(root).map((f) => ({ rel: relative(root, f).split(sep).join('/'), text: readText(f) ?? '' })) : [];
  const ctx = defaultsContext(files.map((f) => f.text), opts.overrides ?? []);
  for (const f of files) entries.push(...parseResources(f.text, f.rel, ctx));
  for (const o of opts.overrides ?? []) {
    const key = entryKey(o.kind, o.name, o.workspace || undefined);
    const at = entries.findIndex((e) => entryKey(e.kind, e.name, e.workspace) === key);
    if (isTombstone(o.doc)) {
      if (at >= 0) entries.splice(at, 1);
      continue;
    }
    // the folder's file stays the base for relative paths (an agent's instructions)
    const file = at >= 0 ? entries[at]!.file : o.file ?? o.label;
    const parsed = parseResources(JSON.stringify(o.doc), file, ctx).map((e) => ({ ...e, source: o.label }));
    if (at >= 0) entries.splice(at, 1, ...parsed);
    else entries.push(...parsed);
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
  // one Gitea connection per profile: a read-only gitea server is read as part of the one with write tools (merge-gitea.ts)
  const migrations = mergeGiteaPairs(entries);
  const cat = new Catalogue(root, entries);
  cat.migrations = migrations;
  checkReferences(cat, (rel) => readText(join(root, rel)), opts.folder === false);
  return cat;
}

/** What defaults need from the other resources: the default model of each workspace (overrides win over the folder). */
function defaultsContext(texts: string[], overrides: Override[]): DefaultsContext {
  const models = new Map<string, string | undefined>();
  const take = (d: unknown) => {
    const o = d as { kind?: unknown; metadata?: { name?: unknown }; spec?: { model?: unknown }; deleted?: unknown } | null;
    if (!o || o.kind !== 'Workspace' || typeof o.metadata?.name !== 'string') return;
    if (o.deleted === true) { models.delete(o.metadata.name); return; }
    models.set(o.metadata.name, typeof o.spec?.model === 'string' ? o.spec.model : undefined);
  };
  for (const t of texts) {
    if (!t.includes('Workspace')) continue;
    for (const d of parseAllDocuments(t)) if (!d.errors.length) { try { take(d.toJS()); } catch { /* reported by the real parse */ } }
  }
  for (const o of overrides) if (o.kind === 'Workspace') take(o.doc);
  return {
    workspaceModel: (ws) => {
      if (ws) return models.get(ws);
      // a shared resource: only when every workspace has the same default model
      const all = new Set(models.values());
      return all.size === 1 ? [...all][0] : undefined;
    },
  };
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
  const cat = new Catalogue(next.root, entries);
  cat.migrations = next.migrations;
  return cat;
}
