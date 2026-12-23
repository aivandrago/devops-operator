/**
 * A small MCP client (SPEC §5.3 a): the operator calls other tool servers. JSON-RPC 2.0, protocol 2025-11-25:
 * `initialize`, `tools/list`, `tools/call`. Two transports:
 * - Streamable HTTP: every message is a POST; the answer is JSON or an SSE stream that carries it. Redirects are never
 *   followed, so a credential goes only to the address a person configured.
 * - stdio: newline-delimited JSON over a process's stdin and stdout. The process is a long exec in the task's worker
 *   (worker.ts `attach`), never a child of core.
 * Every answer is size-limited and every request has a timeout. What the server says is data, never instructions.
 */
import { buildInfo } from './build-info.js';

export const MCP_PROTOCOL_VERSION = '2025-11-25';
/** Versions an answer to `initialize` may name; older ones lack Streamable HTTP. */
export const MCP_ACCEPTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

export type McpErrorCode = 'timeout' | 'too-large' | 'protocol' | 'transport' | 'server' | 'closed' | 'refused';

export class McpError extends Error {
  constructor(readonly code: McpErrorCode, message: string) {
    super(message);
    this.name = 'McpError';
  }
}

export interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpTransport {
  /** Send one request and resolve with the response of the same id. */
  request(msg: JsonRpcMessage & { id: number }, signal: AbortSignal): Promise<JsonRpcMessage>;
  notify(msg: JsonRpcMessage): Promise<void>;
  /** The version agreed in `initialize` (HTTP sends it as a header from then on). */
  agreed?(version: string): void;
  close(): Promise<void>;
}

export interface McpToolInfo { name: string; description: string; inputSchema: unknown }
export interface McpCallResult { text: string; isError: boolean; bytes: number }

export const DEFAULT_MAX_BYTES = 1024 * 1024;

// ---------------------------------------------------------------- the client

export class McpClient {
  private next = 0;
  server?: { name: string; version: string; protocolVersion: string };

  constructor(private readonly t: McpTransport, private readonly o: { timeoutMs?: number } = {}) {}

  private async call(method: string, params: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const id = ++this.next;
    const ms = this.o.timeoutMs ?? 60_000;
    const timer = AbortSignal.timeout(ms);
    const s = signal ? AbortSignal.any([signal, timer]) : timer;
    let res: JsonRpcMessage;
    try {
      // a transport that does not watch the signal still cannot keep us waiting
      res = await new Promise<JsonRpcMessage>((resolve, reject) => {
        const stop = () => reject(s.reason as Error);
        if (s.aborted) return stop();
        s.addEventListener('abort', stop, { once: true });
        this.t.request({ jsonrpc: '2.0', id, method, params }, s).then(resolve, reject).finally(() => s.removeEventListener('abort', stop));
      });
    } catch (e) {
      if (timer.aborted || (e as Error).name === 'TimeoutError') {
        // tell the server to stop working on it; it may not listen
        void this.t.notify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'timeout' } }).catch(() => undefined);
        throw new McpError('timeout', `${method}: no answer in ${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`}`);
      }
      if (signal?.aborted) throw new McpError('closed', `${method}: stopped`);
      if (e instanceof McpError) throw e;
      throw new McpError('transport', `${method}: ${(e as Error).message}`);
    }
    if (res.error) throw new McpError('server', `${method}: ${String(res.error.message ?? 'error').slice(0, 500)} (${res.error.code})`);
    if (!res.result || typeof res.result !== 'object') throw new McpError('protocol', `${method}: the answer has no result`);
    return res.result as Record<string, unknown>;
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    const r = await this.call('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'devops-operator', version: buildInfo().version },
    }, signal);
    const v = String(r.protocolVersion ?? '');
    if (!MCP_ACCEPTED_VERSIONS.includes(v)) throw new McpError('protocol', `the server speaks MCP ${v || '(no version)'}; this client speaks ${MCP_ACCEPTED_VERSIONS.join(', ')}`);
    const info = (r.serverInfo ?? {}) as { name?: unknown; version?: unknown };
    this.server = { name: String(info.name ?? ''), version: String(info.version ?? ''), protocolVersion: v };
    this.t.agreed?.(v);
    await this.t.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  /** All tools, page by page (at most 20 pages and 1000 tools). */
  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    const out: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await this.call('tools/list', cursor ? { cursor } : {}, signal);
      if (!Array.isArray(r.tools)) throw new McpError('protocol', 'tools/list: no tools in the answer');
      for (const t of r.tools as Record<string, unknown>[]) {
        if (typeof t?.name !== 'string' || !t.name) continue;
        out.push({ name: t.name, description: typeof t.description === 'string' ? t.description : '', inputSchema: t.inputSchema ?? { type: 'object' } });
        if (out.length >= 1000) return out;
      }
      cursor = typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor) break;
    }
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    const r = await this.call('tools/call', { name, arguments: args }, signal);
    const text = resultText(r);
    return { text, isError: r.isError === true, bytes: Buffer.byteLength(text) };
  }

  close(): Promise<void> { return this.t.close(); }
}

/** The text of a tools/call result: text parts as they are, resources by their text, other content named only. */
export function resultText(r: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const c of Array.isArray(r.content) ? (r.content as Record<string, unknown>[]) : []) {
    if (c?.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c?.type === 'resource' && c.resource && typeof (c.resource as { text?: unknown }).text === 'string') parts.push((c.resource as { text: string }).text);
    else if (c?.type === 'resource_link') parts.push(`[resource ${String(c.uri ?? '')}]`);
    else parts.push(`[${String(c?.type ?? 'unknown')} content left out]`);
  }
  if (!parts.length && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  return parts.join('\n');
}

// ---------------------------------------------------------------- Streamable HTTP

export type McpFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'manual'; signal: AbortSignal }) => Promise<Response>;

export interface HttpTransportOptions {
  fetch?: McpFetch;
  /** The Authorization header value; sent only to `url`, the server's own address. */
  authorization?: string;
  maxBytes?: number;
}

/** Read a body, refusing more than `max` bytes. */
async function readCapped(res: Response, max: number, onChunk?: (text: string) => boolean): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let n = 0;
  let out = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) throw new McpError('too-large', `the answer is over ${max} bytes`);
      const s = dec.decode(value, { stream: true });
      out += s;
      if (onChunk?.(s)) break;
    }
    return out + dec.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class HttpTransport implements McpTransport {
  private session?: string;
  private version?: string;
  private readonly origin: string;

  constructor(private readonly url: string, private readonly o: HttpTransportOptions = {}) {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new McpError('refused', `${url}: only http and https`);
    this.origin = u.origin;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
      ...(this.session ? { 'mcp-session-id': this.session } : {}),
      ...(this.o.authorization && new URL(this.url).origin === this.origin ? { authorization: this.o.authorization } : {}),
    };
  }

  private async post(body: JsonRpcMessage, signal: AbortSignal): Promise<Response> {
    const res = await (this.o.fetch ?? (fetch as unknown as McpFetch))(this.url, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new McpError('refused', `${this.origin} answered with a redirect (HTTP ${res.status}); it is not followed: the credential goes only to the configured address`);
    }
    if (res.status === 401 || res.status === 403) { await res.body?.cancel().catch(() => undefined); throw new McpError('refused', `${this.origin} refused the credential (HTTP ${res.status})`); }
    if (res.status === 404 && this.session) { await res.body?.cancel().catch(() => undefined); throw new McpError('closed', `${this.origin}: the MCP session ended (HTTP 404)`); }
    if (!res.ok) { await res.body?.cancel().catch(() => undefined); throw new McpError('transport', `${this.origin}: HTTP ${res.status}`); }
    const sid = res.headers.get('mcp-session-id');
    if (sid && /^[\x21-\x7e]{1,256}$/.test(sid) && !this.session) this.session = sid;
    return res;
  }

  agreed(version: string): void { this.version = version; }

  async request(msg: JsonRpcMessage & { id: number }, signal: AbortSignal): Promise<JsonRpcMessage> {
    const res = await this.post(msg, signal);
    const max = this.o.maxBytes ?? DEFAULT_MAX_BYTES;
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream')) {
      let found: JsonRpcMessage | undefined;
      let buf = '';
      const take = (event: string) => {
        const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data) return;
        try {
          const m = JSON.parse(data) as JsonRpcMessage;
          if (m && m.id === msg.id && (m.result !== undefined || m.error !== undefined)) found = m;
        } catch { /* not JSON: skipped */ }
      };
      await readCapped(res, max, (chunk) => {
        buf += chunk;
        let at: number;
        while ((at = buf.search(/\r?\n\r?\n/)) >= 0) {
          const m = /\r?\n\r?\n/.exec(buf.slice(at))!;
          take(buf.slice(0, at));
          buf = buf.slice(at + m[0].length);
          if (found) return true;
        }
        return false;
      });
      if (!found && buf.trim()) take(buf);
      if (!found) throw new McpError('protocol', 'the event stream ended without the answer');
      return found;
    }
    const text = await readCapped(res, max);
    let j: unknown;
    try { j = JSON.parse(text); } catch { throw new McpError('protocol', `${this.origin}: the answer is not JSON`); }
    const all = (Array.isArray(j) ? j : [j]) as JsonRpcMessage[];
    const hit = all.find((m) => m && m.id === msg.id);
    if (!hit) throw new McpError('protocol', 'the answer is for another request');
    return hit;
  }

  async notify(msg: JsonRpcMessage): Promise<void> {
    const res = await this.post(msg, AbortSignal.timeout(15_000));
    await res.body?.cancel().catch(() => undefined);
  }

  async close(): Promise<void> {
    if (!this.session) return;
    try {
      const res = await (this.o.fetch ?? (fetch as unknown as McpFetch))(this.url, { method: 'DELETE', headers: this.headers(), redirect: 'manual', signal: AbortSignal.timeout(5000) });
      await res.body?.cancel().catch(() => undefined);
    } catch { /* the session ends on its own */ }
    this.session = undefined;
  }
}

// ---------------------------------------------------------------- stdio

/** A process with open stdin and stdout: a long exec in the task's worker (docker.ts AttachedExec), or a test double. */
export interface StdioPipe {
  write(b: Buffer): void;
  end(): void;
  onStdout(cb: (b: Buffer) => void): void;
  /** Resolves when the process ends, with what it wrote to stderr. */
  closed: Promise<string>;
}

export class StdioTransport implements McpTransport {
  private readonly pending = new Map<number, { resolve: (m: JsonRpcMessage) => void; reject: (e: Error) => void }>();
  private buf = '';
  /** A line longer than the limit is skipped up to its end. */
  private skipping = false;
  private gone?: McpError;

  constructor(private readonly pipe: StdioPipe, private readonly o: { maxBytes?: number } = {}) {
    pipe.onStdout((b) => this.data(b.toString('utf8')));
    void pipe.closed.then((stderr) => {
      const tail = stderr.trim().slice(-300);
      this.fail(new McpError('closed', `the server stopped${tail ? `: ${tail}` : ''}`), true);
    }, () => this.fail(new McpError('closed', 'the server stopped'), true));
  }

  private fail(e: McpError, final = false): void {
    if (final) this.gone = e;
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  private data(s: string): void {
    const max = this.o.maxBytes ?? DEFAULT_MAX_BYTES;
    let rest = s;
    while (rest.length) {
      const nl = rest.indexOf('\n');
      if (this.skipping) {
        if (nl < 0) return;
        this.skipping = false;
        rest = rest.slice(nl + 1);
        continue;
      }
      if (nl < 0) {
        this.buf += rest;
        if (Buffer.byteLength(this.buf) > max) {
          // the answer is too big to keep: whoever waits gets an error, and the rest of the line is dropped
          this.buf = '';
          this.skipping = true;
          this.fail(new McpError('too-large', `the answer is over ${max} bytes`));
        }
        return;
      }
      const line = this.buf + rest.slice(0, nl);
      this.buf = '';
      rest = rest.slice(nl + 1);
      if (Buffer.byteLength(line) > max) { this.fail(new McpError('too-large', `the answer is over ${max} bytes`)); continue; }
      this.line(line.trim());
    }
  }

  private line(line: string): void {
    if (!line) return;
    let m: JsonRpcMessage;
    try { m = JSON.parse(line) as JsonRpcMessage; } catch { return; } // a stray log line is not ours
    if (!m || typeof m !== 'object') return;
    if (m.method && m.id !== undefined && m.id !== null) {
      // the server asks us something: we offer no capabilities, so only ping is answered
      const reply: JsonRpcMessage = m.method === 'ping'
        ? { jsonrpc: '2.0', id: m.id, result: {} }
        : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported by this client' } };
      this.send(reply);
      return;
    }
    if (typeof m.id === 'number' && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.resolve(m);
    }
  }

  private send(m: JsonRpcMessage): void {
    if (this.gone) throw this.gone;
    this.pipe.write(Buffer.from(JSON.stringify(m) + '\n', 'utf8'));
  }

  request(msg: JsonRpcMessage & { id: number }, signal: AbortSignal): Promise<JsonRpcMessage> {
    return new Promise((resolve, reject) => {
      if (this.gone) return reject(this.gone);
      if (signal.aborted) return reject(signal.reason as Error);
      const onAbort = () => { this.pending.delete(msg.id); reject(signal.reason as Error); };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(msg.id, {
        resolve: (m) => { signal.removeEventListener('abort', onAbort); resolve(m); },
        reject: (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
      });
      try { this.send(msg); } catch (e) { this.pending.delete(msg.id); signal.removeEventListener('abort', onAbort); reject(e as Error); }
    });
  }

  async notify(msg: JsonRpcMessage): Promise<void> { this.send(msg); }

  async close(): Promise<void> {
    if (!this.gone) this.pipe.end();
    await Promise.race([this.pipe.closed.catch(() => ''), new Promise((r) => setTimeout(r, 3000))]);
    this.fail(new McpError('closed', 'closed'), true);
  }
}
