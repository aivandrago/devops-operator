/**
 * Connections → All sign-ins (SPEC §9.1.5): the credentials of this work profile, as core uses them and the dashboard
 * shows them. A value goes in and is never shown again; what comes out of here is names, public fields and test results.
 *
 * - Who stores, replaces or deletes a connection: the Policy's `approvers.connections`, else its W1 approvers (owner
 *   2026-12-31); only when the Policy names neither, any person signed in. An API token needs one of those roles
 *   itself (its name is not enough), and never acts when the Policy names nobody. Test is a read-only call: any person
 *   of the profile runs it; a token only with the role. Each is audited by name.
 * - A person's own sign-ins (My sign-ins, person-signins.ts) are never listed, tested, deleted or handed out from here.
 * - Core-held connections (Jira, Linear, Gitea, Claude) find their use by themselves when there is exactly one match.
 * - Agents never get one by being connected: that takes a `Credential` (W1) that names it and an Agent that is granted it.
 */
import type { Catalogue, Credential, Entry, Intake, ModelConfig, Workspace } from '@devops-operator/resources';
import { canonicalJson, type Connection, type ConnectionStore, type StateStore } from '@devops-operator/state';
import { secretParts, type ConnectionSecrets, type KeyringPort } from './broker.js';
import { PROVIDERS, claudeRoute, provider, splitFields, type ConnFetch, type CredentialType, type Provider } from './connections.js';
import { JiraClient, type FetchLike, type OncePort } from './jira.js';
import { LinearClient, linearTracker } from './linear.js';
import { GiteaIssues, giteaTracker, type GiteaHttp } from './gitea-intake.js';
import type { SlackLogin } from './slack-service.js';
import { makeRedactor, type Redactor } from './redact.js';
import { isPersonProvider } from './person-signins.js';
import { CLAUDE_CONNECT_LINK } from './model.js';
import { jiraTracker, type Tracker } from './tracker.js';
import { parseDuration } from './watches.js';
import type { DbLogin } from './db.js';
import { authorizedKeysLine, generateSshKey } from './ssh-keys.js';
import { isMonitoringProvider, monitoringServersOf, type MonLogin, type MonSource } from './monitoring.js';
import { appListed, githubAppReadToken, githubAvailable } from './github-kb.js';

type Fetchy = (url: string, init?: RequestInit) => Promise<Response>;

export interface ConnectionServiceOptions {
  connections: ConnectionStore;
  store: StateStore & OncePort;
  workspace: string;
  catalogue: () => Catalogue;
  /** Reads intake credentials that stay in the OS keychain. */
  keyring?: KeyringPort;
  fetch?: ConnFetch;
  redact?: Redactor;
  now?: () => number;
}

/** Whether this profile's model can sign in to Claude (Inbox → Needs you, the banners, Settings → AI → Models). */
export interface ClaudeStatus {
  /** connected: a sign-in is there (not yet refused); none: nothing to sign in with; refused: Claude Code refused it. */
  state: 'connected' | 'none' | 'refused';
  /** Where the sign-in comes from: the profile's own stored connection, or core's environment (an install of one person). */
  via: 'connection' | 'environment' | 'none';
  route: string;
  connection?: string;
  why?: string;
  at?: number;
  /** Where a person connects Claude for this profile. */
  link: string;
}

export interface ConnectionView extends Connection {
  title: string;
  usedBy: string[];
}

export class ConnectionService implements ConnectionSecrets {
  private readonly redact: Redactor;
  private readonly fetch: ConnFetch;
  private readonly now: () => number;
  private readonly reported = new Set<string>();

  constructor(private readonly o: ConnectionServiceOptions) {
    this.redact = o.redact ?? makeRedactor();
    this.fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.now = o.now ?? Date.now;
  }

  // ---------------------------------------------------------------- for the dashboard and the CLI
  providers(): Omit<Provider, 'check' | 'root' | 'test' | 'facts'>[] {
    return PROVIDERS.map(({ check: _c, root: _r, test: _t, facts: _f, ...p }) => p);
  }

  /** The store itself, for the Hyperhands link (hyperhands.ts): its row is kept apart from the connections people edit. */
  get rawStore(): ConnectionStore { return this.o.connections; }

  list(): ConnectionView[] {
    // a person's own sign-in (My sign-ins) is theirs alone: never listed, tested, deleted or used from here
    return this.o.connections.list().filter((c) => c.provider !== 'hyperhands' && c.provider !== 'import-staged' && !isPersonProvider(c.provider)).map((c) => ({ ...c, title: provider(c.provider)?.title ?? c.provider, usedBy: this.usedBy(c) }));
  }

  /**
   * The people who may change connections (connectionChangers): the Policy's `approvers.connections`, else its W1
   * approvers (names or roles); anyone signed in only when it names neither. `token`: the caller is an API token (or a
   * session opened with one): it needs one of the roles itself, and nothing is open to it.
   */
  private allow(by: string, roles: string[], o: CallerKind = {}): void {
    const allowed = connectionChangers(this.o.catalogue(), this.o.workspace);
    if (o.token) {
      if (!allowed.length || !roles.some((r) => allowed.includes(r))) {
        throw Object.assign(new Error(`the API token ${by} may not change connections: ${allowed.length ? `it needs the role ${allowed.join(' or ')}` : 'the Policy names no connections or W1 approvers, so only people may'}`), { code: 'forbidden' });
      }
      return;
    }
    if (allowed.length && ![by, ...roles].some((r) => allowed.includes(r))) {
      throw Object.assign(new Error(`${by} may not change connections (${allowed.join(', ')} may)`), { code: 'forbidden' });
    }
  }

  save(i: { name: string; provider: string; fields: Record<string, unknown> }, by: string, roles: string[] = [], o: CallerKind = {}): ConnectionView {
    this.allow(by, roles, o);
    const p = provider(i.provider);
    if (!p) throw new Error(`unknown provider "${i.provider}" (one of ${PROVIDERS.map((x) => x.id).join(', ')})`);
    const old = this.o.connections.get(i.name);
    if (old && old.provider !== p.id) throw new Error(`${i.name} is a ${provider(old.provider)?.title ?? old.provider} connection: choose another name`);
    const f = splitFields(p, i.fields);
    const c = this.o.connections.put({ name: i.name, provider: p.id, public: f.public, secret: f.secret, by });
    this.o.store.audit({ actor: by, kind: old ? 'connection.replaced' : 'connection.saved', data: { workspace: this.o.workspace, name: c.name, provider: c.provider, version: c.version, fields: p.fields.filter((x) => f.public[x.name] || f.secret[x.name]).map((x) => x.name) } });
    return this.view(c);
  }

  /** Throws unless this caller may change connections (approvers.connections, else W1; see allow). */
  mayChange(by: string, roles: string[] = [], o: CallerKind = {}): void { this.allow(by, roles, o); }

  /**
   * A new ed25519 key pair made in dop for an ssh connection: the private key goes into the encrypted store at once and
   * is never shown; what comes back is public (the key line, its fingerprint, the authorized_keys line).
   */
  sshKeygen(name: string, by: string, roles: string[] = [], egress?: string, o: CallerKind = {}): { name: string; connection: ConnectionView; publicKey: string; fingerprint: string; authorizedKeys: string; trustedCa: string } {
    this.allow(by, roles, o);
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new Error('the name is lower case letters, digits and dashes');
    const old = this.o.connections.get(name);
    if (old) throw new Error(`there is a connection ${name} already: choose another name, or delete it first`);
    const k = generateSshKey(`devops-operator-${this.o.workspace}-${name}`);
    const c = this.save({ name, provider: 'ssh', fields: { privateKey: k.privateKey } }, by, roles, o);
    this.o.store.audit({ actor: by, kind: 'connection.ssh-keygen', data: { workspace: this.o.workspace, name, fingerprint: k.fingerprint } });
    return { name, connection: c, publicKey: k.publicKey, fingerprint: k.fingerprint, authorizedKeys: authorizedKeysLine(k.publicKey, egress), trustedCa: k.publicKey };
  }

  /** The public side of a stored ssh connection: the key line, its fingerprint, the authorized_keys and TrustedUserCAKeys lines. */
  sshPublic(name: string, egress?: string): { name: string; publicKey: string; fingerprint: string; authorizedKeys: string; trustedCa: string } {
    const c = this.o.connections.get(name);
    if (!c || c.provider !== 'ssh') throw new Error(`no ssh connection ${name}`);
    const pub = c.public.publicKey;
    if (!pub) throw new Error(`${name} was stored before dop kept its public key: store it again`);
    return { name, publicKey: pub, fingerprint: c.public.fingerprint ?? '', authorizedKeys: authorizedKeysLine(pub, egress), trustedCa: pub };
  }

  remove(name: string, by: string, roles: string[] = [], o: CallerKind = {}): void {
    this.allow(by, roles, o);
    const c = this.o.connections.get(name);
    if (!c) throw new Error(`no connection "${name}"`);
    if (c.provider === 'hyperhands') throw new Error('the Hyperhands service is disconnected on its own page (Connections → All sign-ins → Hyperhands service)');
    if (isPersonProvider(c.provider)) throw new Error(`no connection "${name}"`);
    const creds = this.credentialsOf(name);
    if (creds.length) throw new Error(`${name} is used by ${creds.map((x) => `Credential ${x}`).join(', ')}: delete or change that first`);
    this.o.connections.remove(name);
    this.o.store.audit({ actor: by, kind: 'connection.deleted', data: { workspace: this.o.workspace, name, provider: c.provider } });
  }

  /** One read-only call to the service with the stored credential: any person of the profile; an API token with the role. */
  async test(name: string, by: string, roles: string[] = [], o: CallerKind = {}): Promise<{ ok: boolean; note: string }> {
    if (o.token) this.allow(by, roles, o);
    return this.check(name, by);
  }

  /**
   * The same call without the approvers check: for `doctor --online` on the machine that holds the store key (whoever
   * runs it can read the connections anyway). Recorded and audited like a test from Settings.
   */
  async check(name: string, by: string): Promise<{ ok: boolean; note: string }> {
    if (isPersonProvider(this.o.connections.get(name)?.provider ?? '')) throw new Error(`no connection "${name}"`);
    const c = this.o.connections.open(name);
    const p = provider(c.provider)!;
    for (const v of Object.values(c.secret)) this.redact.add(...secretParts(v));
    let r: { ok: boolean; note: string };
    const repositories = this.repositoriesOf(name);
    try { r = { ok: true, note: this.redact(await p.test({ ...c.public, ...c.secret }, this.fetch, this.now, repositories.length ? { repositories } : undefined)) }; } catch (e) { r = { ok: false, note: this.redact((e as Error).message) }; }
    this.o.connections.recordTest(name, c.version, r.ok, r.note);
    this.o.store.audit({ actor: by, kind: 'connection.tested', data: { workspace: this.o.workspace, name, provider: c.provider, ok: r.ok, note: r.note } });
    return r;
  }

  has(name: string): boolean { return !!this.o.connections.get(name); }

  private view(c: Connection): ConnectionView { return { ...c, title: provider(c.provider)?.title ?? c.provider, usedBy: this.usedBy(c) }; }

  private entries(kind: 'Credential' | 'Intake'): Entry[] {
    const listed = (this.o.catalogue().find('Workspace', this.o.workspace)?.resource as Workspace | undefined)?.spec.intake ?? [];
    // a shared intake is this workspace's only when it lists it: two jobs never read one queue by accident
    return this.o.catalogue().ofKind(kind).filter((e) => e.resource && (e.workspace === this.o.workspace || (!e.workspace && (kind !== 'Intake' || listed.includes(e.name) || (!!e.via && listed.includes(e.via))))));
  }

  private credentialsOf(connection: string): string[] {
    return this.entries('Credential').filter((e) => (e.resource as Credential).spec.source?.store === connection).map((e) => e.name);
  }

  /** The repositories the Credentials and Intakes on this connection name, in that order (wildcards left out). */
  private repositoriesOf(connection: string): string[] {
    const out: string[] = [];
    for (const e of this.entries('Credential')) {
      const c = (e.resource as Credential).spec;
      if (c.source?.store === connection) out.push(...(c.repositories ?? []).filter((r) => !r.includes('*')));
    }
    for (const e of this.entries('Intake')) {
      const s = (e.resource as Intake).spec;
      const at = this.intakeConnection(e);
      if ('store' in at && at.store === connection && s.repository) out.push(s.repository);
    }
    return [...new Set(out)];
  }

  private usedBy(c: Connection): string[] {
    const out = this.credentialsOf(c.name).map((x) => `Credential ${x}`);
    for (const e of this.entries('Intake')) {
      const at = this.intakeConnection(e);
      if ('store' in at && at.store === c.name) out.push(`Intake ${e.name}`);
    }
    if (this.claudeConnection() === c.name) out.push('the model');
    if (isMonitoringProvider(c.provider)) out.push(...monitoringServersOf(this.o.catalogue(), this.o.workspace, c.name).map((x) => `ToolServer ${x}`));
    return out;
  }

  // ---------------------------------------------------------------- for core
  /** The root secret of a connection for a credential of this type. */
  secret(name: string, type: CredentialType, usedFor: string): string {
    // a person's own sign-in (jira-user, slack-user, any later person kind) never becomes a Credential: refused by name,
    // before anything is decrypted, not by the accident that the provider table gives those kinds no credential type
    const row = this.o.connections.get(name);
    if (row && (isPersonProvider(row.provider) || row.provider === 'import-staged')) {
      this.o.store.audit({ actor: 'core', kind: 'connection.refused', data: { workspace: this.o.workspace, name, provider: row.provider, for: usedFor, why: 'not a shared connection' } });
      throw Object.assign(new Error(`connection ${name} is not a shared connection: a person's own sign-in or a row dop keeps for itself never becomes a Credential`), { code: 'forbidden' });
    }
    const c = this.o.connections.open(name);
    const p = provider(c.provider);
    if (!p?.types.includes(type)) throw new Error(`connection ${name} is ${p?.title ?? c.provider}: a ${type} credential cannot use it`);
    const v = p.root({ ...c.public, ...c.secret });
    this.redact.add(...secretParts(v), ...Object.values(c.secret).flatMap(secretParts));
    // once per use and version: a poll every minute must not fill the audit
    const mark = `${name}\n${c.version}\n${usedFor}`;
    if (!this.reported.has(mark)) {
      this.reported.add(mark);
      this.o.store.audit({ ...(this.o.store.getTask(usedFor) ? { task: usedFor } : {}), actor: 'core', kind: 'connection.used', data: { workspace: this.o.workspace, name, version: c.version, for: usedFor } });
    }
    return v;
  }

  /** Where an intake's credential is: its own `credential`, else the one matching connection of this workspace. */
  private intakeConnection(e: Entry): { store: string } | { keychain: string } | { missing: string } {
    const s = (e.resource as Intake).spec;
    const want = s.type;
    if (s.credential) {
      const src = (this.o.catalogue().find('Credential', s.credential, this.o.workspace)?.resource as Credential | undefined)?.spec.source;
      if (src?.keychain) return { keychain: src.keychain };
      if (!src?.store) return { missing: `Credential ${s.credential} has no source` };
      const c = this.o.connections.get(src.store);
      if (!c) return { missing: `connection ${src.store} is not stored yet` };
      // the token of one site is never sent to another
      if (want === 'jira' && c.public.site !== s.site?.replace(/\/$/, '')) return { missing: `connection ${src.store} is for ${c.public.site ?? 'another service'}, not ${s.site}` };
      return { store: src.store };
    }
    const hits = this.o.connections.list().filter((c) => c.provider === want && (want !== 'jira' || c.public.site === s.site?.replace(/\/$/, '')));
    if (hits.length === 1) return { store: hits[0]!.name };
    return { missing: hits.length ? `${hits.length} ${want} connections fit: name one in spec.credential` : `no ${want} connection${want === 'jira' ? ` for ${s.site}` : ''}` };
  }

  /** What each ticket intake signs in with, for the start banner and doctor. */
  intakes(): { name: string; type: string; connected: boolean; note: string }[] {
    return this.entries('Intake').map((e) => {
      const at = this.intakeConnection(e);
      return { name: e.name, type: (e.resource as Intake).spec.type, connected: !('missing' in at), note: 'store' in at ? `connection ${at.store}` : 'keychain' in at ? `keychain item ${at.keychain}` : at.missing };
    });
  }

  /** The Slack intakes of this workspace, with the tokens of the connection each one uses. */
  slacks(): SlackLogin[] {
    return this.entries('Intake').filter((e) => (e.resource as Intake).spec.type === 'slack').map((e) => {
      const at = this.intakeConnection(e);
      return {
        name: e.name, spec: (e.resource as Intake).spec,
        version: canonicalJson({ at, spec: (e.resource as Intake).spec, v: 'store' in at ? this.o.connections.get(at.store)?.version ?? 0 : 0 }),
        enabled: () => {
          const now = this.entries('Intake').find((x) => x.name === e.name && x.workspace === e.workspace);
          return !!now && !this.o.catalogue().isOff(now) && 'store' in this.intakeConnection(now);
        },
        off: () => {
          const now = this.entries('Intake').find((x) => x.name === e.name && x.workspace === e.workspace);
          if (!now || this.o.catalogue().isOff(now)) return 'switched off in Settings';
          const at = this.intakeConnection(now);
          return 'missing' in at ? at.missing : 'store' in at ? undefined : 'a Slack intake needs a stored connection: it has two tokens';
        },
        settings: `#config/Intake/${encodeURIComponent(e.name)}${e.workspace ? '' : '/shared'}`,
        tokens: async () => {
          if (!('store' in at)) throw new Error('missing' in at ? at.missing : 'a Slack intake needs a stored connection: it has two tokens');
          return JSON.parse(this.secret(at.store, 'slack-bot', `intake ${e.name}`)) as { botToken: string; appToken: string };
        },
      };
    });
  }

  /** The trackers of this workspace now: an intake without a connection is not polled, and starts when it gets one. */
  trackers(fetchLike?: FetchLike): Tracker[] {
    const out: Tracker[] = [];
    for (const e of this.entries('Intake')) {
      const s = (e.resource as Intake).spec;
      // a github intake reads knowledge bases only (knowledge-repos.ts), never tickets
      if (s.type === 'slack' || s.type === 'github') continue;
      const auth = this.intakeAuth(e);
      // why it is not polled now, for the Pollers page
      const off = (): string | undefined => {
        const now = this.entries('Intake').find((x) => x.name === e.name && x.workspace === e.workspace) ?? e;
        if (this.o.catalogue().isOff(now)) return 'switched off in Settings';
        const at = this.intakeConnection(now);
        if ('missing' in at) return at.missing;
        if ('keychain' in at && !this.o.keyring) return 'its token is in a keychain and no keyring bridge is running';
        return undefined;
      };
      const common = {
        source: `${s.type}:${e.name}`, once: this.o.store,
        ...(s.doneStatus ? { doneStatus: s.doneStatus } : {}), ...(s.pollEvery ? { everyMs: parseDuration(s.pollEvery) } : {}),
        enabled: () => off() === undefined,
        off,
        settings: `#config/Intake/${encodeURIComponent(e.via ?? e.name)}${e.workspace ? '' : '/shared'}`,
        ...(e.via ? { via: e.via } : {}),
      };
      const t = intakeTracker(s, auth, common, fetchLike);
      // a poller pod (DOP_POLLERS=external) gets the spec and the secret of this intake only, when core hands it over
      t.remote = async () => ({ intake: e.name, spec: { ...s } as Record<string, unknown>, auth: await auth() });
      out.push(t);
    }
    return out;
  }

  private model(): ModelConfig['spec'] | undefined {
    const cat = this.o.catalogue();
    const ws = cat.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    return (cat.find('ModelConfig', ws?.spec.model ?? '', this.o.workspace)?.resource as ModelConfig | undefined)?.spec;
  }

  /**
   * The stored Claude connection the model of this profile signs in with. A profile without a ModelConfig (an empty new
   * profile) uses its one Claude connection, of either route: connecting Claude is all such a profile needs.
   */
  private claudeConnection(): string | undefined {
    const m = this.model();
    const claude = this.o.connections.list().filter((c) => c.provider === 'claude');
    if (!m) return claude.length === 1 ? claude[0]!.name : undefined;
    if (m.route !== 'api' && m.route !== 'subscription') return undefined;
    if (m.credential) return (this.o.catalogue().find('Credential', m.credential, this.o.workspace)?.resource as Credential | undefined)?.spec.source?.store;
    const hits = claude.filter((c) => c.public.route === m.route);
    return hits.length === 1 ? hits[0]!.name : undefined;
  }

  /** The last sign-in problem Claude Code reported in this profile, until a call answers or the connection changes. */
  private claudeRefused?: { at: number; reason: 'missing' | 'refused'; why: string; connection?: string; version?: number };

  /** When a Claude call of this profile last answered without its own connection (a sign-in core cannot see works). */
  private claudeOkAt?: number;

  /** Claude Code said it has no sign-in or refused this profile's (undefined: a call answered). For claudeStatus. */
  noteClaudeSignIn(e: { reason: 'missing' | 'refused'; message: string } | undefined): void {
    // an answer without a connection of this profile: a sign-in core cannot see works (a local Claude Code login)
    if (!e) { this.claudeRefused = undefined; this.claudeOkAt = this.claudeConnection() ? undefined : this.now(); return; }
    const name = this.claudeConnection();
    const c = name ? this.o.connections.get(name) : undefined;
    this.claudeRefused = { at: this.now(), reason: e.reason, why: e.message, ...(c ? { connection: c.name, version: c.version } : {}) };
  }

  /**
   * Whether the model of this profile can sign in to Claude, without a call: its own stored connection, credentials in
   * core's environment (an install of one person: dop local up), or neither. A sign-in Claude Code refused since the
   * connection last changed is `refused`. Every profile connects its own Claude: one profile's connection is never
   * another's (owner 2026-12-31).
   */
  claudeStatus(env: NodeJS.ProcessEnv = process.env): ClaudeStatus {
    let name: string | undefined;
    let problem: string | undefined;
    try { name = this.claudeConnection(); if (name && this.has(name)) this.claudeEnv(); } catch (e) { problem = (e as Error).message; }
    const c = name && this.has(name) ? this.o.connections.get(name) : undefined;
    const m = this.model();
    const route = m?.route ?? (c ? (c.public.route as 'subscription' | 'api' | undefined) : undefined) ?? 'subscription';
    const envRoute = route === 'api' ? !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) : route === 'subscription' ? !!env.CLAUDE_CODE_OAUTH_TOKEN : route === 'bedrock' ? !!env.CLAUDE_CODE_USE_BEDROCK : !!env.CLAUDE_CODE_USE_VERTEX;
    const via: ClaudeStatus['via'] = c ? 'connection' : envRoute || route === 'bedrock' || route === 'vertex' || this.claudeOkAt ? 'environment' : 'none';
    const r = this.claudeRefused;
    // a refusal counts until the connection it was about changes (a new token is a new version)
    const stillRefused = r && (!c || (r.connection === c.name && r.version === c.version));
    const link = CLAUDE_CONNECT_LINK;
    if (problem) return { state: 'refused', via, route, ...(c ? { connection: c.name } : {}), why: problem, link };
    if (stillRefused) return { state: r.reason === 'missing' && via === 'none' ? 'none' : 'refused', via, route, ...(c ? { connection: c.name } : {}), why: r.why, at: r.at, link };
    if (via === 'none') return { state: 'none', via, route, why: 'Claude is not connected in this profile', link };
    return { state: 'connected', via, route, ...(c ? { connection: c.name } : {}), link };
  }

  /** A static credential of this workspace for another agent (ToolServer `credential` and `deliver`), with its version. */
  forAgent(credential: string, usedFor: string): { value: string; version: number } {
    const c = this.entries('Credential').find((e) => e.name === credential && e.workspace === this.o.workspace)?.resource as Credential | undefined;
    const name = c?.spec.source?.store;
    if (!c || !name) throw new Error(`${credential}: no credential with a stored connection in workspace ${this.o.workspace}`);
    const at = this.o.connections.get(name);
    if (!at) throw new Error(`${credential}: there is no connection ${name} yet`);
    const value = this.secret(name, c.spec.type, usedFor);
    if (c.spec.type === 'anthropic-api' && claudeRoute(value) === 'subscription') throw new Error(`${name} is a subscription token: another agent needs an API key (sk-ant-api…)`);
    return { value, version: at.version };
  }

  /** The sign-in of a ticket intake, read anew for every call: its stored connection, or its keychain item. */
  private intakeAuth(e: Entry): () => Promise<string> {
    const s = (e.resource as Intake).spec;
    return async () => {
      const at = this.intakeConnection(e);
      if ('missing' in at) throw new Error(at.missing);
      const type = s.type === 'jira' ? 'atlassian-token' : s.type === 'gitea' ? 'gitea-token' : 'linear-token';
      if ('store' in at) return this.secret(at.store, type, `intake ${e.name}`);
      if (!this.o.keyring) throw new Error('no keyring bridge is running');
      const v = await this.o.keyring.get(this.o.workspace, at.keychain, `intake-${e.name}`);
      this.redact.add(...secretParts(v));
      return v;
    };
  }

  /**
   * The Gitea repositories this profile may file issues in (an issue made from the chat): the repository of each gitea
   * intake (with the labels it takes), then those its gitea-token credentials list. `owner/*` of a credential is kept
   * as a pattern: any repository of that owner may be named.
   */
  giteaRepos(): { repo: string; intake?: string; labels?: string[]; credential?: string }[] {
    const out: { repo: string; intake?: string; labels?: string[]; credential?: string }[] = [];
    const seen = new Set<string>();
    for (const e of this.entries('Intake')) {
      const s = (e.resource as Intake).spec;
      if (s.type !== 'gitea' || !s.repository || this.o.catalogue().isOff(e) || seen.has(s.repository.toLowerCase())) continue;
      seen.add(s.repository.toLowerCase());
      out.push({ repo: s.repository, intake: e.name, labels: s.labels ?? [] });
    }
    for (const e of this.entries('Credential')) {
      const c = e.resource as Credential;
      if (c.spec.type !== 'gitea-token' || e.workspace !== this.o.workspace) continue;
      for (const r of c.spec.repositories ?? []) {
        if (seen.has(r.toLowerCase())) continue;
        seen.add(r.toLowerCase());
        out.push({ repo: r, credential: e.name });
      }
    }
    return out;
  }

  /**
   * The issue client of one Gitea repository: with the sign-in of the intake that reads it, else of a gitea-token
   * credential of this workspace that lists it (or its owner/*). Undefined when nothing here may write there.
   */
  giteaIssues(repo: string, fetchLike?: GiteaHttp): GiteaIssues | undefined {
    const low = repo.toLowerCase();
    const http = fetchLike ? { fetch: fetchLike } : {};
    const intake = this.entries('Intake').find((e) => { const s = (e.resource as Intake).spec; return s.type === 'gitea' && s.repository?.toLowerCase() === low && !this.o.catalogue().isOff(e); });
    if (intake) return new GiteaIssues({ repository: (intake.resource as Intake).spec.repository!, auth: this.intakeAuth(intake), ...http });
    const owner = low.split('/')[0];
    const cred = this.entries('Credential').find((e) => {
      const c = e.resource as Credential;
      return c.spec.type === 'gitea-token' && e.workspace === this.o.workspace && (c.spec.repositories ?? []).some((r) => r.toLowerCase() === low || r.toLowerCase() === `${owner}/*`);
    });
    if (!cred) return undefined;
    return new GiteaIssues({ repository: repo, auth: async () => { const g = this.gitea(cred.name, `an issue in ${repo}`); return JSON.stringify({ url: g.url, token: g.token }); }, ...http });
  }

  /**
   * The repositories the token of a gitea-token credential can see (Gitea `/user/repos`, names only), each marked
   * whether the credential's list holds it: only those can be read (SPEC §5.20.1). At most 1 000.
   */
  async giteaAvailable(credential: string): Promise<{ credential: string; repos: { repo: string; private: boolean; allowed: boolean }[]; more: boolean }> {
    const g = this.gitea(credential, 'the repository list');
    const base = g.url.replace(/\/$/, '');
    const out: { repo: string; private: boolean; allowed: boolean }[] = [];
    let more = false;
    for (let page = 1; page <= 20; page++) {
      const r = await this.fetch(`${base}/api/v1/user/repos?limit=50&page=${page}`, { headers: { Authorization: `token ${g.token}`, Accept: 'application/json' }, redirect: 'manual' });
      if (r.status !== 200) throw new Error(`Gitea /user/repos: HTTP ${r.status}${r.status === 403 ? ' (the token needs read:user, or name the repositories by hand)' : ''}`);
      const got = (await r.json()) as { full_name?: unknown; private?: unknown }[];
      for (const x of Array.isArray(got) ? got : []) {
        const name = typeof x.full_name === 'string' ? x.full_name : '';
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) || name.split('/').some((x) => /^\.+$/.test(x))) continue;
        const low = name.toLowerCase();
        out.push({ repo: name, private: x.private === true, allowed: g.repositories.some((p) => { const a = p.toLowerCase(); return a.endsWith('/*') ? low.startsWith(a.slice(0, -1)) : a === low; }) });
      }
      if (!Array.isArray(got) || got.length < 50) break;
      if (page === 20) more = true;
    }
    return { credential, repos: out.sort((a, b) => a.repo.localeCompare(b.repo)), more };
  }

  /** A Credential of this workspace (or shared) by name. */
  private credential(name: string): Credential | undefined {
    const all = this.entries('Credential');
    return (all.find((e) => e.name === name && e.workspace === this.o.workspace) ?? all.find((e) => e.name === name && !e.workspace))?.resource as Credential | undefined;
  }

  /** Installation tokens of GitHub Apps for one repository (read only), kept until shortly before they expire. */
  private readonly ghTokens = new Map<string, { token: string; expiresAt: number }>();

  /**
   * The token a knowledge base (or a Service's docs) on GitHub is read with, for one repository: a github-token's own
   * value, or a GitHub App installation token made for that repository with contents: read and metadata: read only.
   * Core only: it never reaches an agent.
   */
  async githubToken(credential: string, repo: string, usedFor: string): Promise<string> {
    const c = this.credential(credential);
    const name = c?.spec.source?.store;
    if (!c || !name || (c.spec.type !== 'github-token' && c.spec.type !== 'github-app')) throw new Error(`${credential}: no github-token or github-app credential with a stored connection in workspace ${this.o.workspace}`);
    if (!this.has(name)) throw new Error(`there is no connection ${name} yet: add it in Connections → All sign-ins`);
    if (c.spec.type === 'github-token') return this.secret(name, 'github-token', usedFor).trim();
    if (!appListed(c.spec.repositories, repo)) throw new Error(`${repo} is not in the repositories of credential ${credential}`);
    const k = `${credential}\n${repo.toLowerCase()}`;
    const had = this.ghTokens.get(k);
    if (had && had.expiresAt - 5 * 60_000 > this.now()) return had.token;
    const appId = c.spec.appId ?? Number(this.o.connections.get(name)?.public.appId);
    if (!appId) throw new Error(`${credential}: a github-app credential needs appId`);
    const t = await githubAppReadToken({ appId, pem: this.secret(name, 'github-app', usedFor), ...(c.spec.installationId ? { installationId: c.spec.installationId } : {}), repo, fetch: this.fetch as Fetchy, now: this.now });
    this.redact.add(t.token);
    this.ghTokens.set(k, t);
    return t.token;
  }

  /** The repositories a github-token or github-app credential can see, each marked whether its list holds it. */
  async githubAvailable(credential: string): Promise<{ credential: string; host: 'github'; repos: { repo: string; private: boolean; allowed: boolean }[]; more: boolean }> {
    const c = this.credential(credential);
    const name = c?.spec.source?.store;
    if (!c || !name || (c.spec.type !== 'github-token' && c.spec.type !== 'github-app')) throw new Error(`${credential}: no github-token or github-app credential with a stored connection in workspace ${this.o.workspace}`);
    if (!this.has(name)) throw new Error(`there is no connection ${name} yet: add it in Connections → All sign-ins`);
    const f = this.fetch as Fetchy;
    const r = c.spec.type === 'github-token'
      ? await githubAvailable({ kind: 'token', token: this.secret(name, 'github-token', 'the repository list').trim(), ...(c.spec.repositories ? { repositories: c.spec.repositories } : {}), fetch: f })
      : await githubAvailable({ kind: 'app', appId: c.spec.appId ?? Number(this.o.connections.get(name)?.public.appId), pem: this.secret(name, 'github-app', 'the repository list'), ...(c.spec.installationId ? { installationId: c.spec.installationId } : {}), ...(c.spec.repositories ? { repositories: c.spec.repositories } : {}), fetch: f, now: this.now });
    return { credential, host: 'github', ...r };
  }

  /** The type of a Credential of this workspace (or shared), for the repository list to ask the right host. */
  credentialType(name: string): string | undefined { return this.credential(name)?.spec.type; }

  /** The secret of a stored webhook-secret connection (a knowledge base's push webhook is signed with it); core only. */
  webhookSecret(name: string): string {
    const c = this.o.connections.get(name);
    if (!c) throw new Error(`there is no connection ${name} yet: add it in Connections → All sign-ins (Webhook secret)`);
    if (c.provider !== 'webhook-secret') throw new Error(`connection ${name} is not a webhook secret`);
    const v = String(this.o.connections.open(name).secret.secret ?? '');
    if (!v) throw new Error(`connection ${name} holds no secret`);
    this.redact.add(v);
    return v;
  }

  /** The address, token and repository list of a gitea-token credential of this workspace. */
  gitea(credential: string, usedFor: string): { url: string; token: string; repositories: string[]; writeRepositories?: string[] } {
    const c = this.entries('Credential').find((e) => e.name === credential && e.workspace === this.o.workspace)?.resource as Credential | undefined;
    const name = c?.spec.source?.store;
    if (!c || !name || c.spec.type !== 'gitea-token') throw new Error(`${credential}: no gitea-token credential with a stored connection in workspace ${this.o.workspace}`);
    if (!this.has(name)) throw new Error(`there is no connection ${name} yet: add it in Connections → All sign-ins`);
    return { ...(JSON.parse(this.secret(name, 'gitea-token', usedFor)) as { url: string; token: string }), repositories: c.spec.repositories ?? [], ...(c.spec.writeRepositories ? { writeRepositories: c.spec.writeRepositories } : {}) };
  }

  /** The login of a db-login credential of this workspace (a postgres or mysql ToolServer queries with it); core only. */
  database(credential: string, usedFor: string): DbLogin {
    const c = this.entries('Credential').find((e) => e.name === credential && e.workspace === this.o.workspace)?.resource as Credential | undefined;
    const name = c?.spec.source?.store;
    if (!c || !name || c.spec.type !== 'db-login') throw new Error(`${credential}: no db-login credential with a stored connection in workspace ${this.o.workspace}`);
    if (!this.has(name)) throw new Error(`there is no connection ${name} yet: add it in Connections → All sign-ins`);
    return JSON.parse(this.secret(name, 'db-login', usedFor)) as DbLogin;
  }

  /** The monitoring connections of this profile (Prometheus-compatible, Loki, Grafana): read by core only (SPEC §5.10.15). */
  monitoring(): MonSource {
    return {
      list: () => this.o.connections.list().filter((c) => isMonitoringProvider(c.provider)).map((c) => ({
        name: c.name, provider: c.provider as 'prometheus', url: String(c.public.url ?? ''),
        ...(c.public.prometheusUid ? { prometheusUid: String(c.public.prometheusUid) } : {}), ...(c.public.lokiUid ? { lokiUid: String(c.public.lokiUid) } : {}),
      })),
      login: (name, usedFor) => JSON.parse(this.secret(name, 'monitoring-auth', usedFor)) as MonLogin,
    };
  }

  /** The address and sign-in of an alertmanager-auth credential of this workspace (an Alertmanager Source reads with it). */
  alertmanager(credential: string, usedFor: string): { url: string; user?: string; password?: string; token?: string } {
    const c = this.entries('Credential').find((e) => e.name === credential && (e.workspace === this.o.workspace || !e.workspace))?.resource as Credential | undefined;
    const name = c?.spec.source?.store;
    if (!c || !name || c.spec.type !== 'alertmanager-auth') throw new Error(`${credential}: no alertmanager-auth credential with a stored connection in workspace ${this.o.workspace}`);
    if (!this.has(name)) throw new Error(`there is no connection ${name} yet: add it in Connections → All sign-ins`);
    return JSON.parse(this.secret(name, 'alertmanager-auth', usedFor)) as { url: string; user?: string; password?: string; token?: string };
  }

  /** The site and keys of a datadog-auth credential of this workspace (a Datadog Source reads with it). */
  datadog(credential: string, usedFor: string): { site: string; apiKey: string; appKey: string } {
    const c = this.entries('Credential').find((e) => e.name === credential && (e.workspace === this.o.workspace || !e.workspace))?.resource as Credential | undefined;
    const name = c?.spec.source?.store;
    if (!c || !name || c.spec.type !== 'datadog-auth') throw new Error(`${credential}: no datadog-auth credential with a stored connection in workspace ${this.o.workspace}`);
    if (!this.has(name)) throw new Error(`there is no connection ${name} yet: add it in Connections → Datadog`);
    return JSON.parse(this.secret(name, 'datadog-auth', usedFor)) as { site: string; apiKey: string; appKey: string };
  }

  /**
   * The sign-in of a wait (watches.ts) from the one stored connection of that service: GitHub (a token) or Jira (site,
   * e-mail and API token). None when there is no such connection or more than one (a wait does not name its connection).
   */
  watchSignIn(service: 'github' | 'jira'): { base: string; headers: Record<string, string> } | undefined {
    const hits = this.o.connections.list().filter((c) => c.provider === service);
    if (hits.length !== 1) return undefined;
    const c = hits[0]!;
    try {
      if (service === 'github') return { base: 'https://api.github.com', headers: { Authorization: `Bearer ${this.secret(c.name, 'github-token', 'watches')}`, Accept: 'application/vnd.github+json' } };
      const site = String(c.public.site ?? '').replace(/\/+$/, '');
      if (!/^https:\/\/[^/]+$/.test(site)) return undefined;
      return { base: site, headers: { Authorization: `Basic ${Buffer.from(this.secret(c.name, 'atlassian-token', 'watches')).toString('base64')}`, Accept: 'application/json' } };
    } catch { return undefined; }
  }

  /** The key of a model-api credential of this workspace (a ModelProvider signs in with it); core only. */
  modelKey(credential: string, usedFor: string): string | undefined {
    const c = this.entries('Credential').find((e) => e.name === credential && (e.workspace === this.o.workspace || !e.workspace))?.resource as Credential | undefined;
    const name = c?.spec.source?.store;
    if (!c || !name || c.spec.type !== 'model-api') throw new Error(`${credential}: no model-api credential with a stored connection in workspace ${this.o.workspace}`);
    if (!this.has(name)) throw new Error(`there is no connection ${name} yet: add it in Connections → All sign-ins`);
    return this.secret(name, 'model-api', usedFor);
  }

  /** The Claude variables for the model process, from the stored connection; empty when the environment decides. */
  claudeEnv(): Record<string, string> {
    const name = this.claudeConnection();
    if (!name || !this.has(name)) return {};
    const key = this.secret(name, 'anthropic-api', 'the model');
    // no ModelConfig: the connection's own kind of key decides
    const route = this.model()?.route ?? claudeRoute(key);
    if (claudeRoute(key) !== route) throw new Error(`connection ${name} is ${claudeRoute(key) === 'api' ? 'an API key (billed per token)' : 'a subscription token'}, but the ModelConfig route is ${route}`);
    return route === 'api' ? { ANTHROPIC_API_KEY: key } : { CLAUDE_CODE_OAUTH_TOKEN: key };
  }
}

/**
 * The tracker of one ticket Intake (Jira, Linear, Gitea) with its sign-in. Core builds it with its stored connection;
 * a poller pod builds the same one from what core hands it (only to read: it never comments or moves a ticket).
 */
export function intakeTracker(s: Intake['spec'], auth: () => Promise<string>, c: { source: string; once: OncePort; doneStatus?: string; everyMs?: number; enabled?: () => boolean; off?: () => string | undefined; settings?: string; via?: string }, fetchLike?: FetchLike): Tracker {
  const { via, ...common } = c;
  const t = intakeTrackerOf(s, auth, common, fetchLike);
  if (via) t.via = via;
  return t;
}

function intakeTrackerOf(s: Intake['spec'], auth: () => Promise<string>, common: { source: string; once: OncePort; doneStatus?: string; everyMs?: number; enabled?: () => boolean; off?: () => string | undefined; settings?: string }, fetchLike?: FetchLike): Tracker {
  const http = { auth, ...(fetchLike ? { fetch: fetchLike } : {}) };
  if (s.type === 'jira') return jiraTracker(new JiraClient({ site: s.site!, ...http }), { ...common, jql: s.jql!, ...(s.project ? { project: s.project } : {}), ...(s.issueType ? { issueType: s.issueType } : {}), ...(fetchLike ? { fetch: fetchLike } : {}) });
  if (s.type === 'gitea') return giteaTracker(new GiteaIssues({ repository: s.repository!, auth, ...(fetchLike ? { fetch: fetchLike as unknown as GiteaHttp } : {}) }), { ...common, labels: s.labels ?? [] });
  if (s.type === 'linear') return linearTracker(new LinearClient(http), { ...common, ...(s.project ? { team: s.project } : {}), select: { ...(s.teams ? { teams: s.teams } : {}), ...(s.labels ? { labels: s.labels } : {}), ...(s.assignee ? { assignee: s.assignee } : {}) } });
  throw new Error(`an intake of type ${String(s.type)} is not a ticket tracker`);
}

/** Names or roles that may change connections in a workspace (Policy `approvers.connections`); empty means anyone signed in. */
/** Who may change connections: the Policy's `approvers.connections`, else its W1 approvers; empty when it names neither. */
export function connectionChangers(cat: Catalogue, workspace: string): string[] {
  const ws = cat.find('Workspace', workspace)?.resource as Workspace | undefined;
  const pol = cat.find('Policy', ws?.spec.policy ?? 'default', workspace)?.resource as { spec: { approvers?: { connections?: string[]; W1?: string[] } } } | undefined;
  return pol?.spec.approvers?.connections ?? pol?.spec.approvers?.W1 ?? [];
}

/** Who calls: `token` for an API token or a dashboard session opened with one (not a person who typed a code). */
export interface CallerKind { token?: boolean }
