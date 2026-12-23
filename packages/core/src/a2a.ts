/**
 * Calling an external agent over A2A (SPEC §5.10.5), for example a kagent agent that knows one cluster.
 * JSON-RPC `message/send`, protocol 0.3. The other agent gets the question, and a model key only when its ToolServer names
 * one; the key goes with the question, not with the card request. Its answer is data for our agent. What it may do is decided where it runs; what we may ask is a tool with a tier here.
 */
import { randomUUID } from 'node:crypto';

export type A2aFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'manual'; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface A2aAnswer { ok: boolean; state: string; text: string; /** What the other agent's model used, when it says so. */ usage?: A2aUsage }
export interface A2aUsage { inputTokens: number; cacheReadTokens: number; outputTokens: number }

interface Part { kind?: string; text?: string }
interface Message { kind?: string; role?: string; messageId?: string; parts?: Part[]; metadata?: Record<string, unknown> }
interface Task { kind?: string; id?: string; status?: { state?: string; message?: Message }; artifacts?: { parts?: Part[] }[]; history?: Message[] }

const MAX = 256 * 1024;
const RUNNING = ['submitted', 'working'];
/** ADK agents (kagent) put the tokens of each model call on the message it made. A message can be listed twice. */
function usageOf(history?: Message[]): A2aUsage | undefined {
  const u: A2aUsage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  const seen = new Set<string>();
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  let any = false;
  for (const m of history ?? []) {
    const x = (m.metadata?.adk_usage_metadata ?? m.metadata?.kagent_usage_metadata) as Record<string, unknown> | undefined;
    if (m.role !== 'agent' || !x || (m.messageId && seen.has(m.messageId))) continue;
    if (m.messageId) seen.add(m.messageId);
    any = true;
    const cached = Math.min(n(x.cachedContentTokenCount), n(x.promptTokenCount));
    u.inputTokens += n(x.promptTokenCount) - cached; u.cacheReadTokens += cached; u.outputTokens += n(x.candidatesTokenCount) + n(x.thoughtsTokenCount);
  }
  return any ? u : undefined;
}
const textOf = (p?: Part[]) => (p ?? []).filter((x) => typeof x.text === 'string').map((x) => x.text).join('\n').trim();

export class A2aClient {
  constructor(private readonly card: string, private readonly o: { fetch?: A2aFetch; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; /** The model key, for an agent that takes it with each question (kagent: apiKeyPassthrough). */ bearer?: string } = {}) {}

  /** The agent card: who answers there. Also the check that the address is right and reachable. */
  async describe(signal?: AbortSignal): Promise<{ name: string; description: string; url: string }> {
    const c = await this.http('GET', this.card, undefined, this.until(signal, 10_000)) as { name?: string; description?: string; url?: string };
    if (typeof c.name !== 'string') throw new Error(`${this.card} is not an agent card`);
    return { name: c.name, description: String(c.description ?? ''), url: this.endpoint(c.url) };
  }

  async ask(question: string, signal?: AbortSignal): Promise<A2aAnswer> {
    const s = this.until(signal, this.o.timeoutMs ?? 180_000);
    const { url } = await this.describe(s);
    let r = await this.rpc(url, 'message/send', { message: { kind: 'message', role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text: question }] } }, s);
    while (r.kind === 'task' && r.id && RUNNING.includes(r.status?.state ?? '')) {
      await (this.o.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(2000);
      s.throwIfAborted();
      r = await this.rpc(url, 'tasks/get', { id: r.id }, s);
    }
    if (r.kind === 'message') return { ok: true, state: 'completed', text: textOf((r as Message).parts) };
    const state = r.status?.state ?? 'unknown';
    const last = [...(r.history ?? [])].reverse().find((m) => m.role === 'agent');
    const text = (r.artifacts ?? []).map((a) => textOf(a.parts)).filter(Boolean).join('\n') || textOf(r.status?.message?.parts) || textOf(last?.parts);
    const usage = usageOf(r.history);
    return { ok: state === 'completed', state, text, ...(usage ? { usage } : {}) };
  }

  /** The card may name another host; the question goes only to the address a person configured. */
  private endpoint(url?: string): string {
    const mine = new URL(this.card);
    try { if (url && new URL(url).origin === mine.origin) return url; } catch { /* not a URL */ }
    return new URL(mine.pathname.replace(/\.well-known\/[^/]*$/, ''), mine.origin).href;
  }

  private until(signal: AbortSignal | undefined, ms: number): AbortSignal {
    return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  }

  private async rpc(url: string, method: string, params: unknown, signal: AbortSignal): Promise<Task> {
    const j = await this.http('POST', url, { jsonrpc: '2.0', id: randomUUID(), method, params }, signal) as { result?: Task; error?: { message?: string } };
    if (j.error || !j.result) throw new Error(`the agent refused ${method}: ${String(j.error?.message ?? 'no result').slice(0, 300)}`);
    return j.result;
  }

  private async http(method: string, url: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    const f = this.o.fetch ?? (globalThis.fetch as unknown as A2aFetch);
    const r = await f(url, { method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', ...(this.o.bearer ? { Authorization: `Bearer ${this.o.bearer}` } : {}) } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'manual', signal });
    if (r.status >= 300) throw new Error(`${new URL(url).host} answered ${r.status}`);
    const text = await r.text();
    if (text.length > MAX) throw new Error(`${new URL(url).host} answered more than 256 KiB`);
    try { return JSON.parse(text); } catch { throw new Error(`${new URL(url).host} did not answer with JSON`); }
  }
}
