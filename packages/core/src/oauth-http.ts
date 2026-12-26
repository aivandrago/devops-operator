/**
 * The HTTP side of dop's OAuth server (oauth.ts): the well-known documents, /oauth/register, /oauth/authorize (the
 * sign-in and consent page, a browser page), /oauth/token and /oauth/revoke (server to server, from Anthropic's
 * servers for the Claude apps). It answers at the root address only, the same for every profile.
 */
import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import { FLOW_TTL_MS, OAuthError, asMetadata, consentPage, errorPage, isLevel, levelOf, prMetadata, redirectMatches, signInPage, type OAuthLevel, type OAuthStore } from './oauth.js';

/** What the OAuth pages need of one profile. */
export interface OAuthProfile {
  name: string;
  aliases: string[];
  /** The person's name and one-time code, as POST /api/session checks them; undefined: no sign-in with a code here. */
  signIn?: (name: string, code: string) => { ok: true; name: string } | { ok: false; why: string };
  audit(actor: string, kind: string, data: Record<string, unknown>): void;
}

export interface OAuthHttpDeps {
  store: OAuthStore;
  profiles(): OAuthProfile[];
  /** The issuer and the root of the MCP addresses: DOP_OAUTH_ISSUER, else the address the request came to. */
  issuer(req: http.IncomingMessage): string;
  /** Rate limits (the first profile's quota store). */
  quota(key: string, burst: number, perSecond: number): boolean;
  now?: () => number;
}

interface Flow {
  client: string; clientName: string; redirect: string; state?: string; challenge: string; resource: string; scope?: string;
  /** The profile a /w/<profile> address names: fixed. */
  fixed?: string;
  person?: string; profile?: string; until: number;
}

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};

export class OAuthHttp {
  private readonly flows = new Map<string, Flow>();
  private readonly misses = new Map<string, number[]>();
  constructor(private readonly d: OAuthHttpDeps) {}
  private now(): number { return (this.d.now ?? Date.now)(); }

  /** The MCP addresses this server answers: the root one and one per profile. */
  private resources(iss: string): Map<string, string | undefined> {
    const m = new Map<string, string | undefined>([[`${iss}/api/mcp`, undefined]]);
    for (const p of this.d.profiles()) m.set(`${iss}/w/${p.name}/api/mcp`, p.name);
    return m;
  }

  private ip(req: http.IncomingMessage): string {
    const f = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim();
    return f || req.socket.remoteAddress || '?';
  }

  private json(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache', ...extra });
    res.end(JSON.stringify(body));
  }

  private page(res: http.ServerResponse, status: number, html: string): void { res.writeHead(status, PAGE_HEADERS); res.end(html); }

  private async raw(req: http.IncomingMessage, max = 32 * 1024): Promise<string> {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > max) throw new OAuthError('invalid_request', 'the body is too large', 413); parts.push(c as Buffer); }
    return Buffer.concat(parts).toString('utf8');
  }

  /** A form (application/x-www-form-urlencoded, as RFC 6749 says) or, for registration, JSON. */
  private async form(req: http.IncomingMessage): Promise<Record<string, string>> {
    const text = await this.raw(req);
    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    if (type.startsWith('application/json')) {
      let v: unknown;
      try { v = JSON.parse(text || '{}'); } catch { throw new OAuthError('invalid_request', 'the body is not JSON'); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new OAuthError('invalid_request', 'the body is not a JSON object');
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, typeof x === 'string' ? x : JSON.stringify(x)]));
    }
    return Object.fromEntries(new URLSearchParams(text));
  }

  /** True when the path is the OAuth server's; the answer is written. */
  handles(p: string): boolean { return p.startsWith('/.well-known/oauth-') || p.startsWith('/oauth/'); }

  async answer(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const p = url.pathname;
    const method = req.method ?? 'GET';
    const iss = this.d.issuer(req);
    try {
      if (p === '/.well-known/oauth-authorization-server' || p.startsWith('/.well-known/oauth-authorization-server/')) {
        if (method !== 'GET' && method !== 'HEAD') return this.json(res, 405, { error: 'GET' });
        return this.json(res, 200, asMetadata(iss), { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
      }
      if (p === '/.well-known/oauth-protected-resource' || p.startsWith('/.well-known/oauth-protected-resource/')) {
        if (method !== 'GET' && method !== 'HEAD') return this.json(res, 405, { error: 'GET' });
        const rest = p.slice('/.well-known/oauth-protected-resource'.length) || '/api/mcp';
        const resource = `${iss}${rest}`;
        if (!this.resources(iss).has(resource)) return this.json(res, 404, { error: 'not found' });
        return this.json(res, 200, prMetadata(resource, iss), { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
      }
      if (p === '/oauth/register') return await this.register(req, res, method);
      if (p === '/oauth/authorize') return method === 'POST' ? await this.authorizePost(req, res, iss) : method === 'GET' ? this.authorizeGet(res, url, iss) : this.json(res, 405, { error: 'GET or POST' });
      if (p === '/oauth/token') return await this.token(req, res, method);
      if (p === '/oauth/revoke') return await this.revoke(req, res, method);
      return this.json(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof OAuthError) return this.json(res, e.status, { error: e.code, error_description: e.message });
      throw e;
    }
  }

  private async register(req: http.IncomingMessage, res: http.ServerResponse, method: string): Promise<void> {
    if (method !== 'POST') return this.json(res, 405, { error: 'POST' });
    if (!this.d.quota(`oauth-register:${this.ip(req)}`, 20, 20 / 3600)) return this.json(res, 429, { error: 'slow_down', error_description: 'at most 20 registrations an hour from one address' }, { 'Retry-After': '60' });
    const text = await this.raw(req);
    let meta: unknown;
    try { meta = JSON.parse(text || '{}'); } catch { throw new OAuthError('invalid_client_metadata', 'the body is not JSON'); }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new OAuthError('invalid_client_metadata', 'the body is not a JSON object');
    const c = this.d.store.register(meta as Record<string, unknown>);
    for (const x of this.d.profiles().slice(0, 1)) x.audit('api', 'mcp.oauth.client', { client: c.id.slice(0, 12), name: c.name, redirects: c.redirects.map((r) => { try { return new URL(r).host; } catch { return '?'; } }) });
    return this.json(res, 201, { client_id: c.id, client_id_issued_at: Math.floor(c.created / 1000), client_name: c.name, redirect_uris: c.redirects,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
  }

  /** Back to the client with an error, as RFC 6749 §4.1.2.1 says (only once the redirect URI is known to be the client's). */
  private back(res: http.ServerResponse, redirect: string, q: Record<string, string | undefined>): void {
    const u = new URL(redirect);
    for (const [k, v] of Object.entries(q)) if (v !== undefined) u.searchParams.set(k, v);
    res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' });
    res.end();
  }

  private authorizeGet(res: http.ServerResponse, url: URL, iss: string): void {
    const q = (k: string) => url.searchParams.get(k) ?? undefined;
    const client = this.d.store.client(q('client_id') ?? '');
    if (!client) return this.page(res, 400, errorPage('This app is not registered with dop (an unknown client_id).'));
    const redirect = q('redirect_uri') ?? (client.redirects.length === 1 ? client.redirects[0]! : '');
    if (!redirect || !redirectMatches(client.redirects, redirect)) return this.page(res, 400, errorPage('The return address (redirect_uri) is not one this app registered.'));
    const state = q('state');
    if (q('response_type') !== 'code') return this.back(res, redirect, { error: 'unsupported_response_type', error_description: 'response_type code only', state, iss });
    const challenge = q('code_challenge') ?? '';
    if (q('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return this.back(res, redirect, { error: 'invalid_request', error_description: 'PKCE with code_challenge_method S256 is required', state, iss });
    const all = this.resources(iss);
    const resource = (q('resource') ?? `${iss}/api/mcp`).replace(/\/+$/, '');
    if (!all.has(resource)) return this.back(res, redirect, { error: 'invalid_target', error_description: `resource is not an MCP address of this dop (${iss}/api/mcp)`, state, iss });
    const fixed = all.get(resource);
    for (const [k, v] of this.flows) if (v.until <= this.now()) this.flows.delete(k);
    if (this.flows.size > 1000) return this.page(res, 429, errorPage('Too many sign-ins are open; try again in a few minutes.'));
    const id = randomBytes(18).toString('base64url');
    this.flows.set(id, { client: client.id, clientName: client.name, redirect, challenge, resource, ...(state !== undefined ? { state } : {}), ...(q('scope') ? { scope: q('scope') } : {}), ...(fixed ? { fixed } : {}), until: this.now() + FLOW_TTL_MS });
    const first = this.d.profiles()[0]?.name ?? '';
    return this.page(res, 200, signInPage({ flow: id, client: client.name, host: new URL(redirect).host, profile: fixed ?? first }));
  }

  private async authorizePost(req: http.IncomingMessage, res: http.ServerResponse, iss: string): Promise<void> {
    // a form of this page only: another site cannot post it (the flow id is random as well)
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      let ok = false;
      try { ok = new URL(origin).host === String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0]!.trim() || new URL(origin).origin === iss; } catch { /* refused */ }
      if (!ok) return this.page(res, 403, errorPage('This form is sent only from dop\'s own page.'));
    }
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']))) return this.page(res, 403, errorPage('This form is sent only from dop\'s own page.'));
    const f = await this.form(req);
    const flow = this.flows.get(f.flow ?? '');
    if (!flow || flow.until <= this.now()) return this.page(res, 400, errorPage('This sign-in is older than ten minutes or was used; start again from the app.'));
    const host = new URL(flow.redirect).host;
    const loop = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(flow.redirect);
    if (f.step === 'signin') {
      const ip = this.ip(req);
      const misses = (this.misses.get(ip) ?? []).filter((t) => t > this.now() - 10 * 60_000);
      const again = (error: string, status = 401) => this.page(res, status, signInPage({ flow: f.flow!, client: flow.clientName, host, profile: f.profile ?? '', name: f.name ?? '', error }));
      if (misses.length >= 20) return again('Too many tries; wait ten minutes.', 429);
      const miss = (why: string, p?: OAuthProfile) => { this.misses.set(ip, [...misses, this.now()]); p?.audit('api', 'api.signin.refused', { why, via: 'oauth', ...(f.name ? { name: f.name.slice(0, 64) } : {}) }); return again('Wrong profile, name or code.'); };
      const want = String(f.profile ?? '').trim().toLowerCase();
      const prof = this.d.profiles().find((x) => x.name === want || x.aliases.includes(want));
      if (!prof) return miss('profile');
      if (flow.fixed && prof.name !== flow.fixed) return again(`This connector address is for the profile ${flow.fixed}.`, 400);
      if (!prof.signIn) return again('Sign-in with a one-time code is not set up in this profile; use an MCP token instead (docs/mcp.md).', 400);
      const r = prof.signIn(String(f.name ?? '').trim(), String(f.code ?? '').replace(/\s+/g, ''));
      if (!r.ok) return miss(r.why, prof);
      prof.audit(r.name, 'api.signin', { via: 'oauth', client: flow.clientName });
      flow.person = r.name;
      flow.profile = prof.name;
      return this.page(res, 200, consentPage({ flow: f.flow!, client: flow.clientName, host, profile: prof.name, person: r.name, level: levelOf(flow.scope), loopback: loop }));
    }
    if (f.step === 'consent') {
      if (!flow.person || !flow.profile) return this.page(res, 400, errorPage('Sign in first.'));
      this.flows.delete(f.flow!);
      const prof = this.d.profiles().find((x) => x.name === flow.profile);
      if (f.decision !== 'allow') {
        prof?.audit(flow.person, 'mcp.oauth.denied', { client: flow.clientName, via: 'claude' });
        return this.back(res, flow.redirect, { error: 'access_denied', error_description: 'the person did not allow it', state: flow.state, iss });
      }
      const level: OAuthLevel = isLevel(f.level) ? f.level : 'read';
      const code = this.d.store.code({ client: flow.client, redirect: flow.redirect, challenge: flow.challenge, resource: flow.resource, person: flow.person, profile: flow.profile, level });
      prof?.audit(flow.person, 'mcp.oauth.allowed', { client: flow.clientName, level, resource: flow.resource, via: 'claude' });
      return this.back(res, flow.redirect, { code, state: flow.state, iss });
    }
    return this.page(res, 400, errorPage('An unknown step.'));
  }

  private async token(req: http.IncomingMessage, res: http.ServerResponse, method: string): Promise<void> {
    if (method !== 'POST') return this.json(res, 405, { error: 'invalid_request', error_description: 'POST' });
    if (!this.d.quota(`oauth-token:${this.ip(req)}`, 60, 1)) return this.json(res, 429, { error: 'slow_down', error_description: 'too many token requests' }, { 'Retry-After': '5' });
    const f = await this.form(req);
    if (f.client_secret) throw new OAuthError('invalid_client', 'dop registers public clients only: no client_secret', 401);
    const client = f.client_id ?? '';
    if (!client || !this.d.store.client(client)) throw new OAuthError('invalid_client', 'unknown client_id', 401);
    if (f.grant_type === 'authorization_code') {
      return this.json(res, 200, this.d.store.exchange({ code: f.code ?? '', client, redirect: f.redirect_uri ?? '', verifier: f.code_verifier ?? '', ...(f.resource ? { resource: f.resource } : {}) }));
    }
    if (f.grant_type === 'refresh_token') return this.json(res, 200, this.d.store.refresh({ token: f.refresh_token ?? '', client, ...(f.resource ? { resource: f.resource } : {}) }));
    throw new OAuthError('unsupported_grant_type', 'authorization_code or refresh_token');
  }

  private async revoke(req: http.IncomingMessage, res: http.ServerResponse, method: string): Promise<void> {
    if (method !== 'POST') return this.json(res, 405, { error: 'invalid_request', error_description: 'POST' });
    const f = await this.form(req);
    // RFC 7009: the answer is 200 whether or not the token was known
    if (f.token) this.d.store.revoke({ token: f.token }, 'client');
    return this.json(res, 200, {});
  }
}
