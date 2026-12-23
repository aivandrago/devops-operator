/**
 * `dop server receiver`: the public webhook surface on its own (SPEC §11.1.1). It takes only
 * `POST /api/sources/<name>/alertmanager` and forwards it to core's internal API, with the source's own token beside its
 * poller token; core checks both exactly as on its own path. It keeps nothing, opens no database and has no dashboard:
 * the address Alertmanagers reach is not the address people sign in at.
 *
 * It is stateless, so it may run in several replicas: core takes a webhook by the alerts' fingerprints, the same webhook
 * twice changes nothing. Each replica limits what it forwards on its own (a token bucket per source and one for all, 429
 * with Retry-After), and refuses a body over its size limit before core sees it.
 */
import http from 'node:http';
import type net from 'node:net';
import { WEBHOOK_MAX_BYTES } from './alertmanager.js';

/** A token bucket: `burst` at once, refilled at `perSec`. */
export class TokenBucket {
  private tokens: number;
  private at: number;
  constructor(readonly perSec: number, readonly burst: number, now: number) { this.tokens = burst; this.at = now; }
  private fill(now: number): void { this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.perSec); this.at = now; }
  /** 0 when a token is there; else the whole seconds until one is. */
  wait(now: number): number {
    this.fill(now);
    return this.tokens >= 1 ? 0 : Math.max(1, Math.ceil((1 - this.tokens) / this.perSec));
  }
  /** Takes one (after `wait` said 0). */
  take(): void { this.tokens -= 1; }
  /** Back to full: nothing to remember for it. */
  full(now: number): boolean { this.fill(now); return this.tokens >= this.burst; }
}

export interface ReceiverLimits {
  /** Webhooks a second for one source, and at once (default 1 a second, 60 at once: core's own limit). */
  perSource?: { perSec: number; burst: number };
  /** Webhooks a second for all sources together (default 20 a second, 200 at once). */
  global?: { perSec: number; burst: number };
  /** The largest body taken, in bytes (default and at most 1 MiB, core's limit). */
  maxBytes?: number;
}

export const RECEIVER_DEFAULTS = { perSource: { perSec: 1, burst: 60 }, global: { perSec: 20, burst: 200 } } as const;
/** Buckets of so many sources at most are kept; full ones are dropped first. */
const MAX_BUCKETS = 1000;

export interface WebhookReceiverOptions {
  /** Core's internal API, e.g. http://core:8771 (with /w/<profile> when core serves several). */
  core: string;
  /** A poller token with the receiver role (api token add-poller <name> --receiver). */
  token: string;
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body: Buffer; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;
  log?: (s: string) => void;
  limits?: ReceiverLimits;
  now?: () => number;
}

const PATH = /^\/api\/sources\/([a-z0-9][a-z0-9-]{0,62})\/alertmanager$/;

export class WebhookReceiver {
  private server?: http.Server;
  private readonly global: TokenBucket;
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly perSource: { perSec: number; burst: number };
  readonly maxBytes: number;
  constructor(private readonly o: WebhookReceiverOptions) {
    const g = o.limits?.global ?? RECEIVER_DEFAULTS.global;
    this.perSource = o.limits?.perSource ?? RECEIVER_DEFAULTS.perSource;
    for (const [what, l] of [['global', g], ['per source', this.perSource]] as const) {
      if (!(l.perSec > 0) || !(l.burst >= 1)) throw new Error(`receiver limit ${what}: a rate above 0 and a burst of 1 or more`);
    }
    this.global = new TokenBucket(g.perSec, g.burst, this.now());
    this.maxBytes = Math.min(o.limits?.maxBytes ?? WEBHOOK_MAX_BYTES, WEBHOOK_MAX_BYTES);
    if (!(this.maxBytes > 0)) throw new Error('receiver limit maxBytes: above 0');
  }

  private now(): number { return (this.o.now ?? Date.now)(); }

  /** The bucket of one source; a full one of another source makes room when there are too many. */
  private bucket(name: string): TokenBucket {
    let b = this.buckets.get(name);
    if (b) return b;
    if (this.buckets.size >= MAX_BUCKETS) {
      const now = this.now();
      for (const [k, v] of this.buckets) if (v.full(now)) this.buckets.delete(k);
      if (this.buckets.size >= MAX_BUCKETS) this.buckets.delete(this.buckets.keys().next().value!);
    }
    b = new TokenBucket(this.perSource.perSec, this.perSource.burst, this.now());
    this.buckets.set(name, b);
    return b;
  }

  private reply(res: http.ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/healthz' && req.method === 'GET') return this.reply(res, 200, '{"ok":true}');
    if (url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('User-agent: *\nDisallow: /\n'); return; }
    const m = PATH.exec(url.pathname);
    if (!m) return this.reply(res, 404, '{"error":"not found"}');
    if (req.method !== 'POST') return this.reply(res, 405, '{"error":"POST the webhook of the Alertmanager"}', { Allow: 'POST' });
    // the limits come first: a flood is refused here, before core reads a byte of it
    // a refused webhook takes no token from either bucket
    const now = this.now();
    const one = this.bucket(m[1]!);
    const forOne = one.wait(now);
    if (forOne) return this.tooMany(req, res, forOne, `webhooks for source ${m[1]}`);
    const forAll = this.global.wait(now);
    if (forAll) return this.tooMany(req, res, forAll, 'webhooks for all sources');
    one.take();
    this.global.take();
    const auth = req.headers.authorization ?? '';
    if (!/^Bearer\s+\S/i.test(auth)) return this.reply(res, 401, '{"error":"the token of this source is needed"}', { 'WWW-Authenticate': 'Bearer' });
    if (Number(req.headers['content-length'] ?? 0) > this.maxBytes) return this.tooLarge(res);
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > this.maxBytes) return this.tooLarge(res);
      parts.push(c as Buffer);
    }
    const f = this.o.fetch ?? ((u, i) => fetch(u, i));
    try {
      const r = await f(`${this.o.core.replace(/\/+$/, '')}/api/internal/receiver/sources/${m[1]}/alertmanager`, {
        method: 'POST', body: Buffer.concat(parts), signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${this.o.token}`, 'X-DOP-Source-Authorization': auth, 'Content-Type': 'application/json' },
      });
      const text = await r.text();
      // a refusal of the receiver's own token is core's business, not the sender's: the sender sees a plain 502
      if (r.status === 401 && !text.includes('source')) { this.o.log?.('core refused the receiver token'); return this.reply(res, 502, '{"error":"core is not reachable"}'); }
      return this.reply(res, r.status, text, r.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : r.status === 429 ? { 'Retry-After': '5' } : {});
    } catch (e) {
      this.o.log?.(`core: ${(e as Error).message}`);
      return this.reply(res, 502, '{"error":"core is not reachable"}');
    }
  }

  private tooMany(req: http.IncomingMessage, res: http.ServerResponse, after: number, what: string): void {
    req.resume();
    this.reply(res, 429, JSON.stringify({ error: `too many ${what}: retry in ${after} s` }), { 'Retry-After': String(after) });
  }

  private tooLarge(res: http.ServerResponse): void {
    // the rest of the body is not read: the connection closes after the answer
    this.reply(res, 413, JSON.stringify({ error: `body too large: at most ${this.maxBytes} bytes` }), { Connection: 'close' });
  }

  async listen(port: number, host = '127.0.0.1'): Promise<net.AddressInfo> {
    const server = http.createServer((req, res) => { this.handle(req, res).catch(() => { if (!res.headersSent) this.reply(res, 500, '{"error":"internal error"}'); else res.end(); }); });
    // a sender that dribbles its headers or body is cut off
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
    return server.address() as net.AddressInfo;
  }

  async close(): Promise<void> { await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r())); }
}
