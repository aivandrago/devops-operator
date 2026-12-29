/**
 * OAuth 2.1 for dop's MCP server (SPEC §5.3 b, docs/mcp.md "Use dop from the Claude app"): the Claude app (claude.ai,
 * Desktop, mobile) connects to `/api/mcp` as a custom connector, and a person signs in to dop to allow it.
 *
 * - Discovery: Protected Resource Metadata (RFC 9728) at /.well-known/oauth-protected-resource[/<mcp path>], pointed
 *   to by `WWW-Authenticate: Bearer resource_metadata=…` on a 401; Authorization Server Metadata (RFC 8414) at
 *   /.well-known/oauth-authorization-server. The issuer is the address dop answers at; one for all profiles.
 * - Dynamic Client Registration (RFC 7591), public clients only (`token_endpoint_auth_method: none`), and only with
 *   redirect URIs of the Claude apps (claude.ai, claude.com) or a loopback address (Claude Code, any port);
 *   DOP_OAUTH_REDIRECTS adds more. At most 500 clients; the oldest unused go first.
 * - Authorization code + PKCE S256 only; the `resource` (RFC 8707) must be one of dop's MCP addresses. Codes live 5
 *   minutes in memory and work once.
 * - The person signs in with their name and one-time code (dop's normal sign-in), then allows: the profile and one
 *   level — read, write (comments, tasks) or control (voice control, voice.ts). Nothing is allowed without that click.
 * - Tokens are random, stored only as SHA-256 hashes: access 1 hour; refresh 30 days from the last use, rotated on
 *   every use, 90 days at most from the sign-in. A refresh token used twice (a stolen copy) ends the grant at once.
 * - A grant is bound to the person and the profile: it acts as that person with the roles they have now, and ends when
 *   the person is removed. Listed in Settings → Access → Tokens for dop → MCP access, where it is revoked.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { READ_SCOPES, type McpScope } from './mcp-server.js';

export const ACCESS_TTL_MS = 3600_000;
export const REFRESH_IDLE_MS = 30 * 86_400_000;
export const REFRESH_MAX_MS = 90 * 86_400_000;
export const CODE_TTL_MS = 5 * 60_000;
export const FLOW_TTL_MS = 10 * 60_000;
const MAX_CLIENTS = 500;

/** What a person allows a connector: each level has everything of the one before. */
export const OAUTH_LEVELS = ['read', 'write', 'control'] as const;
export type OAuthLevel = (typeof OAUTH_LEVELS)[number];
export const isLevel = (s: unknown): s is OAuthLevel => typeof s === 'string' && (OAUTH_LEVELS as readonly string[]).includes(s);

/** The MCP scopes of a level. */
export function levelScopes(l: OAuthLevel): McpScope[] {
  const read: McpScope[] = [...READ_SCOPES, 'decisions:read'];
  if (l === 'read') return read;
  const write: McpScope[] = [...read, 'tasks:message', 'tasks:open'];
  return l === 'write' ? write : [...write, 'control'];
}
/** The OAuth `scope` string of a level: "read", "read write", "read write control". */
export const levelScope = (l: OAuthLevel) => OAUTH_LEVELS.slice(0, OAUTH_LEVELS.indexOf(l) + 1).join(' ');
/** The highest level a requested `scope` names (default read). */
export function levelOf(scope: string | undefined): OAuthLevel {
  const asked = new Set(String(scope ?? '').split(/\s+/));
  return asked.has('control') ? 'control' : asked.has('write') ? 'write' : 'read';
}

/** The redirect URIs of the hosted Claude apps. */
export const CLAUDE_REDIRECTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const same = (a: string, b: string) => { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && timingSafeEqual(x, y); };

/** A loopback redirect (RFC 8252): http://127.0.0.1 or http://localhost with any port and path. */
function loopback(u: URL): boolean {
  return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username && !u.password && !u.hash;
}

/** May a client register this redirect URI. */
export function redirectAllowed(uri: string, extra: string[] = []): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if ([...CLAUDE_REDIRECTS, ...extra].includes(uri)) return true;
  return loopback(u);
}

/** Does `asked` (from the authorization request) match a registered redirect: exactly, or a loopback one on any port. */
export function redirectMatches(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  let a: URL;
  try { a = new URL(asked); } catch { return false; }
  if (!loopback(a)) return false;
  return registered.some((r) => {
    try { const u = new URL(r); return loopback(u) && u.hostname === a.hostname && u.pathname === a.pathname && u.search === a.search; } catch { return false; }
  });
}

/** PKCE S256 (RFC 7636): base64url(sha256(verifier)) is the challenge. */
export function pkceOk(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const want = createHash('sha256').update(verifier).digest('base64url');
  return want.length === challenge.length && timingSafeEqual(Buffer.from(want), Buffer.from(challenge));
}

export interface OAuthClient { id: string; name: string; redirects: string[]; created: number; used?: number }

export interface OAuthGrant {
  id: string;
  person: string;
  profile: string;
  client: string;
  clientName: string;
  level: OAuthLevel;
  /** The MCP address it was made for (RFC 8707). */
  resource: string;
  created: number;
  lastUsed?: number;
  access: string;
  accessUntil: number;
  refresh: string;
  refreshUntil: number;
  /** The refresh token before the last rotation: seen again, the grant ends (a copy was used). */
  previous?: string;
}

export interface Issued { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }

export class OAuthError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

interface FileShape { clients: OAuthClient[]; grants: OAuthGrant[] }

/** Clients and grants, in one 600 file next to the profiles (hashes only); codes in memory. */
export class OAuthStore {
  private readonly codes = new Map<string, { client: string; redirect: string; challenge: string; resource: string; person: string; profile: string; level: OAuthLevel; until: number }>();
  /** The last write of `lastUsed` per grant: written at most once a minute. */
  private readonly touched = new Map<string, number>();

  /** Where a grant's audit rows go: the audit of its profile (the API server sets it). */
  auditTo?: (actor: string, kind: string, data: Record<string, unknown>, profile: string) => void;

  constructor(private readonly path: string, private readonly o: { now?: () => number; redirects?: string[] } = {}) {}

  private now(): number { return (this.o.now ?? Date.now)(); }

  private read(): FileShape {
    if (!existsSync(this.path)) return { clients: [], grants: [] };
    const j = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<FileShape>;
    return { clients: j.clients ?? [], grants: j.grants ?? [] };
  }

  private write(f: FileShape): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(f, null, 1), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  private audit(actor: string, kind: string, data: Record<string, unknown>, profile: string): void { this.auditTo?.(actor, kind, data, profile); }

  /** RFC 7591: a public client of the Claude apps (or a loopback one). */
  register(meta: Record<string, unknown>): OAuthClient & { secret?: undefined } {
    const uris = meta.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || uris.some((u) => typeof u !== 'string' || u.length > 500)) throw new OAuthError('invalid_redirect_uri', 'redirect_uris: 1 to 10 URLs');
    const bad = (uris as string[]).find((u) => !redirectAllowed(u, this.o.redirects));
    if (bad) throw new OAuthError('invalid_redirect_uri', `redirect URI not allowed here: ${bad.slice(0, 120)} (the Claude apps' callback or a loopback address; DOP_OAUTH_REDIRECTS adds more)`);
    const auth = meta.token_endpoint_auth_method ?? 'none';
    if (auth !== 'none') throw new OAuthError('invalid_client_metadata', 'only public clients: token_endpoint_auth_method none (PKCE protects the code)');
    const grants = meta.grant_types;
    if (grants !== undefined && (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))) throw new OAuthError('invalid_client_metadata', 'grant_types: authorization_code and refresh_token');
    const name = String(meta.client_name ?? 'MCP client').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80) || 'MCP client';
    const f = this.read();
    const c: OAuthClient = { id: `dopc_${randomBytes(18).toString('base64url')}`, name, redirects: [...new Set(uris as string[])], created: this.now() };
    f.clients.push(c);
    if (f.clients.length > MAX_CLIENTS) {
      const keep = new Set(f.grants.map((g) => g.client));
      f.clients.sort((a, b) => Number(keep.has(b.id)) - Number(keep.has(a.id)) || (b.used ?? b.created) - (a.used ?? a.created));
      f.clients = f.clients.slice(0, MAX_CLIENTS);
    }
    this.write(f);
    return c;
  }

  client(id: string): OAuthClient | undefined { return this.read().clients.find((c) => c.id === id); }

  /** After the person allowed: a code for the client's redirect (5 minutes, once). */
  code(i: { client: string; redirect: string; challenge: string; resource: string; person: string; profile: string; level: OAuthLevel }): string {
    for (const [k, v] of this.codes) if (v.until <= this.now()) this.codes.delete(k);
    const code = randomBytes(24).toString('base64url');
    this.codes.set(hash(code), { ...i, until: this.now() + CODE_TTL_MS });
    return code;
  }

  private tokens(): { access: string; refresh: string } {
    return { access: `dopoa_${randomBytes(32).toString('base64url')}`, refresh: `dopor_${randomBytes(32).toString('base64url')}` };
  }

  private issued(g: OAuthGrant, t: { access: string; refresh: string }): Issued {
    return { access_token: t.access, token_type: 'Bearer', expires_in: Math.round((g.accessUntil - this.now()) / 1000), refresh_token: t.refresh, scope: levelScope(g.level) };
  }

  /** grant_type=authorization_code. */
  exchange(i: { code: string; client: string; redirect: string; verifier: string; resource?: string }): Issued {
    const k = hash(i.code ?? '');
    const c = this.codes.get(k);
    this.codes.delete(k);
    if (!c || c.until <= this.now()) throw new OAuthError('invalid_grant', 'the code is unknown, used or expired');
    if (c.client !== i.client) throw new OAuthError('invalid_grant', 'the code was given to another client');
    if (c.redirect !== i.redirect) throw new OAuthError('invalid_grant', 'redirect_uri differs from the authorization request');
    if (!pkceOk(i.verifier ?? '', c.challenge)) throw new OAuthError('invalid_grant', 'code_verifier does not match the code_challenge');
    if (i.resource && i.resource.replace(/\/+$/, '') !== c.resource) throw new OAuthError('invalid_target', 'resource differs from the authorization request');
    const f = this.read();
    const cl = f.clients.find((x) => x.id === c.client);
    if (!cl) throw new OAuthError('invalid_client', 'the client is not registered (any more)', 401);
    cl.used = this.now();
    const t = this.tokens();
    const now = this.now();
    const g: OAuthGrant = { id: randomBytes(6).toString('hex'), person: c.person, profile: c.profile, client: cl.id, clientName: cl.name, level: c.level, resource: c.resource, created: now, lastUsed: now,
      access: hash(t.access), accessUntil: now + ACCESS_TTL_MS, refresh: hash(t.refresh), refreshUntil: Math.min(now + REFRESH_IDLE_MS, now + REFRESH_MAX_MS) };
    f.grants.push(g);
    this.write(f);
    this.audit(c.person, 'mcp.oauth.granted', { grant: g.id, client: cl.name, level: g.level, resource: g.resource, via: 'claude' }, c.profile);
    return this.issued(g, t);
  }

  /** grant_type=refresh_token: a new pair; the old refresh token stops working (seen again, the grant ends). */
  refresh(i: { token: string; client: string; resource?: string }): Issued {
    const h = hash(i.token ?? '');
    const f = this.read();
    const reused = f.grants.find((g) => g.previous && same(g.previous, h));
    if (reused) {
      f.grants = f.grants.filter((g) => g !== reused);
      this.write(f);
      this.audit(reused.person, 'mcp.oauth.revoked', { grant: reused.id, client: reused.clientName, why: 'a refresh token was used twice: the grant ended', via: 'claude' }, reused.profile);
      throw new OAuthError('invalid_grant', 'this refresh token was used already; the connection ended: connect again');
    }
    const g = f.grants.find((x) => same(x.refresh, h));
    if (!g || g.refreshUntil <= this.now()) throw new OAuthError('invalid_grant', 'the refresh token is unknown or expired: connect again');
    if (g.client !== i.client) throw new OAuthError('invalid_grant', 'the refresh token belongs to another client');
    if (i.resource && i.resource.replace(/\/+$/, '') !== g.resource) throw new OAuthError('invalid_target', 'resource differs from the grant');
    const t = this.tokens();
    const now = this.now();
    g.previous = g.refresh;
    g.refresh = hash(t.refresh);
    g.access = hash(t.access);
    g.accessUntil = now + ACCESS_TTL_MS;
    g.refreshUntil = Math.min(now + REFRESH_IDLE_MS, g.created + REFRESH_MAX_MS);
    g.lastUsed = now;
    this.write(f);
    this.audit(g.person, 'mcp.oauth.refreshed', { grant: g.id, client: g.clientName, via: 'claude' }, g.profile);
    return this.issued(g, t);
  }

  /** The grant of a live access token (with its last use written at most once a minute). */
  verify(token: string): OAuthGrant | undefined {
    if (!token.startsWith('dopoa_')) return undefined;
    const h = hash(token);
    const f = this.read();
    const g = f.grants.find((x) => same(x.access, h));
    if (!g || g.accessUntil <= this.now()) return undefined;
    const t = this.touched.get(g.id) ?? 0;
    if (this.now() - t > 60_000) { this.touched.set(g.id, this.now()); g.lastUsed = this.now(); this.write(f); }
    return g;
  }

  /** RFC 7009: an access or refresh token, or a grant by its id (Settings). True when a grant ended. */
  revoke(i: { token?: string; grant?: string; profile?: string }, by: string): OAuthGrant | undefined {
    const f = this.read();
    const h = i.token ? hash(i.token) : '';
    const g = f.grants.find((x) => (i.grant ? x.id === i.grant && (!i.profile || x.profile === i.profile) : !!h && (same(x.access, h) || same(x.refresh, h))));
    if (!g) return undefined;
    f.grants = f.grants.filter((x) => x !== g);
    this.write(f);
    this.audit(by, 'mcp.oauth.revoked', { grant: g.id, client: g.clientName, person: g.person, via: i.grant ? 'settings' : 'client' }, g.profile);
    return g;
  }

  /** The live grants of a profile, as Settings lists them (no hashes). */
  list(profile: string): { id: string; person: string; client: string; level: OAuthLevel; scopes: McpScope[]; created: number; lastUsed: number | null; until: number }[] {
    const now = this.now();
    return this.read().grants.filter((g) => g.profile === profile && g.refreshUntil > now)
      .map((g) => ({ id: g.id, person: g.person, client: g.clientName, level: g.level, scopes: levelScopes(g.level), created: g.created, lastUsed: g.lastUsed ?? null, until: g.refreshUntil }));
  }

  /** A person was removed from a profile: their grants there end. */
  dropPerson(profile: string, person: string): number {
    const f = this.read();
    const left = f.grants.filter((g) => !(g.profile === profile && g.person === person));
    const n = f.grants.length - left.length;
    if (n) { f.grants = left; this.write(f); }
    return n;
  }
}

/** RFC 8414 metadata of dop's authorization server at `issuer`. */
export function asMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...OAUTH_LEVELS],
  };
}

/** RFC 9728 metadata of one MCP address. */
export function prMetadata(resource: string, issuer: string) {
  return { resource, authorization_servers: [issuer], scopes_supported: [...OAUTH_LEVELS], bearer_methods_supported: ['header'], resource_name: 'DOP Operator' };
}

// ---------------------------------------------------------------- the sign-in and consent page

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const LEVEL_TEXT: Record<OAuthLevel, [string, string]> = {
  read: ['Read', 'Claude reads what dop shows you: tasks, what waits for approval, findings, health, knowledge, decisions. It changes nothing.'],
  write: ['Read and write', 'Also writes on tasks (a comment, a proposed plan) and opens new tasks. dop plans them under your Policy; nothing is approved this way.'],
  control: ['Control (voice)', 'Also acts as you when you say so: answers dop\'s questions, approves or rejects a waiting step, retries or stops a task, mutes a finding, remembers a fact, turns the kill switch on. Every change is read back to you and done only after you say yes. Your Policy applies exactly as in the dashboard; production steps and anything the dashboard confirms with a click are finished in dop. Never: reading a secret, turning the kill switch off, changing settings.'],
};

/** Haze (the dashboard's default theme, SPEC §11.0a2): foggy blue-grey, deep ink, an amber main button, Golos Text from the dashboard's own fonts. */
const CSS = `@font-face{font-family:"Golos Text";src:url(/fonts/golos-text.woff2) format("woff2");font-weight:400 900;font-style:normal;font-display:swap}
:root{color-scheme:light;--bg:#B7C3C5;--card:#C8D2D3;--fg:#13272E;--muted:#2C4148;--line:#9FB0B3;--edge:#6F868C;--ac:#0E4A53;--pri:#F0C78C;--prih:#E8B96F;--prifg:#13272E;--bad:#7D2817;--sel:#A5BEC2}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 "Golos Text",system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:460px;margin:0 auto;padding:28px 16px}h1{font-size:21px;font-weight:600;margin:0 0 6px}.sub{color:var(--muted);margin:0 0 18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:0 0 14px}
label{display:block;font-weight:600;margin:0 0 12px}label span{display:block;font-weight:400;color:var(--muted);font-size:13px}
input[type=text],input[type=password]{display:block;width:100%;min-height:44px;margin-top:4px;padding:10px 12px;border:1px solid var(--edge);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
input:focus-visible,button:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
.lv{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:0 0 8px;font-weight:400;cursor:pointer;min-height:44px}
.lv:has(input:checked){border-color:var(--ac);background:var(--sel)}.lv:hover{border-color:var(--edge)}.lv b{display:block}.lv small{color:var(--muted);display:block}
.lv input{appearance:none;-webkit-appearance:none;display:inline-grid;place-content:center;flex:none;width:18px;height:18px;margin:2px 0 0;border:1.5px solid var(--muted);border-radius:50%;background:var(--card);cursor:pointer}
.lv input::before{content:"";width:8px;height:8px;border-radius:50%;background:#F2F6F6;transform:scale(0);transition:transform .12s}.lv input:checked{border-color:var(--ac);background:var(--ac)}.lv input:checked::before{transform:scale(1)}
@media (prefers-reduced-motion:reduce){.lv input::before{transition:none}}
.row{display:flex;gap:10px;margin-top:14px}button{flex:1;min-height:44px;padding:11px 14px;border-radius:8px;border:1px solid var(--edge);background:transparent;color:var(--fg);font:inherit;font-weight:600;cursor:pointer}
button:hover{background:var(--sel)}button.pri{background:var(--pri);border-color:var(--pri);color:var(--prifg)}button.pri:hover{background:var(--prih);border-color:var(--prih)}
.err{color:var(--bad);margin:0 0 12px}.kv{color:var(--muted);font-size:13px;margin:0}.kv b{color:var(--fg);font-weight:600}
.brand{font-weight:600;letter-spacing:.02em;color:var(--muted);font-size:13px;margin:0 0 14px}`;

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>${CSS}</style></head><body><main><p class="brand">DOP Operator</p>${body}</main></body></html>`;
}

export function signInPage(o: { flow: string; client: string; host: string; profile: string; error?: string; name?: string }): string {
  return page('Sign in to dop', `<h1>Sign in to dop</h1><p class="sub"><b>${esc(o.client)}</b> (${esc(o.host)}) asks to use dop for you. Sign in first; you choose what it may do next.</p>
${o.error ? `<p class="err" role="alert">${esc(o.error)}</p>` : ''}<form class="card" method="post" action="/oauth/authorize" data-oauth-signin>
<input type="hidden" name="flow" value="${esc(o.flow)}"><input type="hidden" name="step" value="signin">
<label>Profile<span>the dop profile Claude will use</span><input type="text" name="profile" value="${esc(o.profile)}" autocomplete="off" spellcheck="false" required></label>
<label>Name<input type="text" name="name" value="${esc(o.name ?? '')}" autocomplete="username" spellcheck="false" required autofocus></label>
<label>One-time code<span>from your authenticator app</span><input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,8}" required></label>
<div class="row"><button class="pri" type="submit">Sign in</button></div></form>`);
}

export function consentPage(o: { flow: string; client: string; host: string; profile: string; person: string; level: OAuthLevel; loopback: boolean }): string {
  const levels = OAUTH_LEVELS.map((l) => `<label class="lv"><input type="radio" name="level" value="${l}"${l === o.level ? ' checked' : ''} data-level="${l}"><span><b>${esc(LEVEL_TEXT[l][0])}</b><small>${esc(LEVEL_TEXT[l][1])}</small></span></label>`).join('');
  return page('Allow Claude to use dop', `<h1>Allow ${esc(o.client)} to use dop</h1><p class="sub">It acts as you, <b>${esc(o.person)}</b>, in the profile <b>${esc(o.profile)}</b>, with the roles you have there. You can revoke it any time in Settings → Access → Tokens for dop → MCP access.</p>
<form class="card" method="post" action="/oauth/authorize" data-oauth-consent>
<input type="hidden" name="flow" value="${esc(o.flow)}"><input type="hidden" name="step" value="consent">
${levels}
<p class="kv">Answers go to <b>${esc(o.host)}</b>${o.loopback ? ' — a program on your own computer; allow it only if you started it' : ''}. Access lasts an hour and renews while it is used, for 90 days at most.</p>
<div class="row"><button type="submit" name="decision" value="deny">Deny</button><button class="pri" type="submit" name="decision" value="allow" data-oauth-allow>Allow</button></div></form>`);
}

export function errorPage(message: string): string {
  return page('dop: cannot connect', `<h1>Cannot connect</h1><p class="err" role="alert">${esc(message)}</p><p class="sub">Start again from the app that sent you here.</p>`);
}
