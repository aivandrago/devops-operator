/**
 * Settings → Operators (SPEC §5.11.2): one switch per `Source` and per `Intake` of a workspace.
 *
 * - Every switch is a new version in config.db with who, when and why; the folder's YAML is never written.
 * - Off narrows access and needs nobody else. On is a normal save when this exact connection was on before;
 *   a connection that was never on is W1: it is proposed and counts when a second person approves it.
 * - The catalogue in force is rebuilt after every change, and tasks that waited for a source continue.
 */
import { decideTier } from '@devops-operator/policy';
import { entryKey, jsonSchemas, parseOne, toYaml, type Catalogue, type Entry, type Override, type Policy, type Workspace } from '@devops-operator/resources';
import { canonicalJson, type ConfigStore, type ConfigVersion, type StateStore } from '@devops-operator/state';
import { changesFor, configTier, lineDiff, type DiffLine } from './editor.js';

export interface SettingsOptions {
  config: ConfigStore;
  store: StateStore;
  workspace: string;
  /** The resource folder with these config.db versions laid over it. */
  load: (overrides: Override[], opts?: { folder?: boolean }) => Catalogue;
  /**
   * Import the folder into an empty config.db once (SPEC §5.10.6): from then on config.db is the source of truth and
   * the folder only holds the files resources point at. Without it the folder stays the base layer.
   */
  importFolder?: { from: string };
  /** Called with the catalogue in force after every change. */
  apply?: (catalogue: Catalogue) => void;
  operator?: { resumeSource(name: string, by: string): string[]; waitingOnSources(): Map<string, string[]> };
  /** Is this keychain item set (the bridge's allow list)? Names only, never values. */
  secrets?: (item: string) => boolean;
}

type Doc = Record<string, unknown>;

export interface SecretState { item: string; set: boolean | null; command: string }

export interface ResourceRow {
  kind: string;
  name: string;
  workspace: string | null;
  /** The folder file, or "config.db (vN)" when a saved version is in force. */
  origin: string;
  status: string;
  errors: string[];
  pending?: number;
  secret?: SecretState;
}

export interface CheckResult {
  ok: boolean;
  kind?: string;
  name?: string;
  workspace?: string | null;
  isNew: boolean;
  unchanged: boolean;
  doc?: Doc;
  yaml?: string;
  errors: string[];
  warnings: string[];
  /** Other resources this change would make invalid. */
  breaks: string[];
  tier: 'now' | 'W1';
  why: string[];
  changes: string[];
  diff: DiffLine[];
}

export type SaveResult =
  | { status: 'running'; version: number; resumed: string[] }
  | { status: 'proposed'; id: number; approvers: string[]; why: string[] };

export type OperatorKind = 'Source' | 'Intake';

export interface OperatorSwitch {
  kind: OperatorKind;
  name: string;
  type: string;
  shared: boolean;
  enabled: boolean;
  /** What turning it off (or on) changes, in one or two sentences. */
  impact: string;
  /** Tool servers that agents lose while it is off. */
  tools: string[];
  /** Tasks that wait for it to be on again. */
  waiting: string[];
  /** The config.db version in force, when it was switched here (absent: as in the folder). */
  changed?: { version: number; by: string; at: number; why: string };
  /** A W1 proposal to turn it on, waiting for a second person. */
  pending?: { id: number; by: string; at: number; why: string };
}

export type SwitchResult =
  | { status: 'running'; version: number; resumed: string[] }
  | { status: 'proposed'; id: number; approvers: string[] };

const WHAT: Record<string, string> = {
  skt: 'kernel findings and SKT approvals',
  subnet: 'network inventory findings',
  alert: 'alert rule findings',
  vpa: 'resource request recommendations',
  cost: 'cost findings',
};

function spec(e: Entry): Record<string, unknown> { return (e.resource?.spec ?? {}) as Record<string, unknown>; }
function on(doc: Record<string, unknown> | undefined): boolean { return (doc?.spec as { enabled?: boolean } | undefined)?.enabled !== false; }
/** What makes a connection: switching on the same one again is not a new grant. */
function connection(doc: Record<string, unknown> | undefined): string {
  const s = (doc?.spec ?? {}) as Record<string, unknown>;
  return canonicalJson({ type: s.type, clusters: s.clusters ?? [], endpoint: s.endpoint ?? null, credential: s.credential ?? null, toolServers: s.toolServers ?? [] });
}

export class Settings {
  private cat: Catalogue;

  constructor(private readonly o: SettingsOptions) {
    if (o.importFolder && o.config.isEmpty()) this.importFolder(o.importFolder.from);
    this.cat = this.load(this.overrides());
  }

  /** True once the folder was imported: config.db alone says what is in force. */
  get storeMode(): boolean { return this.o.config.meta('imported') !== undefined; }

  private load(overrides: Override[]): Catalogue {
    return this.o.load(overrides, { folder: !this.storeMode });
  }

  /**
   * Import the folder: every resource the store has no version of yet becomes v1, then config.db is the source of
   * truth. Also for a store that only had switches before (`config import`).
   */
  importFolder(from: string): number {
    if (this.storeMode) throw new Error('the folder was imported already; bring changes in with config apply -f');
    const folder = this.o.load([], { folder: true });
    if (!folder.ok) throw new Error(`the folder has errors; run devops-operator validate ${from}`);
    const rows = folder.entries.filter((e) => e.resource && !(e.kind === 'Workspace' && e.name !== this.o.workspace) && (!e.workspace || e.workspace === this.o.workspace) && !this.o.config.current(e.kind, e.workspace, e.name));
    this.o.config.batch(() => {
      for (const e of rows) {
        this.o.config.save({ kind: e.kind, workspace: e.workspace ?? '', name: e.name, doc: e.resource as unknown as Doc, by: 'import', why: `imported from ${from}/${e.file}`, file: e.file });
      }
      this.o.config.setMeta('imported', JSON.stringify({ at: Date.now(), from, count: rows.length }));
    });
    this.o.store.audit({ actor: 'core', kind: 'config.imported', data: { from, count: rows.length } });
    if (this.cat) this.put();
    return rows.length;
  }

  /** In store mode: folder documents that differ from the version in force, or that the store does not have. */
  drift(): { differs: string[]; newInFolder: string[] } {
    if (!this.storeMode) return { differs: [], newInFolder: [] };
    const out = { differs: [] as string[], newInFolder: [] as string[] };
    for (const e of this.o.load([], { folder: true }).entries) {
      if (!e.resource || (e.workspace && e.workspace !== this.o.workspace) || (e.kind === 'Workspace' && e.name !== this.o.workspace)) continue;
      const cur = this.o.config.current(e.kind, e.workspace, e.name);
      const id = `${e.kind}/${e.name}`;
      if (!cur) out.newInFolder.push(id);
      else if (cur.doc.deleted !== true && canonicalJson(cur.doc) !== canonicalJson(e.resource)) out.differs.push(id);
    }
    return out;
  }

  /** Resources deleted here (their last version is a tombstone): restore by reverting to the version before. */
  deleted() {
    return this.o.config.running().filter((r) => r.doc.deleted === true)
      .map((r) => ({ kind: r.kind, name: r.name, workspace: r.workspace || null, version: r.version, by: r.by, at: r.at, why: r.why }));
  }

  /** Every version of one resource, also of a deleted one. */
  history(kind: string, name: string, workspace?: string) {
    return this.o.config.history(kind, workspace, name).map((v) => ({ version: v.version, by: v.by, at: v.at, why: v.why, status: v.status, deleted: v.doc.deleted === true, ...(v.decidedBy ? { decidedBy: v.decidedBy } : {}) }));
  }

  /**
   * Delete a resource: a tombstone version, so history and restore keep working. Refused while other resources use
   * it (they would become invalid). Deleting narrows what agents can do, so it needs nobody else.
   */
  remove(kind: string, name: string, workspace: string | undefined, by: string, why?: string): { version: number } {
    const e = this.exact(this.cat, kind, name, workspace);
    if (!e) throw new Error(`no ${kind} "${name}"${workspace ? ` in workspace ${workspace}` : ' (shared)'}`);
    if (kind === 'Workspace') throw new Error('a Workspace is not deleted from its own dashboard');
    const doc = { apiVersion: (e.resource as unknown as Doc | undefined)?.apiVersion, kind, metadata: { name, ...(workspace ? { workspace } : {}) }, deleted: true };
    const trial = this.load(this.overrides({ kind, workspace: workspace ?? '', name, doc } as unknown as ConfigVersion));
    const was = new Set(this.cat.invalid.map((x) => entryKey(x.kind, x.name, x.workspace)));
    const breaks = trial.invalid.filter((x) => !was.has(entryKey(x.kind, x.name, x.workspace))).map((x) => `${x.kind}/${x.name}: ${x.errors[0] ?? 'invalid'}`);
    if (breaks.length) throw new Error(`${kind} ${name} is still used: ${breaks.join('; ')}`);
    const reason = why?.trim() || 'deleted in Settings';
    const v = this.o.config.save({ kind, workspace: workspace ?? '', name, doc, by, why: reason, ...(e.source ? {} : { file: e.file }) });
    this.o.store.audit({ actor: by, kind: 'config.deleted', data: { kind, name, version: v.version, why: reason } });
    this.put();
    return { version: v.version };
  }

  /** The catalogue in force: the folder with config.db's running versions over it. */
  get catalogue(): Catalogue { return this.cat; }

  private overrides(extra?: ConfigVersion): Override[] {
    const rows = this.o.config.running().filter((r) => !extra || !(r.kind === extra.kind && r.workspace === extra.workspace && r.name === extra.name));
    return [...rows, ...(extra ? [extra] : [])].map((r) => ({ kind: r.kind, workspace: r.workspace || undefined, name: r.name, doc: r.doc, label: `config.db (v${r.version})`, ...(r.file ? { file: r.file } : {}) }));
  }

  private entry(kind: OperatorKind, name: string): Entry {
    const e = this.cat.operatorsOf(this.o.workspace).find((x) => x.kind === kind && x.name === name);
    if (!e) throw new Error(`no ${kind} "${name}" in workspace ${this.o.workspace}`);
    return e;
  }

  private approversW1(): string[] {
    const ws = this.cat.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    const pol = this.cat.find('Policy', ws?.spec.policy ?? 'default', this.o.workspace)?.resource as Policy | undefined;
    return pol ? decideTier(pol.spec, 'W1').approvers ?? pol.spec.approvers?.W1 ?? [] : [];
  }

  private impact(e: Entry): string {
    const s = spec(e);
    if (e.kind === 'Intake') {
      return s.type === 'slack'
        ? 'Off: Slack asks are no longer read, drafted or answered, and open asks leave the inbox.'
        : 'Off: new tickets are no longer picked up; tasks already running go on.';
    }
    const tools = (s.toolServers as string[] | undefined) ?? [];
    return `Off: its ${WHAT[String(s.type)] ?? 'findings'} leave the inbox and Recurring work, and its watches pause.${tools.length ? ` Agents lose ${tools.join(', ')}; a step that needs them waits.` : ''} The operator itself keeps running and nothing is deleted.`;
  }

  list(): OperatorSwitch[] {
    const waiting = this.o.operator?.waitingOnSources() ?? new Map<string, string[]>();
    const pending = this.o.config.pending();
    return this.cat.operatorsOf(this.o.workspace).map((e) => {
      const cur = this.o.config.current(e.kind, e.workspace, e.name);
      const p = pending.find((x) => x.kind === e.kind && x.name === e.name && x.workspace === (e.workspace ?? ''));
      return {
        kind: e.kind as OperatorKind, name: e.name, type: String(spec(e).type), shared: !e.workspace, enabled: !this.cat.isOff(e),
        impact: this.impact(e), tools: (spec(e).toolServers as string[] | undefined) ?? [], waiting: waiting.get(e.name) ?? [],
        ...(cur ? { changed: { version: cur.version, by: cur.by, at: cur.at, why: cur.why } } : {}),
        ...(p ? { pending: { id: p.id, by: p.by, at: p.at, why: p.why } } : {}),
      };
    });
  }

  /** Was exactly this connection on before: in the folder's reviewed config, or in a version that was in force? */
  private wasOn(e: { kind: string; name: string; workspace?: string }, doc: Record<string, unknown>): boolean {
    const c = connection(doc);
    const folder = this.o.load([], { folder: true }).entries.find((x) => x.kind === e.kind && x.name === e.name && x.workspace === e.workspace);
    if (folder?.resource && on(folder.resource as unknown as Record<string, unknown>) && connection(folder.resource as unknown as Record<string, unknown>) === c) return true;
    return this.o.config.history(e.kind, e.workspace, e.name).some((v) => (v.status === 'running' || v.status === 'superseded') && on(v.doc) && connection(v.doc) === c);
  }

  private put(): void {
    this.cat = this.load(this.overrides());
    this.o.apply?.(this.cat);
  }

  /** Switch a Source or an Intake on or off. */
  set(kind: OperatorKind, name: string, enabled: boolean, by: string, why?: string): SwitchResult {
    const e = this.entry(kind, name);
    if (this.cat.isOff(e) === !enabled) throw new Error(`${kind} ${name} is already ${enabled ? 'on' : 'off'}`);
    const doc = structuredClone(e.resource) as unknown as Record<string, unknown>;
    (doc.spec as Record<string, unknown>).enabled = enabled;
    const reason = why?.trim() || `switched ${enabled ? 'on' : 'off'} in Settings`;
    // the new version must load cleanly before it can count
    const trial = this.load(this.overrides({ kind, workspace: e.workspace ?? '', name, doc, file: this.o.config.current(kind, e.workspace, name)?.file } as ConfigVersion))
      .operatorsOf(this.o.workspace).find((x) => x.kind === kind && x.name === name);
    if (!trial || trial.status === 'Invalid') throw new Error(`${kind} ${name}: ${trial?.errors.join('; ') ?? 'not loadable'}`);
    const input = { kind, workspace: e.workspace ?? '', name, doc, by, why: reason };
    if (enabled && kind === 'Source' && !this.wasOn(e, doc)) {
      const p = this.o.config.propose(input);
      this.o.store.audit({ actor: by, kind: 'config.proposed', data: { id: p.id, kind, name, version: p.version, enabled, why: reason, tier: 'W1' } });
      return { status: 'proposed', id: p.id, approvers: this.approversW1() };
    }
    const v = this.o.config.save(input);
    this.o.store.audit({ actor: by, kind: 'config.saved', data: { kind, name, version: v.version, enabled, why: reason } });
    this.put();
    const resumed = enabled && kind === 'Source' ? this.o.operator?.resumeSource(name, by) ?? [] : [];
    return { status: 'running', version: v.version, resumed };
  }

  /** A second person approves a W1 proposal; it counts at once. */
  approve(id: number, by: string, roles: string[] = [by], comment?: string): SwitchResult {
    const p = this.o.config.get(id);
    if (!p || p.status !== 'proposed') throw new Error(`no proposal #${id} waits`);
    const approvers = this.approversW1();
    if (approvers.length && !roles.some((r) => approvers.includes(r))) throw new Error(`${by} may not approve a W1 change (${approvers.join(', ')})`);
    const v = this.o.config.decide(id, by, 'approved', comment);
    this.o.store.audit({ actor: by, kind: 'config.approved', data: { id, kind: v.kind, name: v.name, version: v.version, proposedBy: v.by, ...(comment ? { comment } : {}) } });
    this.put();
    const resumed = v.kind === 'Source' && on(v.doc) ? this.o.operator?.resumeSource(v.name, by) ?? [] : [];
    return { status: 'running', version: v.version, resumed };
  }

  // ---------------------------------------------------------------- the resource editor (SPEC §5.10.6)
  private exact(cat: Catalogue, kind: string, name: string, workspace?: string): Entry | undefined {
    return cat.entries.find((e) => e.kind === kind && e.name === name && (e.workspace ?? '') === (workspace ?? ''));
  }

  private secretOf(e: Entry): SecretState | undefined {
    if (e.kind !== 'Credential') return undefined;
    const item = ((e.resource?.spec as { source?: { keychain?: string } } | undefined)?.source)?.keychain;
    if (!item) return undefined;
    return { item, set: this.o.secrets ? this.o.secrets(item) : null, command: `devops-operator secret set ${this.o.workspace} ${item}` };
  }

  /** Every resource this workspace sees: its own and the shared ones. */
  resources(): ResourceRow[] {
    const pending = this.o.config.pending();
    return this.cat.entries.filter((e) => (!e.workspace || e.workspace === this.o.workspace) && !(e.kind === 'Workspace' && e.name !== this.o.workspace)).map((e) => {
      const p = pending.find((x) => x.kind === e.kind && x.name === e.name && x.workspace === (e.workspace ?? ''));
      const secret = this.secretOf(e);
      return {
        kind: e.kind, name: e.name, workspace: e.workspace ?? null, origin: e.source ?? e.file, status: e.status, errors: e.errors,
        ...(p ? { pending: p.id } : {}), ...(secret ? { secret } : {}),
      };
    });
  }

  /** One resource with its YAML, schema, history and pending proposal. */
  resource(kind: string, name: string, workspace?: string) {
    const e = this.exact(this.cat, kind, name, workspace);
    if (!e) throw new Error(`no ${kind} "${name}"${workspace ? ` in workspace ${workspace}` : ' (shared)'}`);
    const doc = e.resource as unknown as Doc | undefined;
    const p = this.o.config.pending().find((x) => x.kind === kind && x.name === name && x.workspace === (workspace ?? ''));
    const secret = this.secretOf(e);
    return {
      kind, name, workspace: workspace ?? null, origin: e.source ?? e.file, status: e.status, errors: e.errors,
      doc: doc ?? null, yaml: doc ? toYaml(doc) : '', schema: jsonSchemas()[kind] ?? null,
      history: this.o.config.history(kind, workspace, name).map((v) => ({ version: v.version, by: v.by, at: v.at, why: v.why, status: v.status, ...(v.decidedBy ? { decidedBy: v.decidedBy } : {}) })),
      ...(p ? { pending: { id: p.id, by: p.by, at: p.at, why: p.why } } : {}),
      ...(secret ? { secret } : {}),
    };
  }

  /**
   * Check a new version without saving it: the same schema and reference checks as validate, the resources it
   * would break, its tier, what changes for agents, and the diff against the version in force.
   */
  check(input: { yaml?: string; doc?: Doc }): CheckResult {
    const empty: CheckResult = { ok: false, isNew: false, unchanged: false, errors: [], warnings: [], breaks: [], tier: 'now', why: [], changes: [], diff: [] };
    let doc = input.doc;
    if (input.yaml !== undefined) {
      const p = parseOne(input.yaml);
      if (p.error) return { ...empty, errors: [p.error] };
      doc = p.doc;
    }
    if (!doc) return { ...empty, errors: ['yaml or doc is needed'] };
    const meta = (doc.metadata ?? {}) as { name?: unknown; workspace?: unknown };
    const kind = typeof doc.kind === 'string' ? doc.kind : undefined;
    const name = typeof meta.name === 'string' ? meta.name : undefined;
    const ws = typeof meta.workspace === 'string' ? meta.workspace : undefined;
    if (!kind || !name) return { ...empty, doc, yaml: toYaml(doc), errors: ['kind and metadata.name are needed'] };
    if (doc.deleted !== undefined) return { ...empty, kind, name, doc, yaml: toYaml(doc), errors: ['deleted: use Delete, not a field'] };
    if (ws && ws !== this.o.workspace) return { ...empty, kind, name, doc, yaml: toYaml(doc), errors: [`metadata.workspace: this dashboard edits workspace ${this.o.workspace}, not ${ws}`] };
    const before = this.exact(this.cat, kind, name, ws)?.resource as unknown as Doc | undefined;
    const trial = this.load(this.overrides({ kind, workspace: ws ?? '', name, doc, file: this.o.config.current(kind, ws, name)?.file } as ConfigVersion));
    const e = this.exact(trial, kind, name, ws);
    const errors = e ? [...e.errors] : ['not loadable'];
    const was = new Set(this.cat.invalid.map((x) => entryKey(x.kind, x.name, x.workspace)));
    const breaks = trial.invalid
      .filter((x) => !(x.kind === kind && x.name === name && (x.workspace ?? '') === (ws ?? '')) && !was.has(entryKey(x.kind, x.name, x.workspace)))
      .map((x) => `${x.kind}/${x.name}: ${x.errors[0] ?? 'invalid'}`);
    const enabled = (doc.spec as { enabled?: boolean } | undefined)?.enabled !== false;
    const t = configTier(kind, before, doc, { newConnection: kind === 'Source' && enabled && !this.wasOn({ kind, name, ...(ws ? { workspace: ws } : {}) }, doc) });
    const yaml = toYaml(doc);
    return {
      ok: !errors.length && !breaks.length, kind, name, workspace: ws ?? null, isNew: !before,
      unchanged: !!before && canonicalJson(before) === canonicalJson(doc),
      doc, yaml, errors, warnings: e?.warnings ?? [], breaks, tier: t.tier, why: t.why,
      changes: changesFor(kind, name, before, doc), diff: lineDiff(before ? toYaml(before) : '', yaml),
    };
  }

  /** Save a version: in force at once, or proposed when it is W1. An invalid version is refused. */
  save(input: { yaml?: string; doc?: Doc }, by: string, why?: string): SaveResult {
    const c = this.check(input);
    if (!c.ok) throw new Error([...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; '));
    if (c.unchanged) throw new Error(`${c.kind} ${c.name}: nothing changed`);
    const reason = why?.trim() || (c.isNew ? `new ${c.kind}` : 'edited in Settings');
    const cur = this.exact(this.cat, c.kind!, c.name!, c.workspace ?? undefined);
    const row = { kind: c.kind!, workspace: c.workspace ?? '', name: c.name!, doc: c.doc!, by, why: reason, ...(cur && !cur.source ? { file: cur.file } : {}) };
    if (c.tier === 'W1') {
      const p = this.o.config.propose(row);
      this.o.store.audit({ actor: by, kind: 'config.proposed', data: { id: p.id, kind: c.kind, name: c.name, version: p.version, why: reason, tier: 'W1', because: c.why, changes: c.changes } });
      return { status: 'proposed', id: p.id, approvers: this.approversW1(), why: c.why };
    }
    const v = this.o.config.save(row);
    this.o.store.audit({ actor: by, kind: 'config.saved', data: { kind: c.kind, name: c.name, version: v.version, why: reason, changes: c.changes } });
    this.put();
    const resumed = c.kind === 'Source' && (c.doc!.spec as { enabled?: boolean }).enabled !== false ? this.o.operator?.resumeSource(c.name!, by) ?? [] : [];
    return { status: 'running', version: v.version, resumed };
  }

  /** Bring back an earlier version as a new one (the same tiers apply). */
  revert(kind: string, name: string, workspace: string | undefined, version: number, by: string, why?: string): SaveResult {
    const v = this.o.config.history(kind, workspace, name).find((x) => x.version === version);
    if (!v) throw new Error(`${kind} ${name} has no version ${version}`);
    return this.save({ doc: v.doc }, by, why?.trim() || `revert to v${version}`);
  }

  /** Changes that wait for a second person, with their diff. */
  proposals() {
    return this.o.config.pending().map((p) => {
      const cur = this.exact(this.cat, p.kind, p.name, p.workspace || undefined)?.resource as unknown as Doc | undefined;
      const t = configTier(p.kind, cur, p.doc, { newConnection: p.kind === 'Source' });
      return {
        id: p.id, kind: p.kind, name: p.name, workspace: p.workspace || null, version: p.version, by: p.by, at: p.at, why: p.why,
        because: t.why, changes: changesFor(p.kind, p.name, cur, p.doc), diff: lineDiff(cur ? toYaml(cur) : '', toYaml(p.doc)),
      };
    });
  }

  reject(id: number, by: string, comment?: string): void {
    const v = this.o.config.decide(id, by, 'rejected', comment);
    this.o.store.audit({ actor: by, kind: 'config.rejected', data: { id, kind: v.kind, name: v.name, version: v.version, ...(comment ? { comment } : {}) } });
  }
}
