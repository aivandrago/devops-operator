/**
 * A remote dop, as a signed-in person's terminal reaches it: the device sign-in (start, poll), calls with the access
 * token, a refresh when it is about to end, and the live event streams (SSE) with reconnects.
 *
 * Only a device session is ever used: no API token, no DOP_TOKEN. A refresh is done once at a time (two at once would
 * look like a stolen refresh token and end the session), and a refresh another dop process of this computer did is
 * picked up from the store first.
 */
import { CredStore, normUrl, type Saved } from './creds.js';

export const VERSION = '1.10.0';

export class HttpErr extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** The session ended or was revoked: sign in again. */
export class SignInNeeded extends Error {}

type Fetch = typeof fetch;

export interface RemoteOptions {
  url: string;
  creds: CredStore;
  fetch?: Fetch;
  now?: () => number;
  /** One request's limit (ms); a slow link gets 30 s. */
  timeoutMs?: number;
}

const ua = () => `dop-tui/${VERSION} (${process.platform}; ${process.arch})`;

async function asJson(r: Response): Promise<unknown> {
  const t = await r.text();
  try { return t ? JSON.parse(t) : null; } catch { return { error: t.slice(0, 300) }; }
}

/** The device sign-in, before there is a session: start, then poll until the person confirms. */
export async function deviceStart(url: string, device: string, f: Fetch = fetch): Promise<{ deviceCode: string; userCode: string; expiresIn: number; interval: number }> {
  const r = await f(`${normUrl(url)}/api/device/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': ua() }, body: JSON.stringify({ device }), signal: AbortSignal.timeout(30_000) });
  const j = await asJson(r) as Record<string, unknown>;
  if (r.status === 404 || r.status === 401) throw new HttpErr(404, 'this dop has no device sign-in (it is older than 1.1, or nobody signs in with a code there)');
  if (!r.ok) throw new HttpErr(r.status, String(j?.error ?? `HTTP ${r.status}`));
  return j as never;
}

export type PollResult = { status: 'pending'; interval: number } | { status: 'slow_down'; interval: number } | { status: 'denied' } | { status: 'expired' } | ({ status: 'ok' } & Omit<Saved, 'url'>);

export async function devicePoll(url: string, deviceCode: string, f: Fetch = fetch): Promise<PollResult> {
  const r = await f(`${normUrl(url)}/api/device/token`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': ua() }, body: JSON.stringify({ deviceCode }), signal: AbortSignal.timeout(30_000) });
  const j = await asJson(r) as Record<string, unknown>;
  if (!r.ok) throw new HttpErr(r.status, String(j?.error ?? `HTTP ${r.status}`));
  return j as PollResult;
}

export class Remote {
  readonly url: string;
  /**
   * The profile the calls go to (`/w/<name>`, set by the profile picker), or '' for the address signed in to. The
   * session stays the one of `url`: refresh and logout always go there.
   */
  prefix = '';
  private saved: Saved;
  private refreshing?: Promise<void>;
  private readonly f: Fetch;
  private readonly now: () => number;

  constructor(private readonly o: RemoteOptions) {
    this.url = normUrl(o.url);
    const s = o.creds.load(this.url);
    if (!s) throw new SignInNeeded(`not signed in to ${this.url}: dop login ${this.url}`);
    this.saved = s;
    this.f = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
  }

  /**
   * Where the calls go now: the address with the profile picked. A session signed in at `<origin>/w/<name>` switches
   * to `<origin>/w/<other>`, not to `/w/<name>/w/<other>`.
   */
  get base(): string { return this.prefix ? `${this.url.replace(/\/w\/[^/]+$/, '')}${this.prefix}` : this.url; }

  get who(): { name: string; device: string; session: string } { return { name: this.saved.name, device: this.saved.device, session: this.saved.session }; }

  private async refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      // another dop of this computer may have refreshed already: its pair is the one that works now
      const stored = this.o.creds.load(this.url);
      if (stored && stored.refresh !== this.saved.refresh) { this.saved = stored; if (stored.accessUntil - this.now() > 60_000) return; }
      const r = await this.f(`${this.url}/api/device/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': ua() }, body: JSON.stringify({ refresh: this.saved.refresh }), signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000) });
      const j = await asJson(r) as Record<string, unknown>;
      if (r.status === 401 || r.status === 400) throw new SignInNeeded(String(j?.error ?? 'the session ended; sign in again: dop login'));
      if (!r.ok) throw new HttpErr(r.status, String(j?.error ?? `HTTP ${r.status}`));
      this.saved = { ...this.saved, ...(j as Partial<Saved>), url: this.url };
      this.o.creds.save(this.saved);
    })().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async access(): Promise<string> {
    if (this.saved.accessUntil - this.now() < 60_000) await this.refresh();
    return this.saved.access;
  }

  /** A call as the signed-in person: JSON in, JSON out; 401 refreshes once. */
  async call<T = any>(method: string, path: string, body?: unknown, signal?: AbortSignal, headers?: (text: string) => Record<string, string>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.access();
      const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.o.timeoutMs ?? 30_000)]) : AbortSignal.timeout(this.o.timeoutMs ?? 30_000);
      const r = await this.f(`${this.base}${path}`, {
        method, signal: sig,
        // `headers`: more headers made from the exact body sent (a signature over it; made again on a retry)
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': ua(), Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(headers ? headers(body !== undefined ? JSON.stringify(body) : '') : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (r.status === 401 && attempt === 0) { this.saved.accessUntil = 0; continue; }
      const j = await asJson(r) as Record<string, unknown>;
      if (r.status === 401) throw new SignInNeeded(String(j?.error ?? 'signed out'));
      if (!r.ok) throw new HttpErr(r.status, String(j?.error ?? `HTTP ${r.status}`));
      return j as T;
    }
  }

  /** End this terminal's session on the server, and forget it here. */
  async logout(): Promise<void> {
    const was = this.prefix;
    this.prefix = '';
    try { await this.call('POST', '/api/device/logout', {}); } finally { this.prefix = was; this.o.creds.remove(this.url); }
  }

  /**
   * An event stream (SSE) until `signal` ends: each event to `on`; reconnects after a drop with the last id, waiting
   * longer each time (1 s up to 30 s). `state` says whether it is connected.
   */
  async stream(path: string, on: (event: string, data: string, id?: string) => void, signal: AbortSignal, state?: (live: boolean, why?: string) => void): Promise<void> {
    let last: string | undefined;
    let wait = 1000;
    while (!signal.aborted) {
      try {
        const token = await this.access();
        const r = await this.f(`${this.base}${path}`, { signal, headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', 'User-Agent': ua(), ...(last ? { 'Last-Event-ID': last } : {}) } });
        if (r.status === 401) { this.saved.accessUntil = 0; throw new HttpErr(401, 'signed out'); }
        if (!r.ok || !r.body) throw new HttpErr(r.status, `HTTP ${r.status}`);
        state?.(true);
        wait = 1000;
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        // a stream that sends nothing (not even its ping every 25 s) for a minute is gone
        let quiet: ReturnType<typeof setTimeout> | undefined;
        const arm = () => { clearTimeout(quiet); quiet = setTimeout(() => { void reader.cancel().catch(() => undefined); }, 60_000); };
        arm();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            arm();
            buf += dec.decode(value, { stream: true });
            let i: number;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              let ev = 'message';
              let id: string | undefined;
              const data: string[] = [];
              for (const line of block.split('\n')) {
                if (line.startsWith('event:')) ev = line.slice(6).trim();
                else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
                else if (line.startsWith('id:')) id = line.slice(3).trim();
              }
              if (id) last = id;
              if (data.length) on(ev, data.join('\n'), id);
            }
          }
        } finally { clearTimeout(quiet); }
        if (signal.aborted) return;
        state?.(false, 'the stream ended; connecting again');
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof SignInNeeded) { state?.(false, e.message); throw e; }
        state?.(false, (e as Error).message);
      }
      await new Promise((r) => { const t = setTimeout(r, wait); signal.addEventListener('abort', () => { clearTimeout(t); r(undefined); }, { once: true }); });
      wait = Math.min(wait * 2, 30_000);
    }
  }
}
