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
import type { Agent, Catalogue, Credential, Playbook } from '@devops-operator/resources';
import type { Lease, StateStore } from '@devops-operator/state';
import type { Redactor } from './redact.js';
import { diagnose } from './diagnose.js';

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

/** The last probe of each credential, from the audit (for Health and `devops-operator audit`). */
export function credentialHealth(store: StateStore, workspace: string): CredentialProbe[] {
  const last = new Map<string, CredentialProbe>();
  for (const r of store.auditRows(1, 1_000_000)) {
    const d = r.data as CredentialProbe & { workspace?: string };
    if (r.kind === 'cred.probe' && d.workspace === workspace) last.set(d.credential, d);
  }
  return [...last.values()].sort((a, b) => a.credential.localeCompare(b.credential));
}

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
  expiresAt: number;
  /** Non-secret data needed to revoke later (stored with the lease). */
  revoke?: unknown;
  /** Secret data needed to revoke (kept in memory only; lost on restart, then the credential just expires). */
  revokeSecret?: string;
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
  keyring: KeyringPort;
  minters: Minter[];
  redact: Redactor;
  now?: () => number;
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
    const pb = t.playbook ? this.spec<Playbook['spec']>('Playbook', t.playbook) : undefined;
    const agent = pb ? this.spec<Agent['spec']>('Agent', pb.spec.agent) : undefined;
    if (!agent?.spec.credentials?.includes(name)) this.refuse(taskKey, name, `not granted to the task's agent${pb ? ` ${pb.spec.agent}` : ''}`);
    if (cred.spec.mintTier === 'W1') {
      const plan = store.getPlan(taskKey);
      const a = plan ? store.getApproval(taskKey, step, plan.version) : undefined;
      if (a?.decision !== 'approved') this.refuse(taskKey, name, `minting needs step ${step} approved (mintTier W1)`);
    }
    return this.issue(taskKey, name, step, cred.spec, (dep) => this.mint(taskKey, dep, step));
  }

  /** Mint after the checks: the root through the keyring, the lease, the audit. */
  private async issue(taskKey: string, name: string, step: string, spec: Credential['spec'], dependency: (name: string) => Promise<Minted>): Promise<Minted> {
    const { store } = this.o;
    const ws = this.o.workspace;
    const cred = { spec };
    const minter = this.minters.get(cred.spec.type);
    if (!minter) throw new BrokerError('unsupported', `${cred.spec.type} credentials cannot be minted yet`);

    const source = cred.spec.source?.keychain;
    const ctx: MintContext = {
      task: taskKey, workspace: ws, name, spec: cred.spec, now: this.now,
      dependency: (dep: string) => {
        if (dep === name) throw new BrokerError('refused', `${name} cannot depend on itself`);
        return dependency(dep);
      },
      root: async () => {
        if (!source) throw new BrokerError('refused', `${name} has no keychain source`);
        try {
          const v = await this.o.keyring.get(ws, source, taskKey);
          this.o.redact.add(...secretParts(v));
          return v;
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
    store.audit({ task: taskKey, actor: 'broker', kind: 'cred.minted', data: { lease: lease.id, credential: name, type: cred.spec.type, step, expiresAt: m.expiresAt, env: Object.keys(m.env ?? {}), files: Object.keys(m.files ?? {}) } });
    return m;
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
        const item = cred?.spec.source?.keychain;
        const root = async () => {
          if (!item) throw new Error(`${l.credential} has no keychain source`);
          const v = await this.o.keyring.get(this.o.workspace, item, l.task);
          this.o.redact.add(...secretParts(v));
          return v;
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
        const source = cred.spec.source?.keychain;
        if (!source) return done({ ok: true, checked: 'none', note: 'nothing to check without a keychain source' });
        const v = await this.o.keyring.get(this.o.workspace, source, task);
        this.o.redact.add(...secretParts(v));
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

  /** Probe every credential of the workspace, one after another. */
  async probeAll(): Promise<CredentialProbe[]> {
    const names = this.o.catalogue.ofKind('Credential').filter((e) => e.workspace === this.o.workspace).map((e) => e.name);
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
