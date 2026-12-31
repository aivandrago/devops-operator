/**
 * The credential broker (SPEC §9.1.2, §9.1.3): mints short-lived credentials for one task from root secrets that the
 * host keyring bridge reads from the OS keychain.
 *
 * - A task can mint only its own workspace's credentials, and only those its agent is granted.
 * - `mintTier: W1` credentials need the current step approved.
 * - Root values live only in memory while minting and are never logged; every value is added to the redactor.
 * - Every mint is a lease in the state store (what is needed to revoke it, never a value), revoked when the task ends,
 *   on the kill switch, or after a restart.
 * - A locked keychain fails closed: the step waits.
 */
import { connect } from 'node:net';
import { fileSource, referenceSource, type Agent, type Catalogue, type Credential, type Playbook, type ToolServer } from '@devops-operator/resources';
import { describeSource } from './cli-creds.js';
import { grantRepositories, narrowRepositories } from './agent-tools.js';
import type { Lease, StateStore } from '@devops-operator/state';
import type { Redactor } from './redact.js';
import { diagnose } from './diagnose.js';
import { sameWorkspace } from './profile-rename.js';
import { auditKinds } from './audit-scan.js';

export type KeyringErrorCode = 'locked' | 'not-allowed' | 'not-found' | 'bad-request' | 'unavailable' | 'backend' | 'allow-file';

export class KeyringError extends Error {
  constructor(readonly code: KeyringErrorCode, message: string) {
    super(message);
    this.name = 'KeyringError';
  }
}

export interface KeyringPort {
  get(workspace: string, item: string, task: string): Promise<string>;
}

/** Talks to devops-operator-keyring over its unix socket, one JSON line per request. */
/**
 * The macOS Keychain stores one line through `security -i`, so `secret set` keeps a multi-line value (a private key)
 * there as "base64:" and its base64. Read back, it is the original text again.
 */
export const B64_PREFIX = 'base64:';
export function keychainValue(v: string): string {
  return v.startsWith(B64_PREFIX) ? Buffer.from(v.slice(B64_PREFIX.length), 'base64').toString('utf8') : v;
}

export class SocketKeyring implements KeyringPort {
  constructor(private readonly path: string, private readonly timeoutMs = 15_000) {}

  get(workspace: string, item: string, task: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const sock = connect(this.path);
      let buf = '';
      const done = (f: () => void) => { clearTimeout(timer); sock.destroy(); f(); };
      const timer = setTimeout(() => done(() => reject(new KeyringError('unavailable', 'the keyring bridge did not answer'))), this.timeoutMs);
      sock.on('error', (e) => done(() => reject(new KeyringError('unavailable', `the keyring bridge is not running (${(e as NodeJS.ErrnoException).code ?? e.message})`))));
      sock.on('connect', () => sock.write(JSON.stringify({ op: 'get', workspace, item, task }) + '\n'));
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        let r: { ok?: boolean; value?: string; error?: string };
        try { r = JSON.parse(buf.slice(0, nl)); } catch { return done(() => reject(new KeyringError('backend', 'bad answer from the keyring bridge'))); }
        if (r.ok && typeof r.value === 'string') return done(() => resolve(keychainValue(r.value!)));
        const code = (r.error ?? 'backend') as KeyringErrorCode;
        done(() => reject(new KeyringError(code, `keyring: ${workspace}/${item}: ${code}`)));
      });
    });
  }
}

/**
 * The pieces of a root secret that could show up on their own in an error or an output: the whole value, its lines,
 * the parts of `id:secret`, and the string values of a JSON object.
 */
export function secretParts(v: string): string[] {
  const out = new Set<string>([v, v.trim()]);
  for (const line of v.split(/\r?\n/)) {
    out.add(line.trim());
    for (const p of line.split(':')) out.add(p.trim());
  }
  try {
    const j = JSON.parse(v) as unknown;
    if (j && typeof j === 'object') for (const x of Object.values(j)) if (typeof x === 'string') out.add(x);
  } catch { /* not JSON */ }
  // short pieces (labels, "-----BEGIN") are not secrets and would redact ordinary words
  return [...out].filter((x) => x.length >= 12);
}

export interface CredentialProbe {
  credential: string;
  ok: boolean;
  /** mint: a session was minted and revoked; root: only the keychain item was read; none: nothing could be checked. */
  checked: 'mint' | 'root' | 'none';
  at: number;
  ms: number;
  expiresAt?: number;
  error?: string;
  code?: BrokerError['code'];
  cause?: string;
  fix?: string;
  note?: string;
}

/** The last probe of each credential, from the audit (for Health and `dop admin audit`); with exists, only credentials that still exist. */
export function credentialHealth(store: StateStore, workspace: string, exists?: (credential: string) => boolean): CredentialProbe[] {
  const last = new Map<string, CredentialProbe>();
  for (const r of auditKinds(store).of(['cred.probe'])) {
    const d = r.data as CredentialProbe & { workspace?: string };
    // a deleted credential keeps its old probes in the audit, but is no longer shown as failing
    if ( sameWorkspace(workspace, d.workspace) && (!exists || exists(d.credential))) last.set(d.credential, d);
  }
  return [...last.values()].sort((a, b) => a.credential.localeCompare(b.credential));
}

/** The probes of one credential, newest first (Connections → a system → Checks: its error history). */
export function credentialHistory(store: StateStore, workspace: string, credential: string, limit = 20): CredentialProbe[] {
  const out: CredentialProbe[] = [];
  for (const r of auditKinds(store).of(['cred.probe'])) {
    const d = r.data as CredentialProbe & { workspace?: string };
    if (d.credential === credential && sameWorkspace(workspace, d.workspace)) out.push(d);
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** Root secrets stored as connections in the workspace's store (connections.ts). */
export interface ConnectionSecrets { secret(name: string, type: Credential['spec']['type'], usedFor: string): string }

export class BrokerError extends Error {
  constructor(readonly code: 'refused' | 'locked' | 'unsupported' | 'unavailable', message: string) {
    super(message);
    this.name = 'BrokerError';
  }
}

/** What a worker gets: env vars and files, never the root secret. */
export interface Minted {
  env?: Record<string, string>;
  files?: Record<string, string>;
  /** Every secret value in env/files, so the redactor can strip them. */
  secrets: string[];
  /** Hosts the worker may reach through the egress proxy while it holds this credential (an in-cluster kubeconfig: the API server). */
  egress?: string[];
  expiresAt: number;
  /** Non-secret data needed to revoke later (stored with the lease). */
  revoke?: unknown;
  /** Secret data needed to revoke (kept in memory only; lost on restart, then the credential just expires). */
  revokeSecret?: string;
  /** The lease core recorded for it (set by the broker, not by a minter). */
  lease?: number;
}

export interface MintContext {
  task: string;
  workspace: string;
  name: string;
  spec: Credential['spec'];
  /** The root secret, read through the keyring when the minter asks for it. */
  root(): Promise<string>;
  now(): number;
  /** Mint another credential of the same task (a kubeconfig rides on an aws-sts or gcp session), with the same checks. */
  dependency(name: string): Promise<Minted>;
}

export interface Minter {
  type: Credential['spec']['type'];
  mint(ctx: MintContext): Promise<Minted>;
  /** `root` reads the credential's root secret again (some revocations need it, like the STS per-session deny). */
  revoke?(lease: Lease, secret: string | undefined, root: () => Promise<string>): Promise<string | void>;
}

export interface BrokerOptions {
  store: StateStore;
  catalogue: Catalogue;
  workspace: string;
  /** The OS keychain bridge; absent when none runs. */
  keyring?: KeyringPort;
  /** The stored connections of this workspace. */
  connections?: ConnectionSecrets;
  minters: Minter[];
  redact: Redactor;
  now?: () => number;
  /** The host helper (host-helper.ts): host-config credentials sent as a header to an mcp-http server. */
  hostHeader?: (ref: NonNullable<Credential['spec']['fromHostConfig']>) => Promise<string>;
  /** A Credential whose source names a sign-in of the person's machine (cli, git-credential, netrc): its value at use time. */
  sourceSecret?: (source: NonNullable<Credential['spec']['source']>, type: Credential['spec']['type']) => Promise<{ value: string; expiresAt?: number }>;
  /** A Credential whose source is an item of the encrypted credentials file (`{ file, item }`): its value while unlocked. */
  fileSecret?: (source: NonNullable<Credential['spec']['source']>) => Promise<{ value: string }>;
}

/** Credentials core may send as a header to an MCP server over HTTP: single static tokens. */
export const HEADER_TYPES: Credential['spec']['type'][] = ['github-token', 'linear-token', 'gitea-token', 'atlassian-token', 'jenkins-token', 'host-config'];

/** The Authorization header for a static token, from its root secret as connections.ts stores it. */
export function headerOf(type: Credential['spec']['type'], root: string): string {
  const json = (): Record<string, string> => { try { return JSON.parse(root) as Record<string, string>; } catch { return {}; } };
  switch (type) {
    case 'atlassian-token': return `Basic ${Buffer.from(root.trim()).toString('base64')}`; // email:token
    case 'gitea-token': { const t = json().token; if (!t) throw new BrokerError('refused', 'the gitea-token has no token'); return `Bearer ${t}`; }
    case 'jenkins-token': {
      const j = json();
      const user = j.user ?? j.username;
      if (user && j.token) return `Basic ${Buffer.from(`${user}:${j.token}`).toString('base64')}`;
      if (!j.token && root.trim().startsWith('{')) throw new BrokerError('refused', 'the jenkins-token has no token');
      return `Bearer ${j.token ?? root.trim()}`;
    }
    default: return `Bearer ${root.trim()}`;
  }
}

export class Broker {
  private readonly minters: Map<string, Minter>;
  private readonly secrets = new Map<number, string>();
  private readonly now: () => number;

  /** Settings saved a new catalogue: credentials are looked up in it from now on. */
  reload(catalogue: Catalogue): void {
    (this.o as { catalogue: Catalogue }).catalogue = catalogue;
  }

  constructor(private readonly o: BrokerOptions) {
    this.minters = new Map(o.minters.map((m) => [m.type, m]));
    this.now = o.now ?? Date.now;
  }

  private refuse(task: string, name: string, why: string): never {
    this.o.store.audit({ task, actor: 'broker', kind: 'cred.refused', data: { credential: name, why } });
    throw new BrokerError('refused', `${name}: ${why}`);
  }

  private spec<T>(kind: 'Playbook' | 'Agent' | 'Credential', name: string): { spec: T; workspace?: string } | undefined {
    const e = this.o.catalogue.find(kind, name, this.o.workspace);
    return e?.resource ? { spec: (e.resource as unknown as { spec: T }).spec, ...(e.workspace ? { workspace: e.workspace } : {}) } : undefined;
  }

  /** Mint a credential for a worker of the task. `step` is the plan step it is for. */
  async mint(taskKey: string, name: string, step: string): Promise<Minted> {
    const { store } = this.o;
    const t = store.getTask(taskKey);
    if (!t) throw new BrokerError('refused', `task ${taskKey} not found`);
    if (t.workspace !== this.o.workspace) this.refuse(taskKey, name, `task belongs to workspace ${t.workspace}, this broker serves ${this.o.workspace}`);
    const ws = this.o.workspace;
    const deny = store.isDenied([`task:${taskKey}`, `workspace:${ws}`]);
    if (deny) this.refuse(taskKey, name, `stopped: ${deny.reason}`);

    const cred = this.spec<Credential['spec']>('Credential', name);
    // a credential must belong to this workspace: a shared one would cross the line between jobs (§9.1.1)
    if (!cred || cred.workspace !== ws) this.refuse(taskKey, name, `no credential ${name} in workspace ${ws}`);
    if (cred.spec.heldBy === 'core') this.refuse(taskKey, name, 'held by core only: workers never get it');
    if (cred.spec.heldBy === 'link') this.refuse(taskKey, name, 'kept on the laptop of the task\'s person: its commands run there through their dop link, never with a copy here');
    const pb = t.playbook ? this.spec<Playbook['spec']>('Playbook', t.playbook) : undefined;
    const agent = pb ? this.spec<Agent['spec']>('Agent', pb.spec.agent) : undefined;
    if (!agent?.spec.credentials?.includes(name)) this.refuse(taskKey, name, `not granted to the task's agent${pb ? ` ${pb.spec.agent}` : ''}`);
    if (cred.spec.mintTier === 'W1') {
      const plan = store.getPlan(taskKey);
      const a = plan ? store.getApproval(taskKey, step, plan.version) : undefined;
      if (a?.decision !== 'approved') this.refuse(taskKey, name, `minting needs step ${step} approved (mintTier W1)`);
    }
    // only these repositories (Agent spec.tools[].repositories): the GitHub App token covers just them
    const servers = Object.fromEntries((agent.spec.tools ?? []).map((g) => [g.server, (this.o.catalogue.find('ToolServer', g.server, ws)?.resource as ToolServer | undefined)?.spec]));
    const only = cred.spec.type === 'github-app' ? grantRepositories(agent.spec, servers, name) : undefined;
    const spec = only ? { ...cred.spec, repositories: narrowRepositories(cred.spec.repositories, only) } : cred.spec;
    if (only && !spec.repositories?.length) this.refuse(taskKey, name, `none of the repositories the agent is narrowed to (${only.join(', ')}) is in the credential's`);
    return this.issue(taskKey, name, step, spec, (dep) => this.mint(taskKey, dep, step));
  }

  /**
   * Mint the credential of a step core runs itself (`runBy: core` with `run`, SPEC §8.2): the playbook's step must name
   * this credential, not the agent; for one command only, the caller revokes the lease after it (revokeLease).
   */
  async mintForCoreStep(taskKey: string, name: string, step: string): Promise<Minted> {
    const { store } = this.o;
    const t = store.getTask(taskKey);
    if (!t) throw new BrokerError('refused', `task ${taskKey} not found`);
    if (t.workspace !== this.o.workspace) this.refuse(taskKey, name, `task belongs to workspace ${t.workspace}, this broker serves ${this.o.workspace}`);
    const deny = store.isDenied([`task:${taskKey}`, `workspace:${this.o.workspace}`]);
    if (deny) this.refuse(taskKey, name, `stopped: ${deny.reason}`);
    const cred = this.spec<Credential['spec']>('Credential', name);
    if (!cred || cred.workspace !== this.o.workspace) this.refuse(taskKey, name, `no credential ${name} in workspace ${this.o.workspace}`);
    if (cred.spec.heldBy === 'core') this.refuse(taskKey, name, 'held by core only: workers never get it');
    if (cred.spec.heldBy === 'link') this.refuse(taskKey, name, 'kept on the laptop of the task\'s person: its commands run there through their dop link, never with a copy here');
    const pb = t.playbook ? this.spec<Playbook['spec']>('Playbook', t.playbook) : undefined;
    const s = pb?.spec.steps.find((x) => x.id === step);
    if (!s || s.runBy !== 'core' || !s.run || s.credential !== name) this.refuse(taskKey, name, `step ${step} of the task's playbook is not run by core with this credential`);
    if (s.tier === 'W1' || cred.spec.mintTier === 'W1') {
      const plan = store.getPlan(taskKey);
      const a = plan ? store.getApproval(taskKey, step, plan.version) : undefined;
      if (a?.decision !== 'approved') this.refuse(taskKey, name, `minting needs step ${step} approved`);
    }
    // a credential it is minted from (a role chained from another) belongs to the workspace too
    const dependency = (dep: string): Promise<Minted> => {
      const d = this.spec<Credential['spec']>('Credential', dep);
      if (!d || d.workspace !== this.o.workspace) this.refuse(taskKey, dep, `no credential ${dep} in workspace ${this.o.workspace}`);
      return this.issue(taskKey, dep, step, d.spec, dependency);
    };
    return this.issue(taskKey, name, step, cred.spec, dependency);
  }

  /** End one lease now (a credential core delivered for one command). Errors are recorded, never thrown. */
  async revokeLease(task: string, id: number, why: string): Promise<void> {
    const l = this.o.store.listLeases({ task, status: 'active' }).find((x) => x.id === id);
    if (l) await this.end(l, why);
  }

  /**
   * The Authorization header core itself sends to one tool server of the task's agent (an mcp-http ToolServer that
   * names a credential). The value never reaches a worker or the model; it is redacted from everything from now on.
   * Only a static token can be sent this way; `mintTier: W1` needs the step approved, like a mint.
   */
  async authorization(taskKey: string, name: string, step: string, server: string): Promise<string> {
    const { store } = this.o;
    const t = store.getTask(taskKey);
    if (!t) throw new BrokerError('refused', `task ${taskKey} not found`);
    if (t.workspace !== this.o.workspace) this.refuse(taskKey, name, `task belongs to workspace ${t.workspace}, this broker serves ${this.o.workspace}`);
    const deny = store.isDenied([`task:${taskKey}`, `workspace:${this.o.workspace}`]);
    if (deny) this.refuse(taskKey, name, `stopped: ${deny.reason}`);
    const cred = this.spec<Credential['spec']>('Credential', name);
    if (!cred || cred.workspace !== this.o.workspace) this.refuse(taskKey, name, `no credential ${name} in workspace ${this.o.workspace}`);
    if (!HEADER_TYPES.includes(cred.spec.type)) this.refuse(taskKey, name, `a ${cred.spec.type} credential cannot be sent to a tool server (one of ${HEADER_TYPES.join(', ')})`);
    const pb = t.playbook ? this.spec<Playbook['spec']>('Playbook', t.playbook) : undefined;
    const agent = pb ? this.spec<Agent['spec']>('Agent', pb.spec.agent) : undefined;
    if (!agent?.spec.tools?.some((x) => x.server === server)) this.refuse(taskKey, name, `tool server ${server} is not granted to the task's agent`);
    if (cred.spec.mintTier === 'W1') {
      const plan = store.getPlan(taskKey);
      const a = plan ? store.getApproval(taskKey, step, plan.version) : undefined;
      if (a?.decision !== 'approved') this.refuse(taskKey, name, `using it needs step ${step} approved (mintTier W1)`);
    }
    if (cred.spec.type === 'host-config') {
      // a reference to the person's own file (docs/discover.md): read now, through the host helper, for this call only
      if (!cred.spec.fromHostConfig || !this.o.hostHeader) this.refuse(taskKey, name, 'no host helper runs here for a host-config credential');
      let header: string;
      try { header = await this.o.hostHeader(cred.spec.fromHostConfig); } catch (e) {
        store.audit({ task: taskKey, actor: 'broker', kind: 'cred.failed', data: { credential: name, type: cred.spec.type, step, error: this.o.redact((e as Error).message) } });
        throw new BrokerError('unavailable', this.o.redact((e as Error).message));
      }
      this.o.redact.add(header, header.replace(/^\S+\s+/, ''));
      store.audit({ task: taskKey, actor: 'broker', kind: 'cred.used', data: { credential: name, type: cred.spec.type, step, by: 'core', for: `ToolServer ${server}` } });
      return header;
    }
    if (!cred.spec.source) this.refuse(taskKey, name, 'no source');
    let root: string;
    try {
      root = await this.root(cred.spec, taskKey);
    } catch (e) {
      store.audit({ task: taskKey, actor: 'broker', kind: 'cred.failed', data: { credential: name, type: cred.spec.type, step, error: this.o.redact((e as Error).message) } });
      if (e instanceof KeyringError && e.code === 'locked') throw new BrokerError('locked', 'the keychain is locked: the tool server waits until it is unlocked');
      throw e;
    }
    const header = headerOf(cred.spec.type, root);
    this.o.redact.add(header, header.replace(/^\S+\s+/, ''));
    store.audit({ task: taskKey, actor: 'broker', kind: 'cred.used', data: { credential: name, type: cred.spec.type, step, by: 'core', for: `ToolServer ${server}` } });
    return header;
  }

  /** Mint after the checks: the root through the keyring, the lease, the audit. */
  private async issue(taskKey: string, name: string, step: string, spec: Credential['spec'], dependency: (name: string) => Promise<Minted>): Promise<Minted> {
    const { store } = this.o;
    const ws = this.o.workspace;
    const cred = { spec };
    const minter = this.minters.get(cred.spec.type);
    if (!minter) throw new BrokerError('unsupported', `${cred.spec.type} credentials cannot be minted yet`);

    const ctx: MintContext = {
      task: taskKey, workspace: ws, name, spec: cred.spec, now: this.now,
      dependency: (dep: string) => {
        if (dep === name) throw new BrokerError('refused', `${name} cannot depend on itself`);
        return dependency(dep);
      },
      root: async () => {
        if (!cred.spec.source) throw new BrokerError('refused', `${name} has no source`);
        try {
          return await this.root(cred.spec, taskKey);
        } catch (e) {
          if (e instanceof KeyringError && e.code === 'locked') throw new BrokerError('locked', 'the keychain is locked: minting waits until it is unlocked');
          if (e instanceof KeyringError) throw new BrokerError(e.code === 'unavailable' ? 'unavailable' : 'refused', e.message);
          throw e;
        }
      },
    };
    let m: Minted;
    try {
      m = await minter.mint(ctx);
    } catch (e) {
      store.audit({ task: taskKey, actor: 'broker', kind: 'cred.failed', data: { credential: name, type: cred.spec.type, step, error: this.o.redact((e as Error).message) } });
      throw e;
    }
    this.o.redact.add(...m.secrets);
    const lease = store.addLease({ task: taskKey, workspace: ws, credential: name, type: cred.spec.type, expires: m.expiresAt, ...(m.revoke !== undefined ? { revoke: m.revoke } : {}) });
    if (m.revokeSecret) { this.secrets.set(lease.id, m.revokeSecret); this.o.redact.add(m.revokeSecret); }
    m.lease = lease.id;
    store.audit({ task: taskKey, actor: 'broker', kind: 'cred.minted', data: { lease: lease.id, credential: name, type: cred.spec.type, step, expiresAt: m.expiresAt, env: Object.keys(m.env ?? {}), files: Object.keys(m.files ?? {}) } });
    return m;
  }

  /** Read a credential's root secret from where its source says; every part of it is redacted from now on. */
  private async root(spec: Credential['spec'], task: string): Promise<string> {
    const { keychain, store } = spec.source ?? {};
    let v: string;
    if (fileSource(spec.source)) {
      // an item of the credentials file (creds-file-service.ts): in memory while a person has unlocked it
      if (!this.o.fileSecret) throw new BrokerError('unavailable', `no credentials file here: ${spec.source!.file} is not mounted into core (dop local up --creds-file)`);
      try { v = (await this.o.fileSecret(spec.source!)).value; } catch (e) { throw new BrokerError('unavailable', (e as Error).message); }
    } else if (referenceSource(spec.source)) {
      // a reference (docs/cli-credentials.md): the host helper asks the person's CLI now; nothing is kept
      if (!this.o.sourceSecret) throw new BrokerError('unavailable', `source not reachable here: ${describeSource(spec.source)} is a sign-in of the person's own machine and no host helper runs here (run dop there, or Store a copy)`);
      try { v = (await this.o.sourceSecret(spec.source!, spec.type)).value; } catch (e) { throw new BrokerError('unavailable', (e as Error).message); }
    } else if (store) {
      if (!this.o.connections) throw new BrokerError('unavailable', 'this install has no credential store');
      try { v = this.o.connections.secret(store, spec.type, task); } catch (e) { throw new BrokerError('unavailable', (e as Error).message); }
    } else if (keychain) {
      if (!this.o.keyring) throw new KeyringError('unavailable', 'no keyring bridge is running');
      v = await this.o.keyring.get(this.o.workspace, keychain, task);
    } else throw new BrokerError('refused', 'no source');
    this.o.redact.add(...secretParts(v));
    return v;
  }

  private async end(l: Lease, why: string): Promise<void> {
    const minter = this.minters.get(l.type);
    const secret = this.secrets.get(l.id);
    if (l.expires <= this.now()) {
      this.o.store.endLease(l.id, 'expired', why);
    } else if (!minter?.revoke) {
      this.o.store.endLease(l.id, 'expired', `${why}; ${l.type} cannot be revoked early, it expires at ${new Date(l.expires).toISOString()}`);
    } else {
      try {
        const cred = this.spec<Credential['spec']>('Credential', l.credential);
        const root = async () => {
          if (!cred?.spec.source) throw new Error(`${l.credential} has no source`);
          return this.root(cred.spec, l.task);
        };
        const note = await minter.revoke(l, secret, root);
        this.o.store.endLease(l.id, 'revoked', note ? `${why}; ${note}` : why);
      } catch (e) {
        this.o.store.endLease(l.id, 'revoke-failed', this.o.redact(`${why}; ${(e as Error).message}`));
      }
    }
    this.secrets.delete(l.id);
    const ended = this.o.store.listLeases({ task: l.task }).find((x) => x.id === l.id)!;
    this.o.store.audit({ task: l.task, actor: 'broker', kind: `cred.${ended.status}`, data: { lease: l.id, credential: l.credential, type: l.type, note: ended.note } });
  }

  // ---------------------------------------------------------------- health probes
  /**
   * Test-mint a credential, then revoke it at once: an expired SSO session or gcloud login, a revoked GitHub App key
   * or a missing keychain item shows up in Health before a task needs it (SPEC §9.1.3). The minted session never
   * leaves core. A credential minted only for approved W1 steps is checked for its root secret only.
   */
  async probe(name: string): Promise<CredentialProbe> {
    const started = this.now();
    const cred = this.spec<Credential['spec']>('Credential', name);
    const done = (p: Omit<CredentialProbe, 'credential' | 'at' | 'ms'>): CredentialProbe => {
      const r: CredentialProbe = { credential: name, at: started, ms: this.now() - started, ...p };
      this.o.store.audit({ actor: 'broker', kind: 'cred.probe', data: { ...r, workspace: this.o.workspace } });
      return r;
    };
    if (!cred || cred.workspace !== this.o.workspace) return done({ ok: false, checked: 'none', error: `no credential ${name} in workspace ${this.o.workspace}` });
    const task = `probe:${name}`;
    try {
      if (cred.spec.mintTier === 'W1' || !this.minters.get(cred.spec.type)) {
        if (!cred.spec.source) return done({ ok: true, checked: 'none', note: 'nothing to check without a source' });
        await this.root(cred.spec, task);
        return done({ ok: true, checked: 'root', note: cred.spec.mintTier === 'W1' ? 'minted only for an approved W1 step: root secret read, not minted' : `${cred.spec.type} cannot be minted yet: root secret read` });
      }
      const probeDep = async (dep: string): Promise<Minted> => {
        const d = this.spec<Credential['spec']>('Credential', dep);
        if (!d || d.workspace !== this.o.workspace) throw new BrokerError('refused', `no credential ${dep} in workspace ${this.o.workspace}`);
        return this.issue(task, dep, 'probe', d.spec, probeDep);
      };
      const m = await this.issue(task, name, 'probe', cred.spec, probeDep);
      return done({ ok: true, checked: 'mint', expiresAt: m.expiresAt });
    } catch (e) {
      const error = this.o.redact((e as Error).message);
      const diagnosis = diagnose(error);
      return done({ ok: false, checked: 'mint', error, ...(e instanceof BrokerError ? { code: e.code } : {}), ...(diagnosis ? { cause: diagnosis.cause, fix: diagnosis.fix } : {}) });
    } finally {
      await this.revokeTask(task, 'probe');
    }
  }

  /** Without a keyring bridge, a keychain credential (or one made from it) is not a failure to report every half hour. */
  private probeable(name: string, seen = new Set<string>()): boolean {
    const c = this.spec<Credential['spec']>('Credential', name)?.spec;
    if (!c || seen.has(name)) return true;
    seen.add(name);
    if (c.source?.keychain && !this.o.keyring) return false;
    return c.via ? this.probeable(c.via, seen) : true;
  }

  /** Probe every credential of the workspace, one after another. */
  async probeAll(): Promise<CredentialProbe[]> {
    const names = this.o.catalogue.ofKind('Credential').filter((e) => e.workspace === this.o.workspace && this.probeable(e.name)).map((e) => e.name);
    const out: CredentialProbe[] = [];
    for (const n of names) out.push(await this.probe(n));
    return out;
  }

  /** Revoke every active credential of a task (task end, Blocked, Failed). Errors are recorded, never thrown. */
  async revokeTask(task: string, why = 'task ended'): Promise<Lease[]> {
    for (const l of this.o.store.listLeases({ task, status: 'active' })) await this.end(l, why);
    return this.o.store.listLeases({ task });
  }

  /** Kill switch or startup: revoke everything still active in the workspace. */
  async revokeWorkspace(why: string): Promise<number> {
    const ls = this.o.store.listLeases({ workspace: this.o.workspace, status: 'active' });
    for (const l of ls) await this.end(l, why);
    return ls.length;
  }
}
