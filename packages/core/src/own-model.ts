/**
 * ModelPort on your own model (SPEC §5.1.1): an OpenAI-compatible chat completions API (vLLM, llama.cpp server,
 * LM Studio, TGI, LiteLLM, Ollama's /v1, OpenAI-compatible gateways) or Ollama's own /api/chat.
 *
 * - `structured`: the JSON Schema goes to the server as `response_format` (OpenAI) or `format` (Ollama) and into the
 *   system prompt; a server that refuses the schema form gets plain JSON mode, then none. The answer is checked against
 *   the schema here and asked for once more with the problems when it does not match.
 * - `agent`: a tool loop of our own. Every tool call goes through the same single policy check as the Claude adapter
 *   (`gateToolCall`) before it runs; a refused call goes back to the model as a refusal, never runs.
 * - Prompts longer than the model's context are cut in the middle (head and tail kept), and Ollama is told the context
 *   size (`num_ctx`), which it would otherwise keep at its small default.
 * - Cost: tokens at the provider's price (0 for self-hosted) plus the GPU hour's share of the time the call took.
 * - A server that gives no answer at all (down, timeout, 5xx, unknown model) raises ModelUnavailableError, the one
 *   error after which the router may try the next model of an agent call: nothing has run yet.
 */
import type { ModelProvider } from '@devops-operator/resources';
import { gateToolCall } from './agent-sdk.js';
import type { AgentRequest, AgentResult, AgentTool, ModelPort, StructuredRequest, StructuredResult, Usage } from './model.js';

export type OwnFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One model of a ModelProvider, as the adapter needs it. */
export interface OwnModelSpec {
  provider: string;
  type: ModelProvider['spec']['type'];
  url: string;
  local: boolean;
  model: string;
  tools: boolean;
  contextTokens: number;
  usdPerMInput: number;
  usdPerMOutput: number;
  gpuUsdPerHour: number;
  timeoutMs: number;
}

export function ownModelSpec(provider: string, p: ModelProvider['spec'], model: string): OwnModelSpec | undefined {
  const m = p.models.find((x) => x.name === model);
  if (!m) return undefined;
  const t = /^(\d+)(s|m|h|d)$/.exec(p.timeout ?? '');
  const timeoutMs = t ? Number(t[1]) * ({ s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 } as const)[t[2] as 's'] : 120_000;
  return {
    provider, type: p.type, url: p.url.replace(/\/+$/, ''), local: (p.location ?? 'local') === 'local', model,
    tools: m.tools ?? false, contextTokens: m.contextTokens ?? 8192, usdPerMInput: m.usdPerMInput ?? 0, usdPerMOutput: m.usdPerMOutput ?? 0,
    gpuUsdPerHour: p.gpuUsdPerHour ?? 0, timeoutMs,
  };
}

/** The server gave no answer (down, timeout, HTTP 5xx, 404, the model is not loaded): safe to try another model. */
export class ModelUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = 'ModelUnavailableError'; }
}

interface Msg { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; calls?: Call[]; callId?: string; tool?: string }
interface Call { id: string; name: string; args: unknown }
interface Turn { content: string; calls: Call[]; input: number; output: number }
type JsonMode = 'schema' | 'object' | 'none';

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** About four characters a token: enough to keep a prompt inside the window. */
export const tokensOf = (s: string) => Math.ceil(s.length / 4);

/** Cut a text in the middle so it takes at most `tokens` tokens; head and tail stay (the question is usually at the end). */
export function fitText(s: string, tokens: number): string {
  const max = Math.max(200, tokens * 4);
  if (s.length <= max) return s;
  const mark = '\n\n[… cut to fit the model\'s context …]\n\n';
  const head = Math.floor((max - mark.length) * 0.4);
  return s.slice(0, head) + mark + s.slice(s.length - (max - mark.length - head));
}

/** The first JSON object of a text: a bare object, or one inside a ``` fence or after some words. */
export function extractJson(text: string): unknown {
  const t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  for (const c of [t, fence?.[1]?.trim() ?? '']) { if (!c) continue; try { return JSON.parse(c); } catch { /* next */ } }
  const i = t.indexOf('{');
  if (i < 0) throw new Error('the answer has no JSON object');
  // the longest balanced object from the first brace
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < t.length; j++) {
    const ch = t[j]!;
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return JSON.parse(t.slice(i, j + 1));
  }
  throw new Error('the answer has no complete JSON object');
}

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[]; const?: unknown; anyOf?: Schema[]; oneOf?: Schema[]; minimum?: number; maximum?: number; additionalProperties?: boolean | Schema };

/** What is wrong with a value against the JSON Schema subset our schemas use (types, required, enum, items, bounds). */
export function schemaProblems(schema: Schema, v: unknown, at = '$', out: string[] = []): string[] {
  if (out.length > 8) return out;
  const alts = schema.anyOf ?? schema.oneOf;
  if (alts) { if (!alts.some((s) => !schemaProblems(s, v, at, []).length)) out.push(`${at}: matches none of the allowed forms`); return out; }
  if (schema.const !== undefined && v !== schema.const) out.push(`${at}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => e === v)) out.push(`${at}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  const typeOf = (x: unknown) => (x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x === 'number' ? (Number.isInteger(x) ? 'integer' : 'number') : typeof x);
  if (types.length) {
    const t = typeOf(v);
    if (!types.some((x) => x === t || (x === 'number' && t === 'integer'))) { out.push(`${at}: must be ${types.join(' or ')}, not ${t}`); return out; }
  }
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) out.push(`${at}: at least ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum) out.push(`${at}: at most ${schema.maximum}`);
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const k of schema.required ?? []) if (o[k] === undefined) out.push(`${at}.${k}: is required`);
    for (const [k, s] of Object.entries(schema.properties ?? {})) if (o[k] !== undefined) schemaProblems(s, o[k], `${at}.${k}`, out);
  }
  if (Array.isArray(v) && schema.items) v.slice(0, 50).forEach((x, i) => schemaProblems(schema.items!, x, `${at}[${i}]`, out));
  return out;
}

/** Drop the keys a value has that a closed schema does not allow, the way a lenient reader would; deep. */
function prune(schema: Schema, v: unknown): unknown {
  if (Array.isArray(v)) return schema.items ? v.map((x) => prune(schema.items!, x)) : v;
  if (!v || typeof v !== 'object' || !schema.properties) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const s = schema.properties[k];
    if (s) out[k] = prune(s, x);
    else if (schema.additionalProperties !== false) out[k] = x;
  }
  return out;
}

export class OwnModel implements ModelPort {
  private readonly fetch: OwnFetch;
  private readonly now: () => number;
  /** The JSON form this server took last time: once it refused the schema form, later calls start lower. */
  private jsonMode: JsonMode = 'schema';

  constructor(readonly spec: OwnModelSpec, private readonly o: { key?: () => string | undefined; fetch?: OwnFetch; now?: () => number } = {}) {
    this.fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.now = o.now ?? Date.now;
  }

  get ref(): string { return `${this.spec.provider}/${this.spec.model}`; }

  private usage(input: number, output: number, ms: number): Usage {
    const s = this.spec;
    const gpu = s.gpuUsdPerHour > 0 ? (s.gpuUsdPerHour * ms) / 3.6e6 : 0;
    const costUsd = Math.round(((input * s.usdPerMInput + output * s.usdPerMOutput) / 1e6 + gpu) * 1e6) / 1e6;
    return { costUsd, inputTokens: input, outputTokens: output, model: this.ref, provider: s.provider, local: s.local, ...(s.gpuUsdPerHour > 0 ? { gpuSeconds: Math.round(ms / 100) / 10 } : {}) };
  }

  /** Room for the prompt: the window less what the answer needs. */
  private room(system: string): number {
    const answer = Math.min(2048, Math.floor(this.spec.contextTokens / 4));
    return Math.max(256, this.spec.contextTokens - answer - tokensOf(system) - 64);
  }

  // ---------------------------------------------------------------- one turn
  private async turn(msgs: Msg[], o: { tools?: AgentTool[]; schema?: object; json?: JsonMode; signal?: AbortSignal }): Promise<Turn> {
    const s = this.spec;
    const key = this.o.key?.();
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
    const signals = [AbortSignal.timeout(s.timeoutMs), ...(o.signal ? [o.signal] : [])];
    const signal = AbortSignal.any(signals);
    const tools = o.tools?.length ? o.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) : undefined;
    let url: string, body: Record<string, unknown>;
    if (s.type === 'ollama') {
      url = `${s.url}/api/chat`;
      body = {
        model: s.model, stream: false,
        messages: msgs.map((m) => m.role === 'tool' ? { role: 'tool', content: m.content, ...(m.tool ? { tool_name: m.tool } : {}) }
          : m.calls?.length ? { role: 'assistant', content: m.content, tool_calls: m.calls.map((c) => ({ function: { name: c.name, arguments: c.args } })) }
            : { role: m.role, content: m.content }),
        ...(tools ? { tools } : {}),
        ...(o.json === 'schema' && o.schema ? { format: o.schema } : o.json === 'object' ? { format: 'json' } : {}),
        options: { temperature: 0.2, num_ctx: s.contextTokens },
      };
    } else {
      url = `${s.url}/chat/completions`;
      body = {
        model: s.model, temperature: 0.2,
        messages: msgs.map((m) => m.role === 'tool' ? { role: 'tool', tool_call_id: m.callId, content: m.content }
          : m.calls?.length ? { role: 'assistant', content: m.content || null, tool_calls: m.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) }
            : { role: m.role, content: m.content }),
        ...(tools ? { tools, tool_choice: 'auto' } : {}),
        ...(o.json === 'schema' && o.schema ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: o.schema } } } : o.json === 'object' ? { response_format: { type: 'json_object' } } : {}),
      };
    }
    let r: Response;
    try {
      r = await this.fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'manual' });
    } catch (e) {
      if (o.signal?.aborted) throw e;
      const cause = (e as { cause?: { code?: string } }).cause?.code;
      throw new ModelUnavailableError(`${this.ref}: no answer${cause ? ` (${cause})` : (e as Error).name === 'TimeoutError' ? ` in ${Math.round(s.timeoutMs / 1000)} s` : ''}`);
    }
    const text = await r.text().catch(() => '');
    if (r.status >= 500 || r.status === 404 || r.status === 429 || (r.status >= 300 && r.status < 400)) throw new ModelUnavailableError(`${this.ref}: HTTP ${r.status}${text ? `: ${clip(text.replace(/\s+/g, ' '), 200)}` : ''}`);
    if (r.status === 401 || r.status === 403) throw new ModelUnavailableError(`${this.ref}: the key was refused (HTTP ${r.status})`);
    if (!r.ok) throw Object.assign(new Error(`${this.ref}: HTTP ${r.status}${text ? `: ${clip(text.replace(/\s+/g, ' '), 300)}` : ''}`), { status: r.status });
    let j: Record<string, unknown>;
    try { j = JSON.parse(text) as Record<string, unknown>; } catch { throw new ModelUnavailableError(`${this.ref}: the answer is not JSON; check the address`); }
    if (s.type === 'ollama') {
      const m = (j.message ?? {}) as { content?: string; tool_calls?: { function?: { name?: string; arguments?: unknown } }[] };
      return {
        content: m.content ?? '', input: Number(j.prompt_eval_count ?? 0), output: Number(j.eval_count ?? 0),
        calls: (m.tool_calls ?? []).map((c, i) => ({ id: `call_${i}`, name: String(c.function?.name ?? ''), args: c.function?.arguments ?? {} })),
      };
    }
    const ch = ((j.choices ?? []) as { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[])[0];
    if (!ch?.message) throw new ModelUnavailableError(`${this.ref}: the answer has no message; check the address`);
    const u = (j.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
    return {
      content: ch.message.content ?? '', input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0,
      calls: (ch.message.tool_calls ?? []).map((c, i) => {
        let args: unknown = {};
        try { args = c.function?.arguments ? JSON.parse(c.function.arguments) : {}; } catch { args = { _unparsed: c.function?.arguments ?? '' }; }
        return { id: c.id ?? `call_${i}`, name: String(c.function?.name ?? ''), args };
      }),
    };
  }

  /** A turn asking for JSON: falls to a lower JSON form when the server refuses the schema form (HTTP 400/422). */
  private async jsonTurn(msgs: Msg[], schema: object, signal?: AbortSignal): Promise<Turn> {
    const order: JsonMode[] = ['schema', 'object', 'none'];
    for (let i = order.indexOf(this.jsonMode); ; i++) {
      try { return await this.turn(msgs, { schema, json: order[i]!, ...(signal ? { signal } : {}) }); }
      catch (e) {
        const st = (e as { status?: number }).status;
        if ((st === 400 || st === 422) && i < order.length - 1) { this.jsonMode = order[i + 1]!; continue; }
        throw e;
      }
    }
  }

  async structured<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    const t0 = this.now();
    const system = `${req.system}\n\nAnswer with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(req.schema)}`;
    const msgs: Msg[] = [{ role: 'system', content: system }, { role: 'user', content: fitText(req.prompt, this.room(system)) }];
    let input = 0, output = 0, why = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const t = await this.jsonTurn(msgs, req.schema);
      input += t.input; output += t.output;
      let v: unknown;
      try { v = prune(req.schema as Schema, extractJson(t.content)); } catch (e) { why = (e as Error).message; }
      const bad = why ? [why] : schemaProblems(req.schema as Schema, v);
      if (!bad.length) return { value: v as T, usage: this.usage(input, output, this.now() - t0) };
      why = '';
      msgs.push({ role: 'assistant', content: clip(t.content, 4000) }, { role: 'user', content: `That answer does not match the schema: ${bad.slice(0, 6).join('; ')}. Answer again with only the JSON object.` });
      if (attempt === 1) throw Object.assign(new Error(`structured ${req.role} answer of ${this.ref} failed: ${bad.slice(0, 3).join('; ')}`), { usage: this.usage(input, output, this.now() - t0) });
    }
    throw new Error('unreachable');
  }

  async agent(req: AgentRequest): Promise<AgentResult> {
    const t0 = this.now();
    const denied: AgentResult['denied'] = [];
    const seen = new Set<string>();
    const deny = (tool: string, reason: string) => {
      if (!seen.has(`${tool}\n${reason}`)) { seen.add(`${tool}\n${reason}`); denied.push({ tool, reason }); try { req.onEvent?.({ kind: 'denied', tool, reason }); } catch { /* the screen only */ } }
      return reason;
    };
    const msgs: Msg[] = [{ role: 'system', content: req.system }, { role: 'user', content: fitText(req.prompt, this.room(req.system)) }];
    let input = 0, output = 0;
    const usage = () => this.usage(input, output, this.now() - t0);
    const max = req.maxTurns ?? 30;
    for (let n = 1; n <= max; n++) {
      if (req.signal?.aborted) return { ok: false, text: '', usage: usage(), denied, turns: n - 1, error: 'aborted' };
      let t: Turn;
      try { t = await this.turn(msgs, { tools: req.tools, ...(req.signal ? { signal: req.signal } : {}) }); }
      catch (e) {
        if (req.signal?.aborted) return { ok: false, text: '', usage: usage(), denied, turns: n - 1, error: 'aborted' };
        // nothing ran yet: the router may try another model; later, a lost server ends the run as an error
        if (n === 1 || !(e instanceof ModelUnavailableError)) throw e;
        return { ok: false, text: (e as Error).message, usage: usage(), denied, turns: n - 1, error: 'execution' };
      }
      input += t.input; output += t.output;
      if (t.content.trim()) try { req.onEvent?.({ kind: 'text', text: t.content }); } catch { /* the screen only */ }
      if (!t.calls.length) return { ok: true, text: t.content, usage: usage(), denied, turns: n };
      msgs.push({ role: 'assistant', content: t.content, calls: t.calls });
      for (const c of t.calls) {
        // the one policy check of every adapter: input shape, then the gate (agent-sdk.ts gateToolCall)
        // small models often send a number or a boolean where a string is asked: take it as its text
        if (c.args && typeof c.args === 'object' && !Array.isArray(c.args)) c.args = Object.fromEntries(Object.entries(c.args as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'number' || typeof v === 'boolean' ? String(v) : v]));
        const why = gateToolCall(req.tools, req.gate, `mcp__ops__${c.name}`, c.args);
        let text: string;
        if (why) text = `refused: ${deny(c.name, why)}`;
        else {
          const tool = req.tools.find((x) => x.name === c.name)!;
          const ac = new AbortController();
          req.signal?.addEventListener('abort', () => ac.abort(), { once: true });
          try { const out = await tool.run(c.args as Record<string, string>, ac.signal); text = out.isError ? `error: ${out.text}` : out.text; }
          catch (e) { text = `error: ${(e as Error).message}`; }
        }
        msgs.push({ role: 'tool', content: clip(text, 20_000), callId: c.id, tool: c.name });
      }
      // what a person wrote while it worked: the next request carries it, after the tool results (SPEC §5.13)
      let said: string | undefined;
      try { said = req.inbox?.(); } catch { said = undefined; }
      if (said) msgs.push({ role: 'user', content: said });
      if (req.maxBudgetUsd !== undefined && usage().costUsd > req.maxBudgetUsd) return { ok: false, text: '', usage: usage(), denied, turns: n, error: 'budget' };
    }
    return { ok: false, text: '', usage: usage(), denied, turns: max, error: 'max-turns' };
  }

  /** Health check: the server answers and serves the configured model (GET /models, Ollama /api/tags). */
  async check(): Promise<{ ok: boolean; served: string[]; missing: string[]; text: string }> {
    const s = this.spec;
    const key = this.o.key?.();
    const url = s.type === 'ollama' ? `${s.url}/api/tags` : `${s.url}/models`;
    let r: Response;
    try { r = await this.fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10_000), redirect: 'manual' }); }
    catch (e) { return { ok: false, served: [], missing: [s.model], text: `no answer from ${s.provider} (${(e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name})` }; }
    if (!r.ok) return { ok: false, served: [], missing: [s.model], text: `${s.provider}: HTTP ${r.status}` };
    let j: { data?: { id?: string }[]; models?: { name?: string; model?: string }[] } = {};
    try { j = await r.json() as typeof j; } catch { return { ok: false, served: [], missing: [s.model], text: `${s.provider}: the answer is not JSON; check the address` }; }
    const served = (s.type === 'ollama' ? (j.models ?? []).map((m) => String(m.name ?? m.model ?? '')) : (j.data ?? []).map((m) => String(m.id ?? ''))).filter(Boolean);
    // Ollama names carry a tag (":latest" when none was given)
    const has = served.some((x) => x === s.model || x === `${s.model}:latest`);
    return { ok: has, served: served.slice(0, 50), missing: has ? [] : [s.model], text: has ? `${s.provider} serves ${s.model}` : `${s.provider} answers but does not serve ${s.model}${served.length ? ` (it serves ${served.slice(0, 5).join(', ')})` : ''}` };
  }
}
