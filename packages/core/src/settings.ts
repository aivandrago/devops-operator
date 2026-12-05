/**
 * Settings → Operators (SPEC §5.11.2): one switch per `Source` and per `Intake` of a workspace.
 *
 * - Every switch is a new version in config.db with who, when and why; the folder's YAML is never written.
 * - Off narrows access and needs nobody else. On is a normal save when this exact connection was on before;
 *   a connection that was never on is W1: it is proposed and counts when a second person approves it.
 * - The catalogue in force is rebuilt after every change, and tasks that waited for a source continue.
 */
import { decideTier } from '@devops-operator/policy';
import type { Catalogue, Entry, Override, Policy, Workspace } from '@devops-operator/resources';
import { canonicalJson, type ConfigStore, type ConfigVersion, type StateStore } from '@devops-operator/state';

export interface SettingsOptions {
  config: ConfigStore;
  store: StateStore;
  workspace: string;
  /** The resource folder with these config.db versions laid over it. */
  load: (overrides: Override[]) => Catalogue;
  /** Called with the catalogue in force after every change. */
  apply?: (catalogue: Catalogue) => void;
  operator?: { resumeSource(name: string, by: string): string[]; waitingOnSources(): Map<string, string[]> };
}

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
    this.cat = o.load(this.overrides());
  }

  /** The catalogue in force: the folder with config.db's running versions over it. */
  get catalogue(): Catalogue { return this.cat; }

  private overrides(extra?: ConfigVersion): Override[] {
    const rows = this.o.config.running().filter((r) => !extra || !(r.kind === extra.kind && r.workspace === extra.workspace && r.name === extra.name));
    return [...rows, ...(extra ? [extra] : [])].map((r) => ({ kind: r.kind, workspace: r.workspace || undefined, name: r.name, doc: r.doc, label: `config.db (v${r.version})` }));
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
  private wasOn(e: Entry, doc: Record<string, unknown>): boolean {
    const c = connection(doc);
    const folder = this.o.load([]).operatorsOf(this.o.workspace).find((x) => x.kind === e.kind && x.name === e.name);
    if (folder?.resource && on(folder.resource as unknown as Record<string, unknown>) && connection(folder.resource as unknown as Record<string, unknown>) === c) return true;
    return this.o.config.history(e.kind, e.workspace, e.name).some((v) => (v.status === 'running' || v.status === 'superseded') && on(v.doc) && connection(v.doc) === c);
  }

  private put(): void {
    this.cat = this.o.load(this.overrides());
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
    const trial = this.o.load(this.overrides({ kind, workspace: e.workspace ?? '', name, doc } as ConfigVersion))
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

  reject(id: number, by: string, comment?: string): void {
    const v = this.o.config.decide(id, by, 'rejected', comment);
    this.o.store.audit({ actor: by, kind: 'config.rejected', data: { id, kind: v.kind, name: v.name, version: v.version, ...(comment ? { comment } : {}) } });
  }
}
