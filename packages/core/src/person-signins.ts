/**
 * My sign-ins (SPEC §7.2.4, docs/jira.md "Send as yourself"): a person's own Jira and Slack sign-in, so the messages
 * that person sends from dop (the Reply box, Send on a reply card) go out under their own name, not as the dop bot or
 * the Jira service account.
 *
 * - Jira Cloud: OAuth 2.0 (3LO) with the scopes write:jira-work, read:jira-user and offline_access. The access token
 *   lasts an hour; the (rotating) refresh token makes a new one before it runs out.
 * - Slack: OAuth v2 of the workspace's own Slack app, user scopes chat:write and users:read (no bot scope is asked).
 * - The app's client id and secret are a stored connection the workspace admin sets (`jira-oauth-app`,
 *   `slack-oauth-app`); the person's tokens are rows of the same encrypted connections store, one per person and
 *   service, named `me-<service>-<hash of the person>` and kept out of every list, test and Credential: no agent, MCP
 *   client, API token or automation can reach them. Only the outbox, on that person's own click, uses one.
 * - A token is never shown back. Remove revokes it where the provider has a revoke call (Slack auth.revoke; Atlassian
 *   has none: the person removes the app under their Atlassian account → Connected apps). Every connect, refresh,
 *   failure and removal is an audit row.
 * - A row belongs to one person, not to a name (owner 2026-12-31): it carries the person's immutable id
 *   (`public.personId`, people.ts personIdOf: made when the person is added). A person removed and a new one added
 *   with the same name get different ids, so the new one inherits nothing; removing a person deletes their rows and
 *   revokes them where the provider can. Rows of before get the id once (`adopt`), only when they are younger than
 *   the person; an older row stays unused until an admin revokes it.
 * - An admin may revoke a person's sign-in (Settings → Access → People): deleted here and revoked at the provider,
 *   the token never shown to anyone.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Connection, ConnectionStore, StateStore } from '@devops-operator/state';

export type SigninService = 'jira' | 'slack';
export const SIGNIN_SERVICES: readonly SigninService[] = ['jira', 'slack'];
/** The provider of a person's own token row, per service. */
export const PERSON_PROVIDERS: Record<SigninService, string> = { jira: 'jira-user', slack: 'slack-user' };
/** The provider of the workspace's OAuth app (client id and secret), per service. */
export const APP_PROVIDERS: Record<SigninService, string> = { jira: 'jira-oauth-app', slack: 'slack-oauth-app' };
/** A person's own token: never listed, tested, removed or read by anything but this module. */
export const isPersonProvider = (provider: string): boolean => Object.values(PERSON_PROVIDERS).includes(provider);

export const JIRA_SCOPES = ['write:jira-work', 'read:jira-user', 'offline_access'];
export const SLACK_USER_SCOPES = ['chat:write', 'users:read'];
/** Where the provider sends the browser back: one fixed address per service under dop's public address. */
export const callbackPath = (service: SigninService): string => `/signin-callback/${service}`;

const ATL_AUTH = 'https://auth.atlassian.com';
const ATL_API = 'https://api.atlassian.com';
const SLACK = 'https://slack.com';
const STATE_MS = 10 * 60_000;
/** A token this close to its end is refreshed before it is used. */
const EARLY_MS = 2 * 60_000;

export type SigninFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Why a person's own sign-in cannot send now: the card says it once, with Reconnect, and asks "send as dop instead?". */
export class SigninError extends Error {
  constructor(readonly service: SigninService, readonly code: 'expired' | 'revoked' | 'refused' | 'no-site' | 'no-app' | 'not-connected', message: string) {
    super(message);
    this.name = 'SigninError';
  }
}

/** A person's working sign-in as a sender uses it: the token (refreshed when due), and who it is there. */
export interface PersonCredential {
  service: SigninService;
  /** The dop person it belongs to. */
  person: string;
  /** Their name there (Jira display name, Slack real name). */
  account: string;
  /** Their id there (Jira accountId, Slack user id). */
  accountId: string;
  token(): Promise<string>;
  /** Jira: the cloud id of a site this sign-in reaches (`https://acme.atlassian.net`), undefined when it does not. */
  cloudFor(site: string): string | undefined;
  /** The provider refused the token: marks it to reconnect, audited, and the error the card shows. */
  refused(why: string): SigninError;
  /** It worked: kept as the last use. */
  used(): void;
}

export interface SigninView {
  service: SigninService;
  title: string;
  /** The workspace admin has stored the OAuth app (client id and secret): Connect can start. */
  ready: boolean;
  connected: boolean;
  /** ok: sends as the person; reconnect: the provider refused it (expired, revoked). */
  state: 'ok' | 'reconnect' | 'none';
  account?: string;
  /** Jira: the sites it reaches; Slack: the workspace. */
  where?: string[];
  since?: number;
  lastUsed?: number;
  note?: string;
  scopes: string[];
}

interface Pending { person: string; service: SigninService; redirect: string; at: number }

export interface PersonSigninsOptions {
  connections: ConnectionStore;
  store: Pick<StateStore, 'audit'>;
  workspace: string;
  /**
   * The immutable id of a person by name (people.ts personIdOf), undefined when there is no such person. With it a row
   * counts only for the person whose id it carries; without it (a server without people) the name is enough.
   */
  personId?: (person: string) => string | undefined;
  fetch?: SigninFetch;
  now?: () => number;
  log?: (s: string) => void;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The store row of a person's own sign-in: lower case, digits and dashes, the same for the same person. */
export function signinName(service: SigninService, person: string): string { return `me-${service}-${sha(person).slice(0, 16)}`; }

/** The site of a Jira address, as Atlassian lists it (`https://acme.atlassian.net`). */
const siteOf = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();

export class PersonSignins {
  private readonly f: SigninFetch;
  private readonly now: () => number;
  private readonly pending = new Map<string, Pending>();
  /** One refresh at a time per sign-in. */
  private readonly refreshing = new Map<string, Promise<string>>();

  constructor(private readonly o: PersonSigninsOptions) {
    this.f = o.fetch ?? ((u, i) => fetch(u, i));
    this.now = o.now ?? Date.now;
  }

  get workspace(): string { return this.o.workspace; }

  /** Is this row this person's own: their provider, their name and, with people, their immutable id. */
  private mine(c: Connection | undefined, person: string, service: SigninService): c is Connection {
    if (!c || c.provider !== PERSON_PROVIDERS[service] || c.public.person !== person) return false;
    if (!this.o.personId) return true;
    const id = this.o.personId(person);
    return !!id && c.public.personId === id;
  }

  /**
   * Rows stored before they carried the person's id: each gets the id of the person of its name when the row is younger
   * than the person (it was theirs); an older row (left by a person removed before, with the same name) stays as it is,
   * never used, until an admin revokes it. Nothing is deleted. `people`: the people now, with when they were added.
   */
  adopt(people: { name: string; created: number }[]): { adopted: string[]; left: string[] } {
    const adopted: string[] = [], left: string[] = [];
    if (!this.o.personId) return { adopted, left };
    for (const c of this.o.connections.list()) {
      if (!isPersonProvider(c.provider) || c.public.personId) continue;
      const p = people.find((x) => x.name === c.public.person);
      const id = p ? this.o.personId(p.name) : undefined;
      if (!p || !id || c.createdAt < p.created) { left.push(c.name); continue; }
      const o = this.o.connections.open(c.name);
      this.o.connections.put({ name: c.name, provider: c.provider, public: { ...o.public, personId: id }, secret: o.secret, by: c.updatedBy });
      adopted.push(c.name);
    }
    if (adopted.length || left.length) this.o.store.audit({ actor: 'core', kind: 'signin.adopted', data: { workspace: this.o.workspace, adopted, left } });
    return { adopted, left };
  }

  /** The services a person has a sign-in for (for the People page: names only, never a token). */
  connected(person: string): SigninService[] {
    return SIGNIN_SERVICES.filter((s) => this.has(person, s));
  }

  /** The OAuth app the admin stored for a service: the first connection of its provider. */
  app(service: SigninService): { name: string; clientId: string; clientSecret: string } | undefined {
    const c = this.o.connections.list().find((x) => x.provider === APP_PROVIDERS[service]);
    if (!c) return undefined;
    try {
      const o = this.o.connections.open(c.name);
      const clientId = o.public.clientId ?? '', clientSecret = o.secret.clientSecret ?? '';
      return clientId && clientSecret ? { name: c.name, clientId, clientSecret } : undefined;
    } catch { return undefined; }
  }

  /** This person's sign-ins, as My sign-ins shows them: no token, ever. */
  list(person: string): SigninView[] {
    return SIGNIN_SERVICES.map((service) => {
      const c = this.o.connections.get(signinName(service, person));
      const mine = this.mine(c, person, service) ? c : undefined;
      const scopes = service === 'jira' ? JIRA_SCOPES : SLACK_USER_SCOPES;
      const base = { service, title: service === 'jira' ? 'Jira' : 'Slack', ready: !!this.app(service), scopes };
      if (!mine) return { ...base, connected: false, state: 'none' as const };
      const bad = mine.test && !mine.test.ok;
      const where = service === 'jira' ? sitesOf(mine.public).map((s) => s.url) : [mine.public.teamName || mine.public.team || ''].filter(Boolean);
      return {
        ...base, connected: true, state: bad ? 'reconnect' as const : 'ok' as const, account: mine.public.account ?? '', where, since: Number(mine.public.connectedAt) || mine.createdAt,
        ...(mine.test?.ok ? { lastUsed: mine.test.at } : {}), ...(bad ? { note: mine.test!.note } : {}),
      };
    });
  }

  /** Has this person a sign-in for the service (working or not)? */
  has(person: string, service: SigninService): boolean {
    return this.mine(this.o.connections.get(signinName(service, person)), person, service);
  }

  /** The address to send the person's browser to: the provider's consent page, with a one-time state bound to them. */
  start(person: string, service: SigninService, redirect: string): { url: string } {
    const app = this.app(service);
    if (!app) throw new SigninError(service, 'no-app', `the ${service === 'jira' ? 'Jira' : 'Slack'} sign-in app is not set up: the workspace admin stores its client id and secret first (Connections → Add → ${APP_TITLES[service]})`);
    this.sweep();
    const state = randomBytes(24).toString('base64url');
    this.pending.set(state, { person, service, redirect, at: this.now() });
    if (service === 'jira') {
      const q = new URLSearchParams({ audience: 'api.atlassian.com', client_id: app.clientId, scope: JIRA_SCOPES.join(' '), redirect_uri: redirect, state, response_type: 'code', prompt: 'consent' });
      return { url: `${ATL_AUTH}/authorize?${q}` };
    }
    const q = new URLSearchParams({ client_id: app.clientId, user_scope: SLACK_USER_SCOPES.join(','), redirect_uri: redirect, state });
    return { url: `${SLACK}/oauth/v2/authorize?${q}` };
  }

  /** Is this state one this profile handed out (and not used or too old)? */
  owns(state: string): boolean { this.sweep(); return this.pending.has(state); }

  private sweep(): void { const t = this.now(); for (const [k, v] of this.pending) if (t - v.at > STATE_MS) this.pending.delete(k); }

  /**
   * The provider sent the browser back: the state says whose and which (once), the code becomes the tokens, they are
   * stored for that person. Throws a SigninError with what to tell the person.
   */
  async callback(service: SigninService, state: string, code: string | undefined, error?: string): Promise<{ person: string; account: string }> {
    this.sweep();
    const p = this.pending.get(state);
    if (!p || p.service !== service) throw new SigninError(service, 'refused', 'this sign-in link is unknown or older than ten minutes: start Connect again');
    this.pending.delete(state);
    if (error || !code) {
      this.o.store.audit({ actor: p.person, kind: 'signin.failed', data: { workspace: this.o.workspace, service, why: (error || 'no code').slice(0, 100) } });
      throw new SigninError(service, 'refused', error === 'access_denied' ? 'you did not allow it: nothing was stored' : `the ${service === 'jira' ? 'Atlassian' : 'Slack'} page answered ${(error || 'without a code').slice(0, 80)}`);
    }
    const app = this.app(service);
    if (!app) throw new SigninError(service, 'no-app', 'the sign-in app was removed meanwhile: nothing was stored');
    let got: { public: Record<string, string>; secret: Record<string, string> };
    try { got = service === 'jira' ? await this.jiraExchange(app, code, p.redirect) : await this.slackExchange(app, code, p.redirect); } catch (e) {
      this.o.store.audit({ actor: p.person, kind: 'signin.failed', data: { workspace: this.o.workspace, service, why: (e as Error).message.slice(0, 200) } });
      throw e;
    }
    const name = signinName(service, p.person);
    const old = this.o.connections.get(name);
    const pid = this.o.personId?.(p.person);
    if (this.o.personId && !pid) throw new SigninError(service, 'refused', 'you no longer sign in here: nothing was stored');
    this.o.connections.put({ name, provider: PERSON_PROVIDERS[service], public: { person: p.person, ...(pid ? { personId: pid } : {}), connectedAt: String(this.now()), ...got.public }, secret: got.secret, by: p.person });
    this.o.store.audit({ actor: p.person, kind: old ? 'signin.reconnected' : 'signin.connected', data: { workspace: this.o.workspace, service, account: got.public.account ?? '', ...(got.public.sites ? { sites: sitesOf(got.public).map((s) => s.url) } : {}), ...(got.public.team ? { team: got.public.team } : {}) } });
    this.o.log?.(`${p.person} connected their own ${service} sign-in`);
    return { person: p.person, account: got.public.account ?? '' };
  }

  private async jiraExchange(app: { clientId: string; clientSecret: string }, code: string, redirect: string): Promise<{ public: Record<string, string>; secret: Record<string, string> }> {
    const t = await this.token('jira', `${ATL_AUTH}/oauth/token`, { grant_type: 'authorization_code', client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: redirect }, true);
    const access = str(t.access_token), refresh = str(t.refresh_token);
    if (!access) throw new SigninError('jira', 'refused', 'Atlassian gave no access token');
    const res = await this.json('jira', `${ATL_API}/oauth/token/accessible-resources`, { headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' } });
    const sites = (Array.isArray(res) ? res : []).map((r: { id?: unknown; url?: unknown; name?: unknown }) => ({ id: str(r.id), url: siteOf(str(r.url)), name: str(r.name) })).filter((s) => s.id && /^https:\/\//.test(s.url)).slice(0, 20);
    if (!sites.length) throw new SigninError('jira', 'no-site', 'your Atlassian account reaches no Jira site with these rights');
    const me = await this.json('jira', `${ATL_API}/ex/jira/${encodeURIComponent(sites[0]!.id)}/rest/api/3/myself`, { headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' } }) as { displayName?: string; accountId?: string };
    return {
      public: { account: str(me.displayName).slice(0, 120) || 'your Atlassian account', accountId: str(me.accountId).slice(0, 128), sites: JSON.stringify(sites), scopes: str(t.scope).slice(0, 300), expiresAt: String(this.now() + (Number(t.expires_in) || 3600) * 1000) },
      secret: { accessToken: access, ...(refresh ? { refreshToken: refresh } : {}) },
    };
  }

  private async slackExchange(app: { clientId: string; clientSecret: string }, code: string, redirect: string): Promise<{ public: Record<string, string>; secret: Record<string, string> }> {
    const t = await this.token('slack', `${SLACK}/api/oauth.v2.access`, { client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: redirect }, true);
    const u = (t.authed_user ?? {}) as { id?: string; access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
    const access = str(u.access_token);
    if (!access || !u.id) throw new SigninError('slack', 'refused', 'Slack gave no user token: check the app asks for the user scopes chat:write and users:read');
    const team = (t.team ?? {}) as { id?: string; name?: string };
    let account = '';
    try {
      const info = await this.slackCall<{ user?: { real_name?: string; name?: string; profile?: { display_name?: string; real_name?: string } } }>(access, 'users.info', { user: u.id });
      account = str(info.user?.profile?.real_name) || str(info.user?.real_name) || str(info.user?.name);
    } catch { /* the name is for people only */ }
    return {
      public: { account: account.slice(0, 120) || u.id, accountId: u.id, team: str(team.id), teamName: str(team.name).slice(0, 120), scopes: str(u.scope).slice(0, 300), ...(u.expires_in ? { expiresAt: String(this.now() + u.expires_in * 1000) } : {}) },
      secret: { accessToken: access, ...(u.refresh_token ? { refreshToken: u.refresh_token } : {}) },
    };
  }

  /** A token call (form-encoded); its error is the provider's own word, never the request. */
  private async token(service: SigninService, url: string, body: Record<string, string>, form: boolean): Promise<Record<string, unknown>> {
    let r: Response;
    try {
      r = await this.f(url, { method: 'POST', redirect: 'manual', headers: form && service === 'slack' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: service === 'slack' ? new URLSearchParams(body).toString() : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    } catch { throw new SigninError(service, 'refused', `${service === 'jira' ? 'Atlassian' : 'Slack'} did not answer`); }
    let j: Record<string, unknown> = {};
    try { j = (await r.json()) as Record<string, unknown>; } catch { /* below */ }
    if (service === 'slack' ? j.ok !== true : r.status >= 400 || !j.access_token) {
      const err = str(j.error).slice(0, 60) || `HTTP ${r.status}`;
      const revoked = /invalid_grant|invalid_refresh_token|token_revoked|invalid_code|unauthorized/i.test(err);
      throw new SigninError(service, revoked ? 'revoked' : 'refused', `${service === 'jira' ? 'Atlassian' : 'Slack'} refused it (${err})`);
    }
    return j;
  }

  private async json(service: SigninService, url: string, init: RequestInit): Promise<unknown> {
    let r: Response;
    try { r = await this.f(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) }); } catch { throw new SigninError(service, 'refused', 'Atlassian did not answer'); }
    if (r.status === 401 || r.status === 403) throw new SigninError(service, 'refused', `Atlassian refused the new token (HTTP ${r.status})`);
    if (!r.ok) throw new SigninError(service, 'refused', `Atlassian answered HTTP ${r.status}`);
    return r.json();
  }

  private async slackCall<T>(token: string, method: string, args: Record<string, string>): Promise<T> {
    const r = await this.f(`${SLACK}/api/${method}`, { method: 'POST', redirect: 'manual', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(args).toString(), signal: AbortSignal.timeout(15_000) });
    const j = (await r.json()) as { ok?: boolean; error?: string } & T;
    if (!j.ok) throw new Error(`Slack ${method}: ${j.error ?? r.status}`);
    return j;
  }

  /**
   * The person's working sign-in for a service, for the outbox on that person's own click; undefined when they have
   * none. Its token is refreshed when due; a refusal marks it to reconnect.
   */
  credential(person: string, service: SigninService): PersonCredential | undefined {
    const name = signinName(service, person);
    const c = this.o.connections.get(name);
    if (!this.mine(c, person, service)) return undefined;
    const sites = sitesOf(c.public);
    const refused = (why: string): SigninError => {
      const cur = this.o.connections.get(name);
      if (cur) this.o.connections.recordTest(name, cur.version, false, why.slice(0, 200));
      this.o.store.audit({ actor: person, kind: 'signin.refused', data: { workspace: this.o.workspace, service, why: why.slice(0, 200) } });
      return new SigninError(service, 'expired', `Your ${service === 'jira' ? 'Jira' : 'Slack'} sign-in no longer works (${why.slice(0, 120)}): reconnect it in My sign-ins, or send as dop instead`);
    };
    return {
      service, person, account: c.public.account ?? '', accountId: c.public.accountId ?? '',
      cloudFor: (site) => sites.find((s) => s.url === siteOf(site))?.id,
      token: () => this.fresh(name, person, service, refused),
      refused,
      used: () => { const cur = this.o.connections.get(name); if (cur) this.o.connections.recordTest(name, cur.version, true, `sent as ${cur.public.account ?? person}`); },
    };
  }

  /** The access token, refreshed first when it is about to end (one refresh at a time). */
  private fresh(name: string, person: string, service: SigninService, refused: (why: string) => SigninError): Promise<string> {
    const c = this.o.connections.open(name);
    const exp = Number(c.public.expiresAt) || 0;
    if (c.test && !c.test.ok) return Promise.reject(new SigninError(service, 'expired', `Your ${service === 'jira' ? 'Jira' : 'Slack'} sign-in needs to be connected again (${c.test.note.slice(0, 120)}): reconnect it in My sign-ins, or send as dop instead`));
    if (!exp || exp - EARLY_MS > this.now()) return Promise.resolve(c.secret.accessToken ?? '');
    const run = this.refreshing.get(name);
    if (run) return run;
    const p = (async () => {
      const refresh = c.secret.refreshToken;
      const app = this.app(service);
      if (!refresh) throw refused('the token ended and there is no refresh token');
      if (!app) throw new SigninError(service, 'no-app', `the ${service} sign-in app is not set up any more: ask the workspace admin, or send as dop instead`);
      let t: Record<string, unknown>;
      try {
        t = service === 'jira'
          ? await this.token('jira', `${ATL_AUTH}/oauth/token`, { grant_type: 'refresh_token', client_id: app.clientId, client_secret: app.clientSecret, refresh_token: refresh }, true)
          : await this.token('slack', `${SLACK}/api/oauth.v2.access`, { grant_type: 'refresh_token', client_id: app.clientId, client_secret: app.clientSecret, refresh_token: refresh }, true);
      } catch (e) { throw e instanceof SigninError && e.code === 'revoked' ? refused(e.message) : e; }
      const access = str(t.access_token);
      if (!access) throw refused('the refresh gave no token');
      // Atlassian rotates the refresh token: the new one replaces the old (the old stops working)
      this.o.connections.put({ name, provider: PERSON_PROVIDERS[service], public: { ...c.public, expiresAt: String(this.now() + (Number(t.expires_in) || 3600) * 1000) }, secret: { accessToken: access, refreshToken: str(t.refresh_token) || refresh }, by: person });
      this.o.store.audit({ actor: 'core', kind: 'signin.refreshed', data: { workspace: this.o.workspace, service, person } });
      return access;
    })().finally(() => this.refreshing.delete(name));
    this.refreshing.set(name, p);
    return p;
  }

  /**
   * Remove: revoked at the provider where it can be (Slack), then deleted here. `by`: who removes it (the person, an
   * admin with "Revoke sign-in", or core when the person is removed); the token is used for the revoke call only and
   * never shown. A row of this name left from before (another person of the same name) goes too.
   */
  async remove(person: string, service: SigninService, by = person): Promise<{ removed: boolean; revoked: boolean; note: string }> {
    const name = signinName(service, person);
    const c = this.o.connections.get(name);
    if (!c || c.provider !== PERSON_PROVIDERS[service] || c.public.person !== person) return { removed: false, revoked: false, note: 'there was no sign-in to remove' };
    let revoked = false;
    let note: string;
    if (service === 'slack') {
      try {
        const o = this.o.connections.open(name);
        await this.slackCall(o.secret.accessToken ?? '', 'auth.revoke', {});
        revoked = true; note = 'revoked at Slack and deleted here';
      } catch (e) { note = `deleted here; Slack did not revoke it (${(e as Error).message.replace(/^Slack auth\.revoke: /, '').slice(0, 60)}): it may have been revoked already`; }
    } else {
      note = 'deleted here; Atlassian has no revoke call: remove the app under your Atlassian account → Connected apps to end it there too';
    }
    this.o.connections.remove(name);
    this.o.store.audit({ actor: by, kind: 'signin.removed', data: { workspace: this.o.workspace, service, revoked, ...(by !== person ? { person } : {}) } });
    return { removed: true, revoked, note };
  }

  /** Every sign-in of a person removed (Settings → Access → People → Remove): deleted, and revoked where it can be. */
  async removeAll(person: string, by: string): Promise<{ service: SigninService; revoked: boolean; note: string }[]> {
    const out: { service: SigninService; revoked: boolean; note: string }[] = [];
    for (const s of SIGNIN_SERVICES) {
      const r = await this.remove(person, s, by);
      if (r.removed) out.push({ service: s, revoked: r.revoked, note: r.note });
    }
    return out;
  }
}

export const APP_TITLES: Record<SigninService, string> = { jira: 'Jira sign-in app (OAuth 2.0)', slack: 'Slack sign-in app (user tokens)' };

/** The Jira sites of a stored sign-in. */
function sitesOf(pub: Record<string, string>): { id: string; url: string; name: string }[] {
  try { const v = JSON.parse(pub.sites ?? '[]') as unknown; return Array.isArray(v) ? v.filter((s): s is { id: string; url: string; name: string } => !!s && typeof s.id === 'string' && typeof s.url === 'string') : []; } catch { return []; }
}

/** The service a draft needs to go out as a person: a Jira comment, a Slack thread reply; undefined for any other place. */
export function signinServiceOf(d: { target: string; where: { via: string } }): SigninService | undefined {
  if (d.where.via === 'slack-thread') return 'slack';
  if (d.where.via === 'comment' && d.target === 'jira') return 'jira';
  return undefined;
}
