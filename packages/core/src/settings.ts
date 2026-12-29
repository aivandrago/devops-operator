/**
 * Settings → Operators (SPEC §5.11.2): one switch per `Source` and per `Intake` of a workspace.
 *
 * - Every switch is a new version in config.db with who, when and why; the folder's YAML is never written.
 * - Off narrows access and needs nobody else. On is a normal save when this exact connection was on before;
 *   a connection that was never on is W1: it is proposed and counts when a second person approves it.
 * - The catalogue in force is rebuilt after every change, and tasks that waited for a source continue.
 */
import { decideTier } from '@devops-operator/policy';
import { API_VERSION, withCurrentApiVersion, DEFAULTED, OPTIONAL_DEFAULTS, entryKey, jsonSchemas, parseOne, toYaml, type Catalogue, type Entry, type Filled, type Kind, type Override, type Policy, type Workspace } from '@devops-operator/resources';
import { canonicalJson, type ConfigStoreApi, type ConfigVersion, type StateStore } from '@devops-operator/state';
import { changesFor, configTier, lineDiff, type DiffLine } from './editor.js';
import { checkSolo, type SoloApproval } from './solo.js';
import { openAudit } from './two-person.js';
import { sameWorkspace } from './profile-rename.js';
import { refuseSeat } from './seats.js';

export interface SettingsOptions {
  config: ConfigStoreApi;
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
  /** Is this connection stored in this profile? */
  connections?: (name: string) => boolean;
}

type Doc = Record<string, unknown>;

export interface SecretState { item: string; where: 'keychain' | 'store'; set: boolean | null; command: string }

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
  /** spec.type, when the kind has one (for reference lists in the dashboard). */
  type?: string;
  /** Agent spec.role. */
  role?: string;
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
  /** Fields left out that are filled in by default (the saved version keeps what was written). */
  defaults: Filled[];
  tier: 'now' | 'W1';
  why: string[];
  changes: string[];
  diff: DiffLine[];
}

export type SaveResult =
  | { status: 'running'; version: number; resumed: string[] }
  | { status: 'proposed'; id: number; approvers: string[]; why: string[] };

export type OperatorKind = 'Source' | 'Intake';

/** A new resource of a starter pack that waits for proposals of the same pack (Settings.wait). */
export interface WaitingItem { group: string; kind: string; name: string; doc: Doc; by: string; why: string; at: number }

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
  alertmanager: 'firing alerts',
};

function spec(e: Entry): Record<string, unknown> { return (e.resource?.spec ?? {}) as Record<string, unknown>; }
function on(doc: Record<string, unknown> | undefined): boolean { return (doc?.spec as { enabled?: boolean } | undefined)?.enabled !== false; }
/** What makes a connection: switching on the same one again is not a new grant. */
function connection(doc: Record<string, unknown> | undefined): string {
  const s = (doc?.spec ?? {}) as Record<string, unknown>;
  return canonicalJson({ type: s.type, ...(s.inCluster ? { inCluster: true } : {}), clusters: s.clusters ?? [], endpoint: s.endpoint ?? null, ...(s.machines ? { machines: true } : {}), credential: s.credential ?? null, ...((s.alertmanager as { url?: string } | undefined)?.url ? { alertmanager: (s.alertmanager as { url: string }).url } : {}), ...((s.alertmanager as { receive?: boolean } | undefined)?.receive ? { receive: true } : {}), toolServers: s.toolServers ?? [] });
}

/** Who looks at a proposal: their name, roles, and whether the two-person rule is off for them (any person approves). */
export interface ProposalViewer { by: string; roles: string[]; anyone?: boolean }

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
    if (!folder.ok) throw new Error(`the folder has errors; run dop admin validate ${from}`);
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
    // a profile made in Settings → Profiles never came from the folder: nothing to compare
    if (!this.storeMode || this.o.config.meta('profile') !== undefined) return { differs: [], newInFolder: [] };
    const out = { differs: [] as string[], newInFolder: [] as string[] };
    for (const e of this.o.load([], { folder: true }).entries) {
      if (!e.resource || (e.workspace && e.workspace !== this.o.workspace) || (e.kind === 'Workspace' && e.name !== this.o.workspace)) continue;
      const cur = this.o.config.current(e.kind, e.workspace, e.name);
      const id = `${e.kind}/${e.name}`;
      if (!cur) out.newInFolder.push(id);
      else if (cur.doc.deleted !== true && canonicalJson(this.exact(this.cat, e.kind, e.name, e.workspace)?.resource ?? cur.doc) !== canonicalJson(e.resource)) out.differs.push(id);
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
    return this.o.config.history(kind, workspace, name).map((v) => ({ version: v.version, by: v.by, at: v.at, why: v.why, status: v.status, deleted: v.doc.deleted === true, ...(v.decidedBy ? { decidedBy: v.decidedBy } : {}), ...(v.solo ? { solo: true } : {}) }));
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

  private overrides(extra?: ConfigVersion | ConfigVersion[]): Override[] {
    const more = extra === undefined ? [] : Array.isArray(extra) ? extra : [extra];
    const rows = this.o.config.running().filter((r) => !more.some((x) => r.kind === x.kind && r.workspace === x.workspace && r.name === x.name));
    return [...rows, ...more].map((r) => ({ kind: r.kind, workspace: r.workspace || undefined, name: r.name, doc: r.doc, label: `config.db (v${r.version})`, ...(r.file ? { file: r.file } : {}) }));
  }

  private entry(kind: OperatorKind, name: string): Entry {
    const e = this.cat.operatorsOf(this.o.workspace).find((x) => x.kind === kind && x.name === name);
    if (!e) throw new Error(`no ${kind} "${name}" in workspace ${this.o.workspace}`);
    return e;
  }

  approversW1(): string[] {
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
    const one = this.entry(kind, name);
    if (this.cat.isOff(one) === !enabled) throw new Error(`${kind} ${name} is already ${enabled ? 'on' : 'off'}`);
    // a repository of an Intake that lists them: its entry in that document is switched (SPEC §5.20)
    const e = one.via ? this.cat.entries.find((x) => x.kind === 'Intake' && x.name === one.via && x.workspace === one.workspace) : one;
    if (!e?.resource) throw new Error(`no Intake "${one.via}" in workspace ${this.o.workspace}`);
    name = e.name;
    const doc = structuredClone(e.resource) as unknown as Record<string, unknown>;
    if (one.via) {
      const spec = doc.spec as { enabled?: boolean; repositories: { enabled?: boolean }[] };
      const r = spec.repositories[one.viaIndex!]!;
      if (enabled) { delete r.enabled; if (spec.enabled === false) { spec.enabled = true; spec.repositories.forEach((x, k) => { if (k !== one.viaIndex) x.enabled ??= false; }); } } else r.enabled = false;
    } else (doc.spec as Record<string, unknown>).enabled = enabled;
    const reason = why?.trim() || `switched ${enabled ? 'on' : 'off'} in Settings`;
    // the new version must load cleanly before it can count
    const trial = this.load(this.overrides({ kind, workspace: e.workspace ?? '', name, doc, file: this.o.config.current(kind, e.workspace, name)?.file } as ConfigVersion))
      .operatorsOf(this.o.workspace).find((x) => x.kind === kind && x.name === one.name);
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

  /**
   * A second person approves a W1 proposal; it counts at once. With `solo` its author approves it themselves (solo
   * owner mode: one person in the profile, signed in with a code, who typed the resource name to confirm). With
   * `anyone` (the two-person rule is off and `by` is a person signed in with a code: the API checks both) any
   * proposal is approved, its author's too, whoever the Policy's approvers are (two-person.ts).
   */
  approve(id: number, by: string, roles: string[] = [by], comment?: string, solo?: SoloApproval, anyone?: boolean): SwitchResult {
    refuseSeat(by, `approve proposal #${id}`, roles);
    const p = this.o.config.get(id);
    if (!p || p.status !== 'proposed') throw new Error(`no proposal #${id} waits`);
    // a proposal that the rules in force no longer hold for a second person (a Credential proposed before
    // 2026-12-18): anyone signed in applies it, its author too
    const free = this.pendingTier(p).t.tier === 'now';
    const open = !free && !!anyone && !solo;
    if (!free && !open) {
      const approvers = this.approversW1();
      if (approvers.length && !roles.some((r) => approvers.includes(r))) throw new Error(`${by} may not approve a W1 change (${approvers.join(', ')})`);
      if (solo) checkSolo(solo, by, p.by === by, p.name);
    }
    const own = p.by === by;
    // a bundle (Connect a system): what comes before its head is made first, what comes after once it is in force
    const bundle = this.bundles()[id];
    if (bundle) for (const m of bundle.docs.slice(0, bundle.head)) this.adopt({ doc: m.doc }, by, `${bundle.why} (part of #${id})`);
    const v = this.o.config.decide(id, by, 'approved', comment, { self: free || open ? own : !!solo });
    this.o.store.audit({ actor: by, kind: 'config.approved', data: { id, kind: v.kind, name: v.name, version: v.version, proposedBy: v.by, ...(comment ? { comment } : {}), ...(solo ? { solo: true, self: true } : open ? openAudit(own) : {}) } });
    this.put();
    if (bundle) {
      for (const m of bundle.docs.slice(bundle.head + 1)) this.adopt({ doc: m.doc }, by, `${bundle.why} (part of #${id})`);
      this.dropBundle(id);
    }
    const resumed = v.kind === 'Source' && on(v.doc) ? this.o.operator?.resumeSource(v.name, by) ?? [] : [];
    this.runWaiting();
    return { status: 'running', version: v.version, resumed };
  }

  // ---------------------------------------------------------------- bundles (Connect a system, docs/connect-system.md)
  /**
   * Several resources as one change: the Credential, the Source, the ToolServer and the Agent grants of one system. In
   * force at once when none of them needs a person's approval; otherwise ONE proposal, whose head is the last part
   * that needs approval: approving it makes the whole bundle (in its order), rejecting it drops the whole bundle.
   * Parts that would not change are left out.
   */
  saveBundle(docs: Doc[], by: string, why: string, direct?: ProposalViewer): { status: 'running' | 'proposed'; id?: number; approvers?: string[]; why?: string[]; items: { kind: string; name: string; status: 'saved' | 'proposed' | 'unchanged'; version?: number; isNew: boolean; tier: 'now' | 'W1'; changes: string[] }[] } {
    const checks = docs.map((d, i) => this.check({ doc: d }, docs.filter((_, j) => j !== i)));
    const bad = checks.flatMap((c, i) => (c.ok ? [] : [`${String(docs[i]!.kind)} ${String((docs[i]!.metadata as { name?: string }).name)}: ${[...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; ')}`]));
    if (bad.length) throw new Error(bad.join(' · '));
    const live = checks.map((c, i) => ({ c, doc: docs[i]! })).filter((x) => !x.c.unchanged);
    const items: { kind: string; name: string; status: 'saved' | 'proposed' | 'unchanged'; version?: number; isNew: boolean; tier: 'now' | 'W1'; changes: string[] }[] = checks.map((c) => ({ kind: c.kind!, name: c.name!, status: c.unchanged ? 'unchanged' : 'saved', isNew: c.isNew, tier: c.tier, changes: c.changes }));
    if (!live.length) throw new Error('nothing changed: it is connected like this already');
    let head = -1;
    live.forEach((x, i) => { if (x.c.tier === 'W1') head = i; });
    if (head < 0) {
      for (const x of live) {
        const r = this.save({ doc: x.doc }, by, why);
        const it = items.find((y) => y.kind === x.c.kind && y.name === x.c.name)!;
        if (r.status === 'proposed') { it.status = 'proposed'; } else it.version = r.version;
      }
      return { status: 'running', items };
    }
    // the agents' tool grants of Connect a system, for a person whose tool switches apply at once: when the grants are
    // the only parts that need approval, each part is saved in its order and the grants through saveDirect
    if (direct && direct.by === by && direct.anyone && live.every((x) => x.c.tier !== 'W1' || x.c.kind === 'Agent')) {
      let status: 'running' | 'proposed' = 'running';
      let id: number | undefined;
      for (const x of live) {
        const r = x.c.tier === 'W1' ? this.saveDirect({ doc: x.doc }, direct, why) : this.save({ doc: x.doc }, by, why);
        const it = items.find((y) => y.kind === x.c.kind && y.name === x.c.name)!;
        if (r.status === 'proposed') { it.status = 'proposed'; status = 'proposed'; id ??= r.id; } else it.version = r.version;
      }
      return { status, ...(id ? { id, approvers: this.approversW1() } : {}), items };
    }
    const h = live[head]!;
    const cur = this.exact(this.cat, h.c.kind!, h.c.name!, h.c.workspace ?? undefined);
    const p = this.o.config.propose({ kind: h.c.kind!, workspace: h.c.workspace ?? '', name: h.c.name!, doc: h.c.doc!, by, why, ...(cur && !cur.source ? { file: cur.file } : {}) });
    const b = this.bundles();
    b[p.id] = { head, why, docs: live.map((x) => ({ kind: x.c.kind!, name: x.c.name!, workspace: x.c.workspace ?? '', doc: x.c.doc! })) };
    this.o.config.setMeta('bundles', JSON.stringify(b));
    for (const it of items) if (it.status === 'saved') it.status = 'proposed';
    this.o.store.audit({ actor: by, kind: 'config.proposed', data: { id: p.id, kind: h.c.kind, name: h.c.name, version: p.version, why, tier: 'W1', because: h.c.why, changes: h.c.changes, bundle: live.map((x) => `${x.c.kind}/${x.c.name}`) } });
    return { status: 'proposed', id: p.id, approvers: this.approversW1(), why: h.c.why, items };
  }

  private bundles(): Record<number, { head: number; why: string; docs: { kind: string; name: string; workspace: string; doc: Doc }[] }> {
    const raw = this.o.config.meta('bundles');
    return raw ? JSON.parse(raw) : {};
  }

  private dropBundle(id: number): void {
    const b = this.bundles();
    if (!(id in b)) return;
    delete b[id];
    this.o.config.setMeta('bundles', JSON.stringify(b));
  }

  /** The other parts of a bundle proposal, when #id is one. */
  bundleOf(id: number): { kind: string; name: string; workspace: string; doc: Doc }[] | undefined {
    const b = this.bundles()[id];
    return b ? b.docs.filter((_, i) => i !== b.head) : undefined;
  }

  // ---------------------------------------------------------------- the resource editor (SPEC §5.10.6)
  private exact(cat: Catalogue, kind: string, name: string, workspace?: string): Entry | undefined {
    return cat.entries.find((e) => e.kind === kind && e.name === name && (e.workspace ?? '') === (workspace ?? ''));
  }

  private secretOf(e: Entry): SecretState | undefined {
    if (e.kind !== 'Credential') return undefined;
    const src = (e.resource?.spec as { source?: { keychain?: string; store?: string } } | undefined)?.source;
    if (src?.store) return { item: src.store, where: 'store', set: this.o.connections ? this.o.connections(src.store) : null, command: `dop connection set ${src.store}` };
    const item = src?.keychain;
    if (!item) return undefined;
    return { item, where: 'keychain', set: this.o.secrets ? this.o.secrets(item) : null, command: `dop admin secret set ${this.o.workspace} ${item}` };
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
        ...(typeof spec(e).type === 'string' ? { type: String(spec(e).type) } : {}),
        ...(e.kind === 'Agent' && typeof spec(e).role === 'string' ? { role: String(spec(e).role) } : {}),
      };
    });
  }

  /**
   * A resource that is not there yet but proposed (its first version waits for approval): what its page shows instead
   * of "no such resource", the proposal to approve or reject. Undefined when nothing waits for that name.
   */
  proposedResource(kind: string, name: string, workspace?: string, viewer?: ProposalViewer & { open?: boolean }) {
    if (this.exact(this.cat, kind, name, workspace)) return undefined;
    const p = this.pendingFor(kind, name, workspace);
    if (!p) return undefined;
    return {
      kind, name, workspace: workspace ?? null, origin: 'proposal', status: 'Proposed', errors: [] as string[], proposedOnly: true,
      doc: p.doc as Doc, yaml: toYaml(p.doc as Doc), schema: jsonSchemas()[kind] ?? null, history: [],
      pending: { id: p.id, by: p.by, at: p.at, why: p.why },
      proposal: this.proposalView(p, { open: viewer?.open, ...(viewer ? { viewer } : {}) }),
    };
  }

  /** One resource with its YAML, schema, history and pending proposal. */
  resource(kind: string, name: string, workspace?: string, viewer?: ProposalViewer & { open?: boolean }) {
    const e = this.exact(this.cat, kind, name, workspace);
    if (!e) throw new Error(`no ${kind} "${name}"${workspace ? ` in workspace ${workspace}` : ' (shared)'}`);
    const doc = e.resource as unknown as Doc | undefined;
    const p = this.o.config.pending().find((x) => x.kind === kind && x.name === name && x.workspace === (workspace ?? ''));
    const secret = this.secretOf(e);
    return {
      kind, name, workspace: workspace ?? null, origin: e.source ?? e.file, status: e.status, errors: e.errors,
      doc: doc ?? null, yaml: doc ? toYaml(doc) : '', schema: jsonSchemas()[kind] ?? null,
      history: this.o.config.history(kind, workspace, name).map((v) => ({ version: v.version, by: v.by, at: v.at, why: v.why, status: v.status, ...(v.decidedBy ? { decidedBy: v.decidedBy } : {}), ...(v.solo ? { solo: true } : {}) })),
      ...(p ? { pending: { id: p.id, by: p.by, at: p.at, why: p.why }, proposal: this.proposalView(p, { open: viewer?.open, ...(viewer ? { viewer } : {}) }) } : {}),
      ...(secret ? { secret } : {}),
      // an agent's instructions as they are read (its file's text, or the text in the resource): the agent page shows them
      ...(kind === 'Agent' && e.instructions !== undefined ? { instructions: e.instructions } : {}),
      defaults: e.defaults ?? [], defaultable: DEFAULTED[kind as Kind] ?? [], optionalDefaults: OPTIONAL_DEFAULTS[kind as Kind] ?? [],
    };
  }

  /**
   * Check a new version without saving it: the same schema and reference checks as validate, the resources it
   * would break, its tier, what changes for agents, and the diff against the version in force.
   */
  check(input: { yaml?: string; doc?: Doc; shared?: boolean }, also: Doc[] = []): CheckResult {
    const empty: CheckResult = { ok: false, isNew: false, unchanged: false, errors: [], warnings: [], breaks: [], defaults: [], tier: 'now', why: [], changes: [], diff: [] };
    let doc = input.doc;
    if (input.yaml !== undefined) {
      const p = parseOne(input.yaml);
      if (p.error) return { ...empty, errors: [p.error] };
      doc = p.doc;
    }
    if (!doc) return { ...empty, errors: ['yaml or doc is needed'] };
    doc = withCurrentApiVersion(structuredClone(doc));
    const added: Filled[] = [];
    if (doc.apiVersion === undefined) { doc.apiVersion = API_VERSION; added.push({ path: 'apiVersion', value: API_VERSION, why: 'the current version' }); }
    const meta = (doc.metadata ?? {}) as { name?: unknown; workspace?: unknown };
    const kind = typeof doc.kind === 'string' ? doc.kind : undefined;
    const name = typeof meta.name === 'string' ? meta.name : undefined;
    let ws = typeof meta.workspace === 'string' ? meta.workspace : undefined;
    // a former name of this profile (spec.aliases, SPEC §9.1.7) means this profile
    if (ws && ws !== this.o.workspace && sameWorkspace(this.o.workspace, ws)) {
      added.push({ path: 'metadata.workspace', value: this.o.workspace, why: `${ws} is a former name of this profile` });
      ws = this.o.workspace;
      doc.metadata = { ...(doc.metadata as Doc), workspace: ws };
    }
    // a new resource belongs to this profile unless it is shared on purpose; an existing shared one stays shared
    if (kind && name && !ws && kind !== 'Workspace' && !input.shared && !this.exact(this.cat, kind, name)) {
      ws = this.o.workspace;
      doc.metadata = { ...(doc.metadata as Doc), workspace: ws };
      added.push({ path: 'metadata.workspace', value: ws, why: 'this profile; to share it with every profile, say so (Shared, --shared)' });
    }
    if (!kind || !name) return { ...empty, doc, yaml: toYaml(doc), errors: ['kind and metadata.name are needed'] };
    if (doc.deleted !== undefined) return { ...empty, kind, name, doc, yaml: toYaml(doc), errors: ['deleted: use Delete, not a field'] };
    if (ws && ws !== this.o.workspace) return { ...empty, kind, name, doc, yaml: toYaml(doc), errors: [`metadata.workspace: this dashboard edits workspace ${this.o.workspace}, not ${ws}`] };
    const before = this.exact(this.cat, kind, name, ws)?.resource as unknown as Doc | undefined;
    // `also`: other new documents as if they were in force (a starter pack checks each item with the ones before it)
    const others = also.map((d) => { const m = d.metadata as { name: string; workspace?: string }; return { kind: d.kind as string, workspace: m.workspace ?? '', name: m.name, doc: d } as unknown as ConfigVersion; })
      .filter((x) => !(x.kind === kind && x.name === name && x.workspace === (ws ?? '')));
    const trial = this.load(this.overrides([...others, { kind, workspace: ws ?? '', name, doc, file: this.o.config.current(kind, ws, name)?.file } as ConfigVersion]));
    const e = this.exact(trial, kind, name, ws);
    const errors = e ? [...e.errors] : ['not loadable'];
    const was = new Set(this.cat.invalid.map((x) => entryKey(x.kind, x.name, x.workspace)));
    const breaks = trial.invalid
      .filter((x) => !(x.kind === kind && x.name === name && (x.workspace ?? '') === (ws ?? '')) && !was.has(entryKey(x.kind, x.name, x.workspace)) && !others.some((o) => o.kind === x.kind && o.name === x.name))
      .map((x) => `${x.kind}/${x.name}: ${x.errors[0] ?? 'invalid'}`);
    const enabled = (doc.spec as { enabled?: boolean } | undefined)?.enabled !== false;
    // tiers, changes and the diff are about what would be in force: the document with its defaults
    const after = (e?.resource as unknown as Doc | undefined) ?? doc;
    const t = configTier(kind, before, after, { newConnection: kind === 'Source' && enabled && !this.wasOn({ kind, name, ...(ws ? { workspace: ws } : {}) }, after) });
    const yaml = toYaml(doc);
    return {
      ok: !errors.length && !breaks.length, kind, name, workspace: ws ?? null, isNew: !before,
      unchanged: !!before && canonicalJson(before) === canonicalJson(after),
      doc, yaml, errors, warnings: e?.warnings ?? [], breaks, defaults: [...added, ...(e?.defaults ?? [])], tier: t.tier, why: t.why,
      changes: changesFor(kind, name, before, after), diff: lineDiff(before ? toYaml(before) : '', toYaml(after)),
    };
  }

  /** Save a version: in force at once, or proposed when it is W1. An invalid version is refused. */
  save(input: { yaml?: string; doc?: Doc; shared?: boolean }, by: string, why?: string): SaveResult {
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

  /**
   * Save a version that its author may approve themselves (an agent's tool switch, Policy `approvals.toolGrants:
   * direct`): a W1 version is proposed and, when `viewer` may approve that exact proposal (mayApprove: the rules the
   * Inbox's Approve uses), approved by them in the same step: audited as config.saved and config.approved, both with
   * `direct: true` ("applied by the approver directly"). When they may not, it stays the proposal it is. The API decides
   * who may take this path at all (a person signed in with a code, the two-person rule off); nothing else calls it.
   */
  saveDirect(input: { doc: Doc }, viewer: ProposalViewer, why?: string): SaveResult & { direct?: boolean } {
    const by = viewer.by;
    const c = this.check(input);
    if (c.tier !== 'W1') return this.save(input, by, why);
    if (!c.ok) throw new Error([...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; '));
    if (c.unchanged) throw new Error(`${c.kind} ${c.name}: nothing changed`);
    refuseSeat(by, 'apply a change directly', viewer.roles);
    const reason = why?.trim() || 'edited in Settings';
    const cur = this.exact(this.cat, c.kind!, c.name!, c.workspace ?? undefined);
    const p = this.o.config.propose({ kind: c.kind!, workspace: c.workspace ?? '', name: c.name!, doc: c.doc!, by, why: reason, ...(cur && !cur.source ? { file: cur.file } : {}) });
    if (!this.mayApprove(p, viewer)) {
      this.o.store.audit({ actor: by, kind: 'config.proposed', data: { id: p.id, kind: c.kind, name: c.name, version: p.version, why: reason, tier: 'W1', because: c.why, changes: c.changes } });
      return { status: 'proposed', id: p.id, approvers: this.approversW1(), why: c.why };
    }
    const note = 'applied by the approver directly';
    const v = this.o.config.decide(p.id, by, 'approved', note, { self: true });
    this.o.store.audit({ actor: by, kind: 'config.saved', data: { kind: c.kind, name: c.name, version: v.version, why: reason, changes: c.changes, direct: true, tier: 'W1', because: c.why } });
    this.o.store.audit({ actor: by, kind: 'config.approved', data: { id: p.id, kind: v.kind, name: v.name, version: v.version, proposedBy: by, comment: note, direct: true, ...openAudit(true) } });
    this.put();
    this.runWaiting();
    return { status: 'running', version: v.version, resumed: [], direct: true };
  }

  /** A version of a resource as it was (its doc), or undefined; version 0: as in the folder (no version saved here). */
  versionOf(kind: string, name: string, workspace: string | undefined, version: number): Doc | undefined {
    if (version === 0) return this.exact(this.load([]), kind, name, workspace)?.resource as unknown as Doc | undefined;
    return this.o.config.history(kind, workspace, name).find((x) => x.version === version)?.doc;
  }

  /** The version in force of a resource saved here, or undefined (it is as in the folder). */
  currentVersion(kind: string, name: string, workspace?: string): number | undefined {
    return this.o.config.current(kind, workspace, name)?.version;
  }

  /** A waiting proposal whose resource changed since it was proposed: Approve would refuse it ("propose again"). */
  isStale(id: number): boolean {
    const p = this.o.config.get(id);
    if (!p || p.status !== 'proposed') return false;
    return (this.o.config.current(p.kind, p.workspace, p.name)?.version ?? 0) !== p.base;
  }

  /** The doc a waiting proposal was made on (its base version), or undefined (none: the resource is new or from the folder). */
  proposalBase(id: number): Doc | undefined {
    const p = this.o.config.get(id);
    if (!p || !p.base) return undefined;
    return this.o.config.history(p.kind, p.workspace || undefined, p.name).find((x) => x.version === p.base)?.doc;
  }

  /** May this viewer approve waiting proposal #id (mayApprove), or false when it waits no more. */
  mayApproveId(id: number, v: ProposalViewer): boolean {
    const p = this.o.config.get(id);
    return !!p && p.status === 'proposed' && this.mayApprove(p, v);
  }

  /**
   * Propose a version whatever its tier (a profile import, docs/profile-export.md): nothing is in force until it is
   * approved the usual way; a 'now' one any person approves, its author too, a W1 one a second person. `also`: the
   * other documents of the same import, as if they were in force (one may name another).
   */
  proposeAs(doc: Doc, also: Doc[], by: string, why: string): { id: number; tier: 'now' | 'W1'; kind: string; name: string } {
    const c = this.check({ doc }, also);
    if (!c.ok) throw new Error([...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; '));
    if (c.unchanged) throw new Error(`${c.kind} ${c.name}: nothing changed`);
    const cur = this.exact(this.cat, c.kind!, c.name!, c.workspace ?? undefined);
    const p = this.o.config.propose({ kind: c.kind!, workspace: c.workspace ?? '', name: c.name!, doc: c.doc!, by, why, ...(cur && !cur.source ? { file: cur.file } : {}) });
    this.o.store.audit({ actor: by, kind: 'config.proposed', data: { id: p.id, kind: c.kind, name: c.name, version: p.version, why, tier: c.tier, because: c.why, changes: c.changes, import: true } });
    return { id: p.id, tier: c.tier, kind: c.kind!, name: c.name! };
  }

  /**
   * Save a version that a person approved elsewhere already (a resource moved here from another profile, a W1
   * proposal of Settings → Profiles): the same checks as save, in force at once whatever its tier.
   */
  adopt(input: { doc: Doc; shared?: boolean }, by: string, why: string): { version: number } {
    const c = this.check(input);
    if (!c.ok) throw new Error([...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; '));
    const v = this.o.config.save({ kind: c.kind!, workspace: c.workspace ?? '', name: c.name!, doc: c.doc!, by, why });
    this.o.store.audit({ actor: by, kind: 'config.saved', data: { kind: c.kind, name: c.name, version: v.version, why, changes: c.changes, approved: true } });
    this.put();
    return { version: v.version };
  }

  /** Bring back an earlier version as a new one (the same tiers apply). */
  revert(kind: string, name: string, workspace: string | undefined, version: number, by: string, why?: string): SaveResult {
    const v = this.o.config.history(kind, workspace, name).find((x) => x.version === version);
    if (!v) throw new Error(`${kind} ${name} has no version ${version}`);
    return this.save({ doc: v.doc, shared: !workspace }, by, why?.trim() || `revert to v${version}`);
  }

  /** Changes that wait for a second person, with their diff. `open`: the two-person rule is off (anyone approves). */
  proposals(o: { open?: boolean; viewer?: ProposalViewer } = {}) {
    return this.o.config.pending().map((p) => this.proposalView(p, o));
  }

  /** One waiting proposal as proposals() lists it, or undefined when #id waits no more. */
  proposal(id: number, o: { open?: boolean; viewer?: ProposalViewer } = {}) {
    const p = this.o.config.get(id);
    return p && p.status === 'proposed' ? this.proposalView(p, o) : undefined;
  }

  /** The state of proposal #id (proposed while it waits; running, rejected, superseded once decided), or undefined. */
  proposalStatus(id: number): string | undefined {
    return Number.isInteger(id) && id > 0 ? this.o.config.get(id)?.status : undefined;
  }

  /** The proposal that waits for this resource, if one does. */
  pendingFor(kind: string, name: string, workspace?: string): ConfigVersion | undefined {
    const pend = this.o.config.pending();
    const own = pend.find((x) => x.kind === kind && x.name === name && x.workspace === (workspace ?? ''));
    if (own) return own;
    // a part of a bundle proposal waits with it
    for (const [id, b] of Object.entries(this.bundles())) {
      const p = pend.find((x) => x.id === Number(id));
      const m = p && b.docs.find((d) => d.kind === kind && d.name === name && d.workspace === (workspace ?? ''));
      if (p && m) return { ...p, kind, name, workspace: m.workspace, doc: m.doc };
    }
    return undefined;
  }

  private proposalView(p: ConfigVersion, o: { open?: boolean; viewer?: ProposalViewer }) {
    const { cur, after, t } = this.pendingTier(p);
    return {
      id: p.id, kind: p.kind, name: p.name, workspace: p.workspace || null, version: p.version, by: p.by, at: p.at, why: p.why,
      because: t.why, changes: changesFor(p.kind, p.name, cur, after), diff: lineDiff(cur ? toYaml(cur) : '', toYaml(after)),
      // the rules in force no longer need a second person for it, or the two-person rule is off: anyone signed in
      // (a person) applies it, its author too
      anyone: t.tier === 'now' || !!o.open,
      // a resource that is not there yet: it comes into being only when this is approved
      isNew: !cur,
      ...(o.viewer ? { mayApprove: this.mayApprove(p, o.viewer) } : {}),
      ...(this.bundleOf(p.id) ? { bundle: this.bundleOf(p.id)!.map((m) => { const was = this.exact(this.cat, m.kind, m.name, m.workspace || undefined)?.resource as unknown as Doc | undefined; return { kind: m.kind, name: m.name, isNew: !was, changes: changesFor(m.kind, m.name, was, m.doc), diff: lineDiff(was ? toYaml(was) : '', toYaml(m.doc)) }; }) } : {}),
    };
  }

  /**
   * May this person press Approve on the proposal the usual way (approve() would take it)? Never an agent or a token
   * seat; its author only when anyone may (the rules no longer need a second person, or the two-person rule is off for
   * this person). Solo self-approval is a separate path and not counted here.
   */
  mayApprove(p: ConfigVersion, v: ProposalViewer): boolean {
    try { refuseSeat(v.by, 'approve', v.roles); } catch { return false; }
    if (this.pendingTier(p).t.tier === 'now' || v.anyone) return true;
    if (p.by === v.by) return false;
    const approvers = this.approversW1();
    return !approvers.length || v.roles.some((r) => approvers.includes(r));
  }

  /** A waiting proposal judged by the rules in force now: what is there, what would be in force once approved, its tier. */
  private pendingTier(p: ConfigVersion) {
    const cur = this.exact(this.cat, p.kind, p.name, p.workspace || undefined)?.resource as unknown as Doc | undefined;
    // what would be in force once approved: the proposal with its defaults
    const after = (this.exact(this.load(this.overrides(p)), p.kind, p.name, p.workspace || undefined)?.resource as unknown as Doc | undefined) ?? p.doc;
    return { cur, after, t: configTier(p.kind, cur, after, { newConnection: p.kind === 'Source' }) };
  }

  reject(id: number, by: string, comment?: string): void {
    refuseSeat(by, `reject proposal #${id}`);
    const v = this.o.config.decide(id, by, 'rejected', comment);
    this.dropBundle(id);
    this.o.store.audit({ actor: by, kind: 'config.rejected', data: { id, kind: v.kind, name: v.name, version: v.version, ...(comment ? { comment } : {}) } });
    this.runWaiting();
  }

  // ---------------------------------------------------------------- resources that wait for a proposal (templates)
  /** Is there a resource of this kind and name for this workspace: in force, proposed, or waiting to be made? */
  has(kind: string, name: string): boolean {
    if (this.cat.entries.some((e) => e.kind === kind && e.name === name && (!e.workspace || e.workspace === this.o.workspace))) return true;
    if (this.o.config.pending().some((p) => p.kind === kind && p.name === name)) return true;
    if (this.pendingFor(kind, name, this.o.workspace)) return true;
    return this.waiting().some((w) => w.kind === kind && w.name === name);
  }

  /** Is this proposal still open? */
  isPending(id: number): boolean { return this.o.config.get(id)?.status === 'proposed'; }

  private waitBook(): { items: WaitingItem[]; groups: Record<string, number[]> } {
    const raw = this.o.config.meta('waiting');
    return raw ? JSON.parse(raw) as { items: WaitingItem[]; groups: Record<string, number[]> } : { items: [], groups: {} };
  }

  private putWaitBook(b: { items: WaitingItem[]; groups: Record<string, number[]> }): void {
    for (const g of Object.keys(b.groups)) if (!b.items.some((i) => i.group === g)) delete b.groups[g];
    this.o.config.setMeta('waiting', JSON.stringify(b));
  }

  /** New resources that wait until proposals of the same starter pack are decided. */
  waiting(): (WaitingItem & { after: number[] })[] {
    const b = this.waitBook();
    return b.items.map((i) => ({ ...i, after: (b.groups[i.group] ?? []).filter((id) => this.isPending(id)) }));
  }

  /**
   * Keep a new resource until the proposals of its group are decided (it uses what they make). It is made then with
   * the same checks and tiers as any save, in the name of the person who asked; nothing is made around a proposal.
   */
  wait(group: string, proposals: number[], doc: Doc, by: string, why: string): void {
    const b = this.waitBook();
    b.groups[group] = [...new Set([...(b.groups[group] ?? []), ...proposals])];
    const m = doc.metadata as { name: string };
    b.items.push({ group, kind: String(doc.kind), name: m.name, doc, by, why, at: Date.now() });
    this.putWaitBook(b);
    this.o.store.audit({ actor: by, kind: 'config.waiting', data: { kind: doc.kind, name: m.name, after: b.groups[group], why } });
  }

  /** After a decision: make what can be made now; drop what can never be (nothing of its group waits any more). */
  private runWaiting(): void {
    const b = this.waitBook();
    if (!b.items.length) return;
    for (let more = true; more;) {
      more = false;
      for (const it of [...b.items]) {
        const c = this.check({ doc: it.doc });
        const open = (b.groups[it.group] ?? []).some((id) => this.isPending(id));
        let drop = '';
        if (c.ok && !c.isNew) drop = 'it exists already';
        else if (c.ok) {
          try {
            const r = this.save({ doc: it.doc }, it.by, it.why);
            if (r.status === 'proposed') b.groups[it.group] = [...(b.groups[it.group] ?? []), r.id];
            this.o.store.audit({ actor: it.by, kind: 'config.waited', data: { kind: it.kind, name: it.name, ...(r.status === 'proposed' ? { proposed: r.id } : { version: r.version }) } });
          } catch (e) { drop = (e as Error).message; }
          b.items = b.items.filter((x) => x !== it && !(x.kind === it.kind && x.name === it.name && x.group === it.group));
          more = true;
        } else if (!open) drop = [...c.errors, ...c.breaks].join('; ') || 'not loadable';
        if (drop) {
          b.items = b.items.filter((x) => !(x.kind === it.kind && x.name === it.name && x.group === it.group));
          this.o.store.audit({ actor: 'core', kind: 'config.dropped', data: { kind: it.kind, name: it.name, why: drop, by: it.by } });
        }
      }
      this.putWaitBook(b);
    }
  }
}
