/**
 * Settings → Profiles (SPEC §9.1.6): make, list, edit, archive, restore and delete work profiles while core runs, and
 * copy or move resources from one profile to another.
 *
 * - A profile is a Workspace with its own state dir: its store (resources and encrypted connections), its
 *   own Policy, models, credentials, intakes, sources and sign-ins. Profiles of the resource folder are found at start;
 *   profiles made here are kept in a small registry file in the data root (`profiles.json`, 0600), read by serve
 *   together with the folder. A name in both: the folder wins (doctor warns).
 * - Every change is a proposal in the profile where it was asked, judged again when it is approved (profileTier), the
 *   same rule as Settings proposals: a new EMPTY profile grants nothing (no credential, no agent, the strictest
 *   dry-run rules), so anyone signed in there approves it, its author too. Copying, a template, archiving, restoring,
 *   deleting and moving are W1: a second person who may approve W1 there, or the solo owner (solo.ts) who types the
 *   name to confirm. MCP tokens and Hyperhands seats never approve.
 * - A copy never carries a secret: a stored connection comes over only as a placeholder to re-enter.
 * - Delete never removes files: the data folder moves to a dated trash folder in the data root.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideTier } from '@devops-operator/policy';
import { API_VERSION, loadTemplates, packItems, renderTemplate, type Catalogue, type Entry, type Override, type Policy, type ProfileTemplate, type TemplateCatalogue, type Workspace } from '@devops-operator/resources';
import { namespaceOf, openProfileConfig, openProfileState, profileDataExists, recordMode, profileFile, scratchProfile, type ConfigStoreApi, type StateStore } from '@devops-operator/state';
import type { ConnectionService } from './connection-service.js';
import { PROVIDERS } from './connections.js';
import { Settings } from './settings.js';
import { Templates, type ApplyResult, type Plan } from './templates.js';
import { refuseSeat } from './seats.js';
import { checkSolo, type SoloApproval } from './solo.js';
import { openAudit } from './two-person.js';

/** What a new profile may copy from another one. Connection: names and public fields only, to re-enter. */
export const PROFILE_COPY_KINDS = ['ModelConfig', 'ModelProvider', 'Credential', 'Connection', 'Agent', 'Playbook', 'ToolServer', 'Policy', 'Intake', 'Source'] as const;
export type ProfileCopyKind = typeof PROFILE_COPY_KINDS[number];

/** The kinds counted on a profile's card. */
const COUNTED = ['Credential', 'ModelConfig', 'Agent', 'Playbook', 'ToolServer', 'Intake', 'Source'] as const;

export const PROFILE_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Names that would read as a path of the server or of the data root. */
const RESERVED = new Set(['api', 'w', 'trash', 'shared', 'all', 'internal', 'static', 'manage', 'requests', 'plan', 'templates']);

export class ProfileError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Is this a good name for a new profile? A DNS label: lower case letters, digits, dashes, at most 63. */
export function profileNameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name) return 'a name is needed';
  if (!PROFILE_NAME.test(name)) return 'a name is lower case letters, digits and dashes, starts and ends with a letter or digit, at most 63 characters';
  if (RESERVED.has(name)) return `"${name}" is reserved: choose another name`;
  return undefined;
}

/**
 * In cluster mode (DOP_STORE=kurwa), why a new profile `name` cannot be made beside the others, or undefined: it would
 * land in the namespace of a profile that is there (its name, a data folder, an archived one), so the two would share
 * state; with DOP_STORE_CLUSTER_NS=none there is room for one profile only.
 */
export function clusterNamespaceClash(dataRoot: string, name: string, known: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (recordMode(env) !== 'kurwa') return undefined;
  const cfg = { ns: (env.DOP_STORE_CLUSTER_NS ?? 'profile').trim() === 'none' ? 'none' as const : 'profile' as const };
  let folders: string[] = [];
  try { folders = readdirSync(dataRoot, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => d.name).filter((n) => PROFILE_NAME.test(n)); } catch { /* no data root yet */ }
  const others = [...new Set([...known, ...folders])].filter((n) => n !== name);
  if (!others.length) return undefined;
  if (cfg.ns === 'none') return `DOP_STORE_CLUSTER_NS=none keeps the store cluster's names without a profile prefix, so it holds one profile only, and ${others[0]} is there: a new profile needs DOP_STORE_CLUSTER_NS=profile`;
  const mine = namespaceOf(join(dataRoot, name), cfg);
  const other = others.find((n) => namespaceOf(join(dataRoot, n), cfg) === mine);
  return other ? `name: ${name} would share the store cluster's namespace "${mine}" with the profile ${other}, and so its state: choose another name` : undefined;
}

export interface ProfileEntry {
  name: string;
  title: string;
  colour?: string;
  description?: string;
  created: number;
  by: string;
  /** The profile it was copied from, and what was copied. */
  from?: string;
  copied?: string[];
  /** The profile template it was made from, and what its packs did there. */
  template?: TemplateOutcome;
}

/** What the starter packs of a profile template did in the new profile, once it ran. */
export interface TemplateOutcome {
  id: string;
  title: string;
  counts: Record<ApplyResult['status'], number>;
  /** Items not made, with why. */
  failed: string[];
  error?: string;
}

/** The choices of "Start from a template" in a create request. */
export interface ProfileTemplateInput {
  id: string;
  rules?: string;
  /** A ModelConfig template, or "" for none. */
  model?: string;
  org?: boolean;
  inputs?: Record<string, unknown>;
  modelInputs?: Record<string, unknown>;
  orgInputs?: Record<string, unknown>;
}

interface TemplateChoice {
  t: ProfileTemplate;
  rules: string;
  model: string;
  org: string | undefined;
  inputs: Record<string, unknown>;
  modelInputs: Record<string, unknown>;
  orgInputs: Record<string, unknown>;
}

/** The next steps of a profile from a template: the connections its credentials and its model need. */
export interface ProfileNextStep { kind: 'connection' | 'model-env'; text: string; connection?: string; provider?: string; credential?: string }

export interface ProfileCounts {
  counts: Record<string, number>;
  /** `named`: the Credential that names a missing connection (its page says what to enter), shared = not of this profile only. */
  connections: { set: number; missing: string[]; named?: Record<string, { credential: string; shared: boolean }> };
  autonomy: string;
  lastActivity: number | null;
}

export interface ArchivedMark { at: number; by: string; why?: string; title?: string; colour?: string | null; snapshot?: ProfileCounts }

export type ProfileOp = 'create' | 'archive' | 'restore' | 'delete' | 'move';

/** How much a profile proposal gives: 'now' grants nothing (anyone signed in approves it, its author too), W1 does. */
export interface ProfileTier { tier: 'now' | 'W1'; why: string[] }

/**
 * The tier of a profile proposal, from what it asks for (judged again when it is approved). Only a new profile that
 * starts empty is 'now': its Workspace and the strictest Policy (dry-run, every write approved, four eyes), no
 * credential, no connection, no agent or tool server, nothing copied; the people of this profile sign in there as
 * they do here, so nobody gets anything new.
 */
export function profileTier(r: Pick<ProfileRequest, 'op' | 'input'>): ProfileTier {
  const i = r.input;
  if (r.op === 'create') {
    const copy = Array.isArray(i.copy) ? (i.copy as unknown[]).map(String) : [];
    if (i.template !== undefined) return { tier: 'W1', why: [`it starts from the template ${String((i.template as { id?: unknown }).id ?? '')}: its rules, model and starter pack`] };
    if (i.from !== undefined) return { tier: 'W1', why: [copy.length ? `it copies ${copy.join(', ')} from ${String(i.from)}` : `it takes the Workspace settings (egress, hours) of ${String(i.from)}`] };
    if (copy.length) return { tier: 'W1', why: [`it copies ${copy.join(', ')}`] };
    return { tier: 'now', why: ['it grants nothing: an empty profile, dry-run with the strictest rules, no credentials, no agents'] };
  }
  if (r.op === 'archive') return { tier: 'W1', why: ['it stops a profile: its loop and pollers'] };
  if (r.op === 'restore') return { tier: 'W1', why: ['it starts a profile again with its credentials and agents'] };
  if (r.op === 'delete') return { tier: 'W1', why: ['it deletes a profile (its data moves to the trash folder)'] };
  return { tier: 'W1', why: [`it moves ${String(i.kind)} ${String(i.name)} with what it may use to profile ${String(i.to)}`] };
}

export interface ProfileRequest {
  id: number;
  op: ProfileOp;
  /** The profile it was asked in: its W1 approvers decide. */
  profile: string;
  by: string;
  at: number;
  why: string;
  input: Record<string, unknown>;
  status: 'proposed' | 'approved' | 'rejected' | 'failed';
  decidedBy?: string;
  decidedAt?: number;
  comment?: string;
  error?: string;
  /** In plain words, for the list. */
  summary: string;
}

interface RegistryFile {
  version: 1;
  profiles: ProfileEntry[];
  archived: Record<string, ArchivedMark>;
  requests: ProfileRequest[];
  next: number;
}

/** The registry file: profiles made in the dashboard, archive marks of any profile, and the proposals about them. */
export class ProfileRegistry {
  constructor(readonly path: string) {}

  read(): RegistryFile {
    if (!existsSync(this.path)) return { version: 1, profiles: [], archived: {}, requests: [], next: 1 };
    const j = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<RegistryFile>;
    return { version: 1, profiles: j.profiles ?? [], archived: j.archived ?? {}, requests: j.requests ?? [], next: j.next ?? 1 };
  }

  /** Read, change, write: the file is replaced whole (a temp file renamed over it), 0600. */
  update<T>(fn: (f: RegistryFile) => T): T {
    const f = this.read();
    const out = fn(f);
    // decided proposals older than the newest 200 are dropped: the audit keeps them
    const open = f.requests.filter((r) => r.status === 'proposed');
    f.requests = [...open, ...f.requests.filter((r) => r.status !== 'proposed').slice(-200)].sort((a, b) => a.id - b.id);
    const tmp = `${this.path}.${process.pid}.tmp`;
    mkdirSync(join(this.path, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify(f, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    return out;
  }

  /** The profiles made here, without the archived ones unless asked. */
  names(o: { archived?: boolean } = {}): string[] {
    const f = this.read();
    return f.profiles.map((p) => p.name).filter((n) => o.archived || !f.archived[n]);
  }

  isArchived(name: string): boolean { return !!this.read().archived[name]; }
}

/** The registry of a data root. */
export function profileRegistry(dataRoot: string): ProfileRegistry {
  return new ProfileRegistry(join(dataRoot, 'profiles.json'));
}

/** One running profile, as serve opened it. */
export interface ProfileHandle {
  name: string;
  settings: Settings;
  store: StateStore;
  config: ConfigStoreApi;
  connections: ConnectionService;
}

/** What serve gives the profile manager: the running profiles, and starting and stopping one without a restart. */
export interface ProfileHost {
  dataRoot: string;
  /** The Workspaces of the resource folder. */
  folderNames(): string[];
  handles(): ProfileHandle[];
  /** Open the profile and start its loop, pollers and API part; `grantFrom`: sessions signed in there get it too. */
  start(name: string, grantFrom?: string): Promise<void>;
  /** Stop its loop and pollers and close its stores; its data stays. */
  stop(name: string): Promise<void>;
  /** The resource folder's root with these versions only (no folder files): checks a new profile's resources. */
  load(overrides: Override[]): Catalogue;
  /** Does this API token sign in to that profile (also one that does not run: its tokens file, or DOP_TOKEN)? */
  opens?(name: string, token: string): boolean;
  /**
   * The text of a sign-in file (api-tokens.json, api-users.json) of profile `from` for a new profile: only the entries
   * whose seal holds there, without their seals (owner 2026-12-31: each profile seals under its own key, so the new
   * profile seals them at its first start). Without it the file is copied as it is.
   */
  signinsFor?(from: string, file: string, text: string): string;
}

export interface Actor { name: string; roles: string[]; profile: string }

export interface ProfileInfo extends ProfileCounts {
  name: string;
  title: string;
  colour: string | null;
  description: string | null;
  origin: 'folder' | 'created';
  created: { at: number; by: string; from?: string } | null;
  archived: { at: number; by: string; why?: string } | null;
  running: boolean;
  /** Connections copied as placeholders that wait to be entered again. */
  placeholders: { name: string; provider: string; from: string }[];
  /** Made from a profile template: which, and what its packs did. */
  template: TemplateOutcome | null;
}

interface Placeholder { name: string; provider: string; public: Record<string, string>; from: string; at: number }

const doc = (e: Entry) => structuredClone(e.resource) as unknown as Record<string, unknown>;
const meta = (d: Record<string, unknown>) => d.metadata as { name: string; workspace?: string };

/** The strictest rules: plans only, every write approved, four eyes everywhere. */
export function strictPolicy(workspace: string, approversW1: string[]): Record<string, unknown> {
  const rule = { W0: 'approve', W1: 'approve', fourEyes: true };
  return {
    apiVersion: API_VERSION, kind: 'Policy', metadata: { name: 'default', workspace },
    spec: {
      autonomy: 'dry-run',
      environments: { dev: rule, staging: rule, prod: rule },
      approvers: { W1: approversW1.length ? approversW1 : ['platform-lead'] },
      never: ['delete account | project | cluster | database', 'disable audit logging or MFA', "change the bot's own permissions", 'force-push to a default branch'],
      budgets: { usdPerTask: 2, usdPerDay: 10 },
      wip: 1,
    },
  };
}

function placeholdersOf(config: ConfigStoreApi): Placeholder[] {
  try { return JSON.parse(config.meta('placeholders') ?? '[]') as Placeholder[]; } catch { return []; }
}

function addPlaceholders(config: ConfigStoreApi, add: Placeholder[]): void {
  const have = placeholdersOf(config);
  for (const p of add) if (!have.some((x) => x.name === p.name)) have.push(p);
  config.setMeta('placeholders', JSON.stringify(have));
}

/** Every credential name a resource names (spec.credential, spec.credentials, and the same deeper down). */
function credentialRefs(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) { for (const x of v) credentialRefs(x, out); return out; }
  if (!v || typeof v !== 'object') return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'credential' && typeof x === 'string') out.add(x);
    else if (k === 'credentials' && Array.isArray(x)) for (const c of x) { if (typeof c === 'string') out.add(c); }
    else credentialRefs(x, out);
  }
  return out;
}

export class ProfileManager {
  readonly registry: ProfileRegistry;
  private readonly now: () => number;
  private tc?: TemplateCatalogue;

  constructor(private readonly host: ProfileHost, opts: { now?: () => number; templates?: TemplateCatalogue } = {}) {
    this.registry = profileRegistry(host.dataRoot);
    this.now = opts.now ?? Date.now;
    this.tc = opts.templates;
  }

  /** The template catalogue (read at the first use). */
  private get catalogue(): TemplateCatalogue { return (this.tc ??= loadTemplates()); }

  get dataRoot(): string { return this.host.dataRoot; }

  /** Does this token sign in to a profile that does not run (archived)? */
  opens(name: string, token: string): boolean { return !this.handle(name) && this.names().includes(name) && !!this.host.opens?.(name, token); }

  private handle(name: string): ProfileHandle | undefined { return this.host.handles().find((h) => h.name === name); }
  private need(name: string): ProfileHandle {
    const h = this.handle(name);
    if (!h) throw new ProfileError(404, `profile ${name} is not running${this.registry.isArchived(name) ? ' (it is archived: restore it first)' : ''}`);
    return h;
  }

  /** Every profile of this server: running, made here, or archived (a folder profile this serve does not run is not one). */
  names(): string[] {
    const f = this.registry.read();
    return [...new Set([...this.host.handles().map((h) => h.name), ...f.profiles.map((p) => p.name), ...Object.keys(f.archived).filter((n) => this.host.folderNames().includes(n))])];
  }

  private workspaceSpec(h: ProfileHandle): Workspace['spec'] | undefined {
    return (h.settings.catalogue.find('Workspace', h.name)?.resource as Workspace | undefined)?.spec;
  }

  private policySpec(h: ProfileHandle): Policy['spec'] | undefined {
    const cat = h.settings.catalogue;
    return (cat.find('Policy', this.workspaceSpec(h)?.policy ?? 'default', h.name)?.resource as Policy | undefined)?.spec;
  }

  /** Counts per kind, connections set and missing, autonomy, last activity. */
  counts(h: ProfileHandle): ProfileCounts {
    const cat = h.settings.catalogue;
    const mine = cat.entries.filter((e) => e.resource && (!e.workspace || e.workspace === h.name));
    const counts: Record<string, number> = {};
    for (const k of COUNTED) counts[k] = mine.filter((e) => e.kind === k).length;
    const stored = new Set(h.connections.list().map((c) => c.name));
    const missing = new Set<string>();
    const named: Record<string, { credential: string; shared: boolean }> = {};
    for (const e of mine.filter((x) => x.kind === 'Credential')) {
      const s = (e.resource!.spec as { source?: { store?: string } }).source?.store;
      if (s && !stored.has(s)) { missing.add(s); named[s] ??= { credential: e.name, shared: !e.workspace }; }
    }
    for (const p of placeholdersOf(h.config)) if (!stored.has(p.name)) missing.add(p.name);
    return {
      counts, connections: { set: stored.size, missing: [...missing].sort(), named },
      autonomy: this.policySpec(h)?.autonomy ?? 'dry-run', lastActivity: h.store.lastActivity() ?? null,
    };
  }

  /** One profile for Settings → Profiles. */
  info(name: string): ProfileInfo | undefined {
    const f = this.registry.read();
    const entry = f.profiles.find((p) => p.name === name);
    const folder = this.host.folderNames().includes(name);
    const h = this.handle(name);
    const arch = f.archived[name];
    if (!h && !arch && !entry && !folder) return undefined;
    const s = h ? this.workspaceSpec(h) : undefined;
    const c: ProfileCounts = h ? this.counts(h) : arch?.snapshot ?? { counts: {}, connections: { set: 0, missing: [] }, autonomy: 'dry-run', lastActivity: null };
    return {
      name, title: s?.title ?? arch?.title ?? entry?.title ?? name, colour: s?.colour ?? arch?.colour ?? entry?.colour ?? null,
      description: s?.description ?? entry?.description ?? null, origin: folder ? 'folder' : 'created',
      created: !folder && entry ? { at: entry.created, by: entry.by, ...(entry.from ? { from: entry.from } : {}) } : null,
      archived: arch ? { at: arch.at, by: arch.by, ...(arch.why ? { why: arch.why } : {}) } : null,
      running: !!h, ...c,
      placeholders: h ? placeholdersOf(h.config).filter((p) => c.connections.missing.includes(p.name)).map((p) => ({ name: p.name, provider: p.provider, from: p.from })) : [],
      template: entry?.template ?? null,
    };
  }

  /** The proposals asked in one profile that wait (and the last decided ones, for the list). */
  requests(profile: string): ProfileRequest[] {
    return this.registry.read().requests.filter((r) => r.profile === profile && (r.status === 'proposed' || r.decidedAt! > this.now() - 86_400_000));
  }

  waiting(profile: string): number { return this.requests(profile).filter((r) => r.status === 'proposed').length; }

  /** The W1 approvers of a profile; nobody listed means anyone signed in there (never the author). */
  approvers(profile: string): string[] {
    const h = this.handle(profile);
    const pol = h ? this.policySpec(h) : undefined;
    return pol ? decideTier(pol, 'W1').approvers ?? pol.approvers?.W1 ?? [] : [];
  }

  // ---------------------------------------------------------------- proposals
  /**
   * Ask for a W1 profile change. `mayOpen` tells whether the person is signed in to another profile: a copy reads
   * the profile it copies from, so the person must be signed in there too.
   */
  propose(op: ProfileOp, input: Record<string, unknown>, actor: Actor, mayOpen: (name: string) => boolean, why?: string): { status: 'proposed'; id: number; approvers: string[]; tier: ProfileTier['tier']; because: string[] } {
    const summary = this.validate(op, input, actor, mayOpen);
    const reason = why?.trim() || summary;
    const id = this.registry.update((f) => {
      const same = f.requests.find((r) => r.status === 'proposed' && r.op === op && JSON.stringify(r.input) === JSON.stringify(input));
      if (same) throw new ProfileError(409, `the same change waits already (#${same.id})`);
      if (op === 'create' && f.requests.some((r) => r.status === 'proposed' && r.op === 'create' && r.input.name === input.name)) throw new ProfileError(409, `a profile ${String(input.name)} is proposed already`);
      const id = f.next++;
      f.requests.push({ id, op, profile: actor.profile, by: actor.name, at: this.now(), why: reason, input, status: 'proposed', summary });
      return id;
    });
    const t = profileTier({ op, input });
    this.need(actor.profile).store.audit({ actor: actor.name, kind: 'profile.proposed', data: { id, op, ...input, why: reason, tier: t.tier } });
    return { status: 'proposed', id, approvers: t.tier === 'now' ? [] : this.approvers(actor.profile), tier: t.tier, because: t.why };
  }

  /** What a proposal would do, checked now (and again when it is approved). */
  private validate(op: ProfileOp, input: Record<string, unknown>, actor: Actor, mayOpen: (name: string) => boolean): string {
    const name = String(input.name ?? '');
    if (op === 'create') {
      const bad = profileNameProblem(input.name);
      if (bad) throw new ProfileError(400, `name: ${bad}`);
      if (this.names().includes(name) || this.host.folderNames().includes(name)) throw new ProfileError(409, `there is a profile ${name} already${this.registry.isArchived(name) ? ' (archived)' : ''}`);
      if (profileDataExists(join(this.host.dataRoot, name))) throw new ProfileError(409, `the data folder of ${name} exists already: choose another name`);
      const clash = clusterNamespaceClash(this.host.dataRoot, name, [...this.names(), ...this.host.folderNames(), ...Object.keys(this.registry.read().archived)]);
      if (clash) throw new ProfileError(409, clash);
      if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 80) throw new ProfileError(400, 'title: a title is needed, at most 80 characters');
      if (input.colour !== undefined && (typeof input.colour !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(input.colour))) throw new ProfileError(400, 'colour: a colour like #3b5bdb');
      if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 300)) throw new ProfileError(400, 'description: at most 300 characters');
      const copy = (input.copy ?? []) as unknown[];
      if (!Array.isArray(copy) || copy.some((k) => !PROFILE_COPY_KINDS.includes(k as ProfileCopyKind))) throw new ProfileError(400, `copy: some of ${PROFILE_COPY_KINDS.join(', ')}`);
      if (input.template !== undefined) {
        if (input.from !== undefined || copy.length) throw new ProfileError(400, 'template: a profile starts from a template or from a copy, not both');
        const c = this.choice(input.template);
        this.newDocs(input, actor);
        const parts = [`rules ${this.title(c.rules)}`, c.model ? `model ${this.title(c.model)}` : 'no model', c.t.pack ? `pack ${this.packTitle(c.t.pack)}` : 'no pack', ...(c.org ? ['the org starter'] : [])];
        return `new profile ${name} (${String(input.title)}) from the template ${c.t.title}: ${parts.join(', ')}`;
      }
      if (input.from !== undefined) {
        const from = String(input.from);
        if (!this.handle(from)) throw new ProfileError(400, `from: no running profile ${from}`);
        if (!mayOpen(from)) throw new ProfileError(403, `you are not signed in to ${from}: sign in there to copy from it`);
        // the resources must load in the new profile as they are
        this.newDocs(input, actor);
        return `new profile ${name} (${String(input.title)}), copied from ${from}${copy.length ? `: ${copy.join(', ')}` : ': nothing'}`;
      }
      if (copy.length) throw new ProfileError(400, 'copy needs from: the profile to copy from');
      this.newDocs(input, actor);
      return `new profile ${name} (${String(input.title)}), empty`;
    }
    if (op === 'archive' || op === 'restore' || op === 'delete') {
      if (!this.names().includes(name)) throw new ProfileError(404, `no profile ${name}`);
      const archived = this.registry.isArchived(name);
      if (op === 'archive') {
        if (archived) throw new ProfileError(409, `${name} is archived already`);
        if (this.host.handles().filter((h) => h.name !== name).length < 1) throw new ProfileError(409, `${name} is the only running profile: make or restore another one first`);
        if (!mayOpen(name)) throw new ProfileError(403, `you are not signed in to ${name}`);
        return `archive profile ${name}: its loop and pollers stop, its data stays`;
      }
      if (!archived) throw new ProfileError(409, `${name} is not archived${op === 'delete' ? ': archive it first' : ''}`);
      if (op === 'restore') return `restore profile ${name}: its loop and pollers start again`;
      if (this.host.folderNames().includes(name)) throw new ProfileError(409, `${name} is a Workspace of the resource folder: remove it there first (its data stays archived here)`);
      if (input.confirm !== name) throw new ProfileError(400, `type the name ${name} to confirm`);
      return `delete profile ${name}: its data folder moves to the trash folder of the data root`;
    }
    if (op === 'move') {
      const { kind, to, from } = input as { kind: string; to: string; from: string };
      if (from !== actor.profile) throw new ProfileError(400, 'a move is asked in the profile it moves from');
      const t = this.handle(to);
      if (!t || to === from) throw new ProfileError(400, `to: another running profile, not ${to}`);
      if (!mayOpen(to)) throw new ProfileError(403, `you are not signed in to ${to}`);
      const { e } = this.transferDoc(input);
      if (kind === 'Workspace') throw new ProfileError(400, 'a Workspace is the profile itself: it is not moved');
      const c = t.settings.check({ doc: this.retarget(doc(e), from, to), shared: !e.workspace });
      if (!c.ok) throw new ProfileError(400, `in ${to}: ${[...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; ')}`);
      if (!c.isNew) throw new ProfileError(409, `${to} has a ${kind} ${String(input.name)} already`);
      return `move ${kind} ${String(input.name)} from ${from} to ${to}`;
    }
    throw new ProfileError(400, `unknown change ${String(op)}`);
  }

  /**
   * Approve a proposal. Its tier is judged now (profileTier): 'now' is approved by anyone signed in here, its author
   * too. W1 needs a second person who may approve W1, or, with `solo`, its author as the solo owner signed in with a
   * code who typed the name to confirm (the same rule as Settings proposals). With `anyone` (the two-person rule of
   * this profile is off and the actor is a person signed in with a code: the API checks both) any proposal, its
   * author's too, whoever the approvers are (two-person.ts). Seats never approve.
   */
  async approve(id: number, actor: Actor, comment?: string, solo?: SoloApproval, anyone?: boolean): Promise<{ status: 'approved'; op: ProfileOp; name?: string }> {
    refuseSeat(actor.name, `approve profile request #${id}`, actor.roles);
    const r = this.registry.read().requests.find((x) => x.id === id);
    if (!r || r.status !== 'proposed') throw new ProfileError(404, `no profile proposal #${id} waits`);
    if (r.profile !== actor.profile) throw new ProfileError(404, `#${id} was asked in profile ${r.profile}: decide it there`);
    const t = profileTier(r);
    const own = r.by === actor.name;
    const open = t.tier !== 'now' && !!anyone && !solo;
    if (open) return this.carry(r, actor, comment, { ...openAudit(own), tier: t.tier });
    if (t.tier !== 'now') {
      const approvers = this.approvers(r.profile);
      if (approvers.length && ![actor.name, ...actor.roles].some((x) => approvers.includes(x))) throw new ProfileError(403, `${actor.name} may not approve a W1 change (${approvers.join(', ')}): ${t.why.join('; ')}`);
      if (solo) {
        try { checkSolo(solo, actor.name, own, String(r.input.name ?? '')); } catch (e) { throw new ProfileError(403, (e as Error).message); }
      } else if (own) throw new ProfileError(403, `${actor.name} proposed #${id}: a second person approves it, because ${t.why.join('; ')}`);
    }
    return this.carry(r, actor, comment, own ? { self: true, tier: t.tier, ...(t.tier !== 'now' && solo ? { solo: true } : {}) } : { tier: t.tier });
  }

  reject(id: number, actor: Actor, comment?: string): void {
    refuseSeat(actor.name, `reject profile request #${id}`, actor.roles);
    this.registry.update((f) => {
      const r = f.requests.find((x) => x.id === id);
      if (!r || r.status !== 'proposed') throw new ProfileError(404, `no profile proposal #${id} waits`);
      if (r.profile !== actor.profile) throw new ProfileError(404, `#${id} was asked in profile ${r.profile}: decide it there`);
      Object.assign(r, { status: 'rejected', decidedBy: actor.name, decidedAt: this.now(), ...(comment ? { comment } : {}) });
    });
    this.handle(actor.profile)?.store.audit({ actor: actor.name, kind: 'profile.rejected', data: { id, ...(comment ? { comment } : {}) } });
  }

  private decided(r: ProfileRequest, actor: Actor, status: 'approved' | 'failed', comment?: string, error?: string): void {
    this.registry.update((f) => {
      const x = f.requests.find((y) => y.id === r.id);
      if (x) Object.assign(x, { status, decidedBy: actor.name, decidedAt: this.now(), ...(comment ? { comment } : {}), ...(error ? { error } : {}) });
    });
  }

  /** Do what an approved proposal says. A failure marks it failed with the reason; nothing half-made stays running. */
  private async carry(r: ProfileRequest, actor: Actor, comment?: string, how: Record<string, unknown> = {}): Promise<{ status: 'approved'; op: ProfileOp; name?: string }> {
    const audit = (kind: string, data: Record<string, unknown>) => this.handle(r.profile)?.store.audit({ actor: actor.name, kind, data: { id: r.id, proposedBy: r.by, ...data } });
    try {
      // checked again: things may have changed since it was proposed
      this.validate(r.op, r.input, { name: r.by, roles: [], profile: r.profile }, () => true);
      const name = String(r.input.name ?? '');
      switch (r.op) {
        case 'create': await this.create(r, actor); break;
        case 'archive': {
          const h = this.need(name);
          const s = this.workspaceSpec(h);
          const snapshot = this.counts(h);
          this.registry.update((f) => { f.archived[name] = { at: this.now(), by: actor.name, why: r.why, title: s?.title ?? name, colour: s?.colour ?? null, snapshot }; });
          h.store.audit({ actor: actor.name, kind: 'profile.archived', data: { id: r.id, proposedBy: r.by } });
          await this.host.stop(name);
          break;
        }
        case 'restore': {
          this.registry.update((f) => { delete f.archived[name]; });
          try { await this.host.start(name); } catch (e) {
            this.registry.update((f) => { f.archived[name] = { at: this.now(), by: actor.name, why: `restore failed: ${(e as Error).message}` }; });
            throw e;
          }
          this.handle(name)?.store.audit({ actor: actor.name, kind: 'profile.restored', data: { id: r.id, proposedBy: r.by } });
          break;
        }
        case 'delete': {
          const trash = join(this.host.dataRoot, '.trash');
          mkdirSync(trash, { recursive: true, mode: 0o700 });
          const stamp = new Date(this.now()).toISOString().slice(0, 19).replace(/[:T]/g, '-');
          let to = join(trash, `${stamp}-${name}`);
          for (let i = 2; existsSync(to); i++) to = join(trash, `${stamp}-${name}-${i}`);
          if (existsSync(join(this.host.dataRoot, name))) renameSync(join(this.host.dataRoot, name), to);
          this.registry.update((f) => { f.profiles = f.profiles.filter((p) => p.name !== name); delete f.archived[name]; });
          audit('profile.deleted', { name, trash: to.slice(this.host.dataRoot.length + 1), ...how });
          break;
        }
        case 'move': await this.move(r, actor); break;
      }
      if (r.op !== 'delete') audit('profile.approved', { op: r.op, name: name || undefined, ...how, ...(comment ? { comment } : {}) });
      this.decided(r, actor, 'approved', comment);
      return { status: 'approved', op: r.op, ...(name ? { name } : {}) };
    } catch (e) {
      const msg = (e as Error).message;
      this.decided(r, actor, 'failed', comment, msg);
      audit('profile.failed', { op: r.op, error: msg });
      throw e instanceof ProfileError ? e : new ProfileError(409, msg);
    }
  }

  // ---------------------------------------------------------------- making a profile
  /** The resources of a new profile: its Workspace, a Policy, and what it copies (never a secret). */
  private newDocs(input: Record<string, unknown>, actor: Actor): { docs: { doc: Record<string, unknown>; file?: string }[]; placeholders: Placeholder[]; copied: string[] } {
    const name = String(input.name);
    const from = input.from === undefined ? undefined : this.need(String(input.from));
    const copy = new Set((input.copy ?? []) as ProfileCopyKind[]);
    const out: { doc: Record<string, unknown>; file?: string }[] = [];
    const placeholders: Placeholder[] = [];
    const srcWs = from ? this.workspaceSpec(from) : undefined;
    const fromVersion = (e: Entry) => from?.config.current(e.kind, e.workspace, e.name)?.file;
    if (from) {
      const visible = from.settings.catalogue.entries.filter((e) => e.resource && e.kind !== 'Workspace' && (!e.workspace || e.workspace === from.name));
      const picked = visible.filter((e) => copy.has(e.kind as ProfileCopyKind));
      // credentials the copied resources name come along (their definitions only: the secret stays behind)
      const names = new Set<string>();
      for (const e of picked) for (const c of credentialRefs(e.resource!.spec)) names.add(c);
      for (const e of visible) if (e.kind === 'Credential' && names.has(e.name) && !picked.includes(e)) picked.push(e);
      for (const e of picked) out.push({ doc: this.retarget(doc(e), from.name, name), ...(fromVersion(e) ? { file: fromVersion(e)! } : {}) });
      // stored connections: their name, provider and public fields, to enter again
      const conns = from.connections.list();
      const wanted = new Set<string>(copy.has('Connection') ? conns.map((c) => c.name) : []);
      for (const e of picked.filter((x) => x.kind === 'Credential')) {
        const s = (e.resource!.spec as { source?: { store?: string } }).source?.store;
        if (s) wanted.add(s);
      }
      for (const c of conns.filter((x) => wanted.has(x.name))) placeholders.push({ name: c.name, provider: c.provider, public: c.public, from: from.name, at: this.now() });
    }
    // from a template: its rules as the Policy "default" and its model; the packs come once the profile runs
    let tplModel: string | undefined;
    if (input.template !== undefined) {
      const b = this.templateDocs(name, this.choice(input.template), actor);
      out.push(...b.docs.map((doc) => ({ doc })));
      tplModel = b.model;
    }
    const hasPolicy = out.some((d) => d.doc.kind === 'Policy');
    const policy = hasPolicy ? (srcWs?.policy ?? 'default') : 'default';
    if (!hasPolicy) out.push({ doc: strictPolicy(name, this.approvers(actor.profile)) });
    const models = new Set(out.filter((d) => d.doc.kind === 'ModelConfig').map((d) => meta(d.doc).name));
    const intakes = new Set(out.filter((d) => d.doc.kind === 'Intake').map((d) => meta(d.doc).name));
    const spec: Record<string, unknown> = {
      title: String(input.title).trim(),
      ...(input.colour ? { colour: input.colour } : {}),
      ...(input.description ? { description: String(input.description).trim() } : {}),
      keychainPrefix: `devops-operator/${name}/`,
      ...(tplModel ? { model: tplModel } : srcWs?.model && models.has(srcWs.model) ? { model: srcWs.model } : {}),
      ...(srcWs?.intake?.some((i) => intakes.has(i)) ? { intake: srcWs.intake.filter((i) => intakes.has(i)) } : {}),
      policy,
      ...(srcWs?.egress ? { egress: srcWs.egress } : {}),
      ...(srcWs?.hours ? { hours: srcWs.hours } : {}),
      ...(srcWs?.themes ? { themes: srcWs.themes } : {}),
    };
    out.unshift({ doc: { apiVersion: API_VERSION, kind: 'Workspace', metadata: { name }, spec } });
    const cat = this.host.load(out.map((d, i) => ({ kind: String(d.doc.kind), workspace: meta(d.doc).workspace, name: meta(d.doc).name, doc: d.doc, label: `new (${i + 1})`, ...(d.file ? { file: d.file } : {}) })));
    if (!cat.ok) throw new ProfileError(400, `the ${input.template !== undefined ? 'template' : 'copy'} would not load: ${cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors[0] ?? 'invalid'}`).join('; ')}${input.template !== undefined ? '' : '. Copy what it needs too (e.g. ToolServers with Agents)'}`);
    return { docs: out, placeholders, copied: [...copy] };
  }

  /** A resource of one profile as the other profile has it: its workspace renamed, shared stays shared. */
  private retarget(d: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
    const m = meta(d);
    if (m.workspace === from) d.metadata = { ...m, workspace: to };
    return d;
  }

  private async create(r: ProfileRequest, actor: Actor): Promise<void> {
    const name = String(r.input.name);
    const made = this.newDocs(r.input, { name: r.by, roles: [], profile: r.profile });
    const dir = join(this.host.dataRoot, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const config = openProfileConfig(this.host.dataRoot, name);
    try {
      config.batch(() => {
        for (const d of made.docs) {
          config.save({ kind: String(d.doc.kind), workspace: meta(d.doc).workspace ?? '', name: meta(d.doc).name, doc: d.doc, by: actor.name, why: r.input.from ? `copied from profile ${String(r.input.from)} (#${r.id})` : r.input.template ? `new profile from the template ${(r.input.template as ProfileTemplateInput).id} (#${r.id})` : `new profile (#${r.id})`, ...(d.file ? { file: d.file } : {}) });
        }
        config.setMeta('imported', JSON.stringify({ at: this.now(), from: `profile proposal #${r.id}`, count: made.docs.length }));
        // made here, not from the folder: the folder's resources are not "new in the folder" for it
        config.setMeta('profile', JSON.stringify({ at: this.now(), by: r.by, approvedBy: actor.name, request: r.id, ...(r.input.from ? { from: r.input.from } : {}) }));
        if (made.placeholders.length) addPlaceholders(config, made.placeholders);
      });
    } finally { config.close(); }
    const st = openProfileState(this.host.dataRoot, name);
    try { st.audit({ actor: actor.name, kind: 'profile.created', data: { id: r.id, proposedBy: r.by, in: r.profile, ...(r.input.from ? { from: r.input.from, copied: made.copied } : {}), placeholders: made.placeholders.map((p) => p.name) } }); } finally { st.close(); }
    // the people of the profile it was asked in sign in here too (their token hashes and code seeds, never a secret in clear)
    for (const f of ['api-tokens.json', 'api-users.json']) {
      // on disk, or in the profiles' records in the record mode (profile-files.ts)
      const text = profileFile(join(this.host.dataRoot, r.profile, f)).read();
      const to = profileFile(join(dir, f));
      if (text !== undefined && !to.exists()) to.write(this.host.signinsFor ? this.host.signinsFor(r.profile, f, text) : text);
    }
    this.registry.update((f) => {
      f.profiles.push({ name, title: String(r.input.title).trim(), ...(r.input.colour ? { colour: String(r.input.colour) } : {}), ...(r.input.description ? { description: String(r.input.description) } : {}), created: this.now(), by: r.by, ...(r.input.from ? { from: String(r.input.from), copied: made.copied } : {}) });
    });
    try { await this.host.start(name, r.profile); } catch (e) {
      // registered but not running: archived, so that it neither half-runs nor blocks the name silently
      this.registry.update((f) => { f.archived[name] = { at: this.now(), by: 'core', why: `could not start: ${(e as Error).message}`, title: String(r.input.title) }; });
      throw e;
    }
    if (r.input.template !== undefined) this.addPacks(name, r);
  }

  // ---------------------------------------------------------------- profile templates
  /** Settings → Profiles, "Start from a template": the profile templates, and what each may choose. */
  templateList() {
    const tc = this.catalogue;
    const tpl = (id: string) => tc.templates.find((t) => t.id === id);
    const pack = (id: string | undefined) => (id ? tc.packs.find((p) => p.id === id) : undefined);
    return {
      profiles: tc.profiles.map((p) => {
        const k = pack(p.pack);
        return { ...p, ...(k ? { packTitle: k.title, packDescription: k.description, packInputs: k.inputs, packSize: k.items.length } : {}) };
      }),
      rules: tc.profileChoices.rules.map((id) => ({ id, title: tpl(id)?.title ?? id, description: tpl(id)?.description ?? '' })),
      models: tc.profileChoices.models.map((id) => ({ id, title: tpl(id)?.title ?? id, description: tpl(id)?.description ?? '', inputs: (tpl(id)?.inputs ?? []).filter((i) => i.name !== 'name') })),
      org: tc.profileChoices.org ? (({ id, title, description, inputs }) => ({ id, title, description, inputs }))(pack(tc.profileChoices.org)!) : null,
      errors: tc.errors,
    };
  }

  private title(id: string): string { return this.catalogue.templates.find((t) => t.id === id)?.title ?? id; }
  private packTitle(id: string): string { return this.catalogue.packs.find((p) => p.id === id)?.title ?? id; }

  /** A create request's template choices, checked: known ids, allowed choices, inputs without problems. */
  private choice(raw: unknown, strict = true): TemplateChoice {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ProfileError(400, 'template: { id, rules, model, org, inputs }');
    const x = raw as ProfileTemplateInput;
    const tc = this.catalogue;
    const t = tc.profiles.find((p) => p.id === x.id);
    if (!t) throw new ProfileError(400, `template: no profile template ${String(x.id)}`);
    const rules = x.rules ?? t.rules;
    if (!tc.profileChoices.rules.includes(rules)) throw new ProfileError(400, `template.rules: one of ${tc.profileChoices.rules.join(', ')}`);
    const model = x.model ?? t.model;
    if (model !== '' && !tc.profileChoices.models.includes(model)) throw new ProfileError(400, `template.model: one of ${tc.profileChoices.models.join(', ')}, or "" for none`);
    const obj = (v: unknown, what: string) => {
      if (v === undefined) return {};
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ProfileError(400, `template.${what}: an object of inputs`);
      return v as Record<string, unknown>;
    };
    const inputs = obj(x.inputs, 'inputs');
    const modelInputs = obj(x.modelInputs, 'modelInputs');
    const orgInputs = obj(x.orgInputs, 'orgInputs');
    const org = (x.org ?? t.org) ? tc.profileChoices.org : undefined;
    if ((x.org ?? t.org) && !org) throw new ProfileError(400, 'template.org: this install has no org starter');
    const said = (what: string, p: Record<string, string>) => Object.entries(p).map(([k, v]) => `${what}.${k}: ${v}`);
    const problems: string[] = [];
    if (t.pack) problems.push(...said('template.inputs', packItems(tc.packs.find((p) => p.id === t.pack)!, inputs).problems));
    if (org) problems.push(...said('template.orgInputs', packItems(tc.packs.find((p) => p.id === org)!, orgInputs).problems));
    if (strict && problems.length) throw new ProfileError(400, problems.join('; '));
    return { t, rules, model, org, inputs, modelInputs, orgInputs };
  }

  /** The resources a template brings with the profile: its rules as Policy "default" and its model. */
  private templateDocs(name: string, c: TemplateChoice, actor: Actor): { docs: Record<string, unknown>[]; model?: string } {
    const tc = this.catalogue;
    const docs: Record<string, unknown>[] = [];
    const approvers = this.approvers(actor.profile);
    const rules = renderTemplate(tc.templates.find((t) => t.id === c.rules)!, { name: 'default', approvers: approvers.length ? approvers : ['platform-lead'] });
    if (Object.keys(rules.problems).length) throw new ProfileError(400, `template.rules: ${Object.values(rules.problems).join('; ')}`);
    docs.push({ ...rules.doc, metadata: { name: 'default', workspace: name } });
    let model: string | undefined;
    if (c.model) {
      const t = tc.templates.find((x) => x.id === c.model)!;
      const def = String(t.inputs.find((i) => i.name === 'name')?.default ?? 'model');
      const m = renderTemplate(t, { ...c.modelInputs, name: def });
      if (Object.keys(m.problems).length) throw new ProfileError(400, Object.entries(m.problems).map(([k, v]) => `template.modelInputs.${k}: ${v}`).join('; '));
      docs.push({ ...m.doc, metadata: { name: def, workspace: name } });
      model = def;
    }
    return { docs, ...(model ? { model } : {}) };
  }

  /** The starter packs of a template, added in the new profile by the person who asked: W1 items are proposed there. */
  private addPacks(name: string, r: ProfileRequest): void {
    const h = this.need(name);
    const c = this.choice(r.input.template);
    const t = new Templates({ settings: () => h.settings, catalogue: this.catalogue });
    const results: ApplyResult[] = [];
    let error: string | undefined;
    try {
      const why = `profile template ${c.t.id} (#${r.id})`;
      if (c.t.pack) results.push(...t.apply({ pack: c.t.pack, inputs: c.inputs }, r.by, why).results);
      if (c.org) results.push(...t.apply({ pack: c.org, inputs: c.orgInputs }, r.by, why).results);
    } catch (e) { error = (e as Error).message; }
    const counts = { saved: 0, proposed: 0, waiting: 0, skipped: 0, failed: 0 } as TemplateOutcome['counts'];
    for (const x of results) counts[x.status]++;
    const outcome: TemplateOutcome = { id: c.t.id, title: c.t.title, counts, failed: results.filter((x) => x.status === 'failed').map((x) => `${x.kind}/${x.name}: ${x.why ?? 'not made'}`), ...(error ? { error } : {}) };
    h.store.audit({ actor: r.by, kind: 'profile.template', data: { id: r.id, template: c.t.id, counts, ...(error ? { error } : {}), results: results.map((x) => ({ kind: x.kind, name: x.name, status: x.status, ...(x.proposal ? { proposal: x.proposal } : {}) })) } });
    this.registry.update((f) => { const p = f.profiles.find((x) => x.name === name); if (p) p.template = outcome; });
  }

  /**
   * What a profile template would make, before it is proposed: the profile's own resources, then each pack item as it
   * would go in the new profile (made, proposed there, waiting for a proposal, skipped), and the connections to add.
   * Checked in a profile that exists only in memory; nothing is written.
   */
  planTemplate(input: Record<string, unknown>, actor: Actor) {
    // the inputs' problems come back per input with the plan (the form marks them), not as an error
    const c = this.choice(input.template, false);
    const name = typeof input.name === 'string' && !profileNameProblem(input.name) ? input.name : 'new-profile';
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : name;
    const base = this.templateDocs(name, c, actor);
    const ws = { apiVersion: API_VERSION, kind: 'Workspace', metadata: { name }, spec: { title, keychainPrefix: `devops-operator/${name}/`, ...(base.model ? { model: base.model } : {}), policy: 'default' } };
    const docs = [ws, ...base.docs];
    const scratch = scratchProfile();
    const { config, store } = scratch;
    try {
      config.batch(() => {
        for (const d of docs) config.save({ kind: String(d.kind), workspace: meta(d).workspace ?? '', name: meta(d).name, doc: d, by: actor.name, why: 'plan' });
        config.setMeta('imported', JSON.stringify({ at: this.now(), from: 'plan', count: docs.length }));
        config.setMeta('profile', JSON.stringify({ at: this.now(), by: actor.name }));
      });
      const settings = new Settings({ config, store, workspace: name, load: (ov) => this.host.load(ov) });
      const bad = settings.catalogue.entries.filter((e) => e.errors.length && (!e.workspace || e.workspace === name)).map((e) => `${e.kind}/${e.name}: ${e.errors[0]}`);
      const t = new Templates({ settings: () => settings, catalogue: this.catalogue });
      const empty: Plan = { items: [], problems: {}, errors: [] };
      const pack = c.t.pack ? t.plan({ pack: c.t.pack, inputs: c.inputs }) : empty;
      // the org starter after the pack, as it is made
      const org = c.org ? t.plan({ pack: c.org, inputs: c.orgInputs }) : empty;
      const next: ProfileNextStep[] = [];
      for (const i of [...pack.items, ...org.items]) {
        if (i.kind !== 'Credential' || i.action === 'error') continue;
        const sp = (i.doc.spec ?? {}) as { type?: string; source?: { store?: string } };
        const store = sp.source?.store;
        const provider = PROVIDERS.find((p) => (p.types as string[]).includes(String(sp.type)))?.id;
        if (store) next.push({ kind: 'connection', credential: i.name, connection: store, ...(provider ? { provider } : {}), text: `Store the secret of credential ${i.name} as the connection ${store}${provider ? ` (${PROVIDERS.find((p) => p.id === provider)!.title})` : ''}.` });
      }
      const mdoc = base.docs.find((d) => d.kind === 'ModelConfig') as { spec: { route?: string; apiKeyRef?: { env?: string } } } | undefined;
      // every profile connects its own Claude (owner 2026-12-31): a profile without a ModelConfig signs in with its one Claude connection
      if (mdoc?.spec.route === 'subscription') next.push({ kind: 'connection', connection: 'claude', provider: 'claude', text: 'Connect Claude with a subscription token, so that the model can answer.' });
      else if (!mdoc) next.push({ kind: 'connection', connection: 'claude', provider: 'claude', text: 'Connect Claude in this profile (an API key or your subscription token): until then the model answers nothing here, and no other profile\'s Claude is used.' });
      if (mdoc?.spec.route === 'api') next.push({ kind: 'model-env', text: `Set ${mdoc.spec.apiKeyRef?.env ?? 'the API key variable'} in core's environment (it is never stored in a resource).` });
      const strip = (p: Plan) => ({ ...p, items: p.items.map(({ doc, ...rest }) => rest) });
      return {
        name, template: { id: c.t.id, title: c.t.title, rules: c.rules, model: c.model, pack: c.t.pack ?? null, org: c.org ?? null },
        profile: docs.map((d) => ({ kind: String(d.kind), name: meta(d).name, title: d.kind === 'Policy' ? this.title(c.rules) : d.kind === 'ModelConfig' ? this.title(c.model) : 'The profile', action: 'profile', why: ['made with the profile, once a second person approves it'] })),
        pack: strip(pack), org: strip(org), errors: [...bad, ...pack.errors, ...org.errors], next,
      };
    } finally { scratch.close(); }
  }

  // ---------------------------------------------------------------- editing
  /** Title, colour and description: a new Workspace version in the profile's own store, in force at once. */
  edit(name: string, patch: { title?: unknown; colour?: unknown; description?: unknown }, actor: Actor): ProfileInfo {
    const h = this.need(name);
    const e = h.settings.catalogue.find('Workspace', name);
    if (!e?.resource) throw new ProfileError(404, `profile ${name} has no Workspace`);
    const d = doc(e);
    const s = d.spec as Record<string, unknown>;
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string' || !patch.title.trim() || patch.title.length > 80) throw new ProfileError(400, 'title: a title is needed, at most 80 characters');
      s.title = patch.title.trim();
    }
    if (patch.colour !== undefined) {
      if (patch.colour === null || patch.colour === '') delete s.colour;
      else if (typeof patch.colour !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(patch.colour)) throw new ProfileError(400, 'colour: a colour like #3b5bdb');
      else s.colour = patch.colour;
    }
    if (patch.description !== undefined) {
      if (patch.description === null || patch.description === '') delete s.description;
      else if (typeof patch.description !== 'string' || patch.description.length > 300) throw new ProfileError(400, 'description: at most 300 characters');
      else s.description = patch.description.trim();
    }
    try { h.settings.save({ doc: d }, actor.name, 'title, colour or description in Settings → Workspace → Profiles'); } catch (x) {
      if (!/nothing changed/.test((x as Error).message)) throw new ProfileError(400, (x as Error).message);
    }
    this.registry.update((f) => {
      const p = f.profiles.find((x) => x.name === name);
      if (p) { p.title = String(s.title); if (s.colour) p.colour = String(s.colour); else delete p.colour; if (s.description) p.description = String(s.description); else delete p.description; }
    });
    return this.info(name)!;
  }

  // ---------------------------------------------------------------- copying and moving resources
  private transferDoc(input: Record<string, unknown>): { e: Entry; src: ProfileHandle } {
    const { kind, name, from } = input as { kind: string; name: string; from: string; workspace?: string };
    const src = this.need(from);
    const ws = input.shared ? undefined : from;
    const e = src.settings.catalogue.entries.find((x) => x.kind === kind && x.name === name && (x.workspace ?? '') === (ws ?? '') && x.resource);
    if (!e) throw new ProfileError(404, `no ${kind} ${name}${ws ? ` in ${from}` : ' (shared)'}`);
    return { e, src };
  }

  /**
   * Copy a resource into another profile: saved there by the same rules as any change there (a new Credential or an
   * Agent's grants wait for its W1 approvers). A Credential's stored connection comes as a placeholder to re-enter.
   */
  copy(input: { kind: string; name: string; shared?: boolean; to: string }, actor: Actor, why?: string) {
    const t = this.handle(input.to);
    if (!t || input.to === actor.profile) throw new ProfileError(400, `to: another running profile, not ${input.to}`);
    if (input.kind === 'Workspace') throw new ProfileError(400, 'a Workspace is the profile itself: make a new profile with "copy from" instead');
    const { e, src } = this.transferDoc({ ...input, from: actor.profile });
    const d = this.retarget(doc(e), src.name, t.name);
    const c = t.settings.check({ doc: d, shared: !e.workspace });
    if (!c.ok) throw new ProfileError(400, `in ${t.name}: ${[...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; ')}`);
    if (!c.isNew) throw new ProfileError(409, `${t.name} has a ${input.kind} ${input.name} already`);
    const r = t.settings.save({ doc: d, shared: !e.workspace }, actor.name, why?.trim() || `copied from profile ${src.name}`);
    const ph = this.placeholderFor(e, src);
    if (ph) addPlaceholders(t.config, [ph]);
    src.store.audit({ actor: actor.name, kind: 'profile.copied', data: { kind: input.kind, name: input.name, to: t.name, result: r.status } });
    return { ...r, to: t.name, ...(ph ? { placeholder: ph.name } : {}) };
  }

  private placeholderFor(e: Entry, src: ProfileHandle): Placeholder | undefined {
    if (e.kind !== 'Credential') return undefined;
    const s = (e.resource!.spec as { source?: { store?: string } }).source?.store;
    const c = s ? src.connections.list().find((x) => x.name === s) : undefined;
    return c ? { name: c.name, provider: c.provider, public: c.public, from: src.name, at: this.now() } : undefined;
  }

  private async move(r: ProfileRequest, actor: Actor): Promise<void> {
    const { kind, name, to } = r.input as { kind: string; name: string; to: string };
    const { e, src } = this.transferDoc(r.input);
    const t = this.need(to);
    const d = this.retarget(doc(e), src.name, t.name);
    const c = t.settings.check({ doc: d, shared: !e.workspace });
    if (!c.ok || !c.isNew) throw new ProfileError(409, `cannot move into ${to}: ${c.isNew ? [...c.errors, ...c.breaks].join('; ') : 'it has one already'}`);
    // the delete first: it is refused while other resources of this profile use it, and then nothing was written
    src.settings.remove(kind, name, e.workspace, actor.name, `moved to profile ${to} (#${r.id})`);
    t.settings.adopt({ doc: d, shared: !e.workspace }, actor.name, `moved from profile ${src.name} (#${r.id}, proposed by ${r.by})`);
    const ph = this.placeholderFor(e, src);
    if (ph) addPlaceholders(t.config, [ph]);
    t.store.audit({ actor: actor.name, kind: 'profile.moved-in', data: { id: r.id, kind, name, from: src.name } });
  }
}
