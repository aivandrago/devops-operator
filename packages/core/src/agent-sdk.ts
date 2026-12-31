/**
 * ModelPort on the Claude Agent SDK (SPEC §5.1). Works with an API key, Bedrock/Vertex, or (personal use only, §5.2)
 * a local Claude Code login.
 *
 * Safety layout:
 * - no built-in Claude Code tools (`tools: []`): the agent sees only our in-process MCP server `ops`;
 * - no filesystem settings (`settingSources: []`), so no user CLAUDE.md, hooks or permission rules leak in;
 * - every call is gated three times: a PreToolUse hook, `canUseTool`, and again inside the tool handler itself,
 *   so the policy engine decides even if the SDK's permission flow changes;
 * - the subprocess gets an allow-listed environment only.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import type { AgentRequest, AgentResult, AgentTool, Gate, ModelPort, StructuredRequest, StructuredResult } from './model.js';
import { ClaudeNotConnectedError, QuotaError, checkToolInput, claudeLoginError, type Usage } from './model.js';
import { buildInfo } from './build-info.js';

const SERVER = 'ops';
const PREFIX = `mcp__${SERVER}__`;

/** Environment passed to the Claude Code subprocess: auth and routing only. */
const ENV_ALLOW = [
  'PATH', 'HOME', 'LANG', 'TMPDIR', 'USER',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_REGION', 'AWS_PROFILE', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
];

export type ClaudeRoute = 'subscription' | 'api' | 'bedrock' | 'vertex';

/** Auth variables that belong to each route. Claude Code prefers an API key over the subscription login, so a stray
 *  ANTHROPIC_API_KEY on the host would silently bill per token: only the chosen route's variables are passed. */
const ROUTE_VARS: Record<ClaudeRoute, string[]> = {
  subscription: ['CLAUDE_CODE_OAUTH_TOKEN'],
  api: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
  bedrock: ['CLAUDE_CODE_USE_BEDROCK', 'AWS_REGION', 'AWS_PROFILE'],
  vertex: ['CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION'],
};
const AUTH_VARS = new Set(Object.values(ROUTE_VARS).flat());

export function sdkEnv(source: NodeJS.ProcessEnv = process.env, route?: ClaudeRoute): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ENV_ALLOW) {
    if (!source[k]) continue;
    if (route && AUTH_VARS.has(k) && !ROUTE_VARS[route].includes(k)) continue;
    out[k] = source[k]!;
  }
  return out;
}

/** For `doctor` and Health: which routes the host environment has credentials for. More than one is a warning. */
export function routesInEnv(source: NodeJS.ProcessEnv = process.env): ClaudeRoute[] {
  const has = (k: string) => Boolean(source[k]);
  const r: ClaudeRoute[] = [];
  if (has('CLAUDE_CODE_OAUTH_TOKEN')) r.push('subscription');
  if (has('ANTHROPIC_API_KEY') || has('ANTHROPIC_AUTH_TOKEN')) r.push('api');
  if (has('CLAUDE_CODE_USE_BEDROCK')) r.push('bedrock');
  if (has('CLAUDE_CODE_USE_VERTEX')) r.push('vertex');
  return r;
}

export function routeWarning(route: ClaudeRoute, source: NodeJS.ProcessEnv = process.env): string | undefined {
  const others = routesInEnv(source).filter((x) => x !== route);
  if (!others.length) return undefined;
  return `Claude route is ${route}, but the environment also has credentials for ${others.join(', ')}. They are not passed to Claude Code; remove them from the host to avoid surprises${others.includes('api') && route === 'subscription' ? ' (an API key bills per token)' : ''}.`;
}

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

/**
 * How many Claude Code processes may run at once (each model call is one, about 150-250 MiB). Calls over the limit wait
 * their turn, oldest first. A call made from inside a running one (a tool of an agent asks the model) never waits: it
 * would wait for its own parent. Size 0 or less: no limit.
 */
export class ProcessSlots {
  private busy = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly inside = new AsyncLocalStorage<true>();

  constructor(readonly size: number) {}

  /** Calls running now (in a slot) and calls waiting for one. */
  get running(): number { return this.busy; }
  get queued(): number { return this.waiting.length; }

  /**
   * Run `fn` in a slot. `signal` aborted while it waits: the wait ends and `onAbort` answers instead (fn never runs).
   */
  async run<T>(fn: () => Promise<T>, o: { signal?: AbortSignal; onAbort?: () => T } = {}): Promise<T> {
    if (this.size <= 0 || this.inside.getStore()) return fn();
    if (this.busy < this.size) this.busy++;
    else {
      const got = await new Promise<boolean>((ok) => {
        const take = () => { o.signal?.removeEventListener('abort', give); ok(true); };
        const give = () => { const i = this.waiting.indexOf(take); if (i >= 0) this.waiting.splice(i, 1); ok(false); };
        if (o.signal?.aborted) return ok(false);
        o.signal?.addEventListener('abort', give, { once: true });
        this.waiting.push(take);
      });
      // a released slot is handed over as it is (busy stays): the waiter owns it now
      if (!got) {
        if (o.onAbort) return o.onAbort();
        throw new Error('aborted while waiting for a model slot');
      }
    }
    try {
      return await this.inside.run(true, fn);
    } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.busy--;
    }
  }
}

/** The default limit of a core: DOP_MODEL_PROCESSES, else 4 (0: no limit). */
export function modelProcessesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DOP_MODEL_PROCESSES?.trim();
  if (!raw) return 4;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 4;
}

/** One limit for the whole process: every profile of a core shares it, as they share its memory. */
let sharedSlots: ProcessSlots | undefined;
function processSlots(): ProcessSlots {
  return (sharedSlots ??= new ProcessSlots(modelProcessesFromEnv()));
}


export interface AgentSdkOptions {
  /** Override for tests or a non-default install. */
  sdk?: Sdk;
  env?: Record<string, string>;
  /** Credentials from the profile's stored connection, read for every call; they win over the host environment. */
  auth?: () => Record<string, string>;
  /** Pass only this route's credentials to Claude Code. */
  route?: ClaudeRoute;
  cwd?: string;
  pathToClaudeCodeExecutable?: string;
  /** Where a cost the SDK books below list price is reported (once per model per UTC day); default console.warn. */
  warn?: (line: string) => void;
  /** The clock for that once-a-day rule; for tests. */
  now?: () => Date;
  /** Told when Claude Code says it has no sign-in, or refused the one it got (the profile's Claude state). */
  onSignIn?: (e: ClaudeNotConnectedError | undefined) => void;
  /** How many Claude Code processes run at once; default the one limit of the process (DOP_MODEL_PROCESSES). */
  slots?: ProcessSlots;
}

export interface ResultLike {
  type: 'result';
  subtype: string;
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  num_turns?: number;
  session_id?: string;
  structured_output?: unknown;
  api_error_status?: number | null;
  errors?: string[];
  usage?: SdkUsage;
  /** Per model that answered: its tokens and the SDK's cost. */
  modelUsage?: Record<string, ModelUsageLike>;
}

export interface ModelUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreationEphemeral5mInputTokens?: number;
  cacheCreationEphemeral1hInputTokens?: number;
  costUSD?: number;
}

export interface SdkUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

/** USD per million tokens. */
interface Price { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }

/**
 * List prices the bundled Claude Code reports for these models (read back from its own cost figures). Used only when
 * the SDK returns no cost for a call that did use tokens, e.g. a model newer than the SDK's price table: a cost of $0
 * would let every dop budget and cap pass forever.
 */
const FALLBACK_PRICES: Record<string, Price> = {
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 },
};
/** A model not in the table is priced like the dearest one, so a cap trips early rather than never. */
const UNKNOWN_PRICE: Price = FALLBACK_PRICES['claude-opus-5-6']!;

/** A model id without its context suffix, cloud prefix or version date: claude-opus-5-6 for us.anthropic.claude-opus-5-6-v1. */
export function baseModelId(model: string): string {
  return model.replace(/\[1m\]$/, '').replace(/^(us|eu|apac|global)\.anthropic\./, '').replace(/(-v\d+(:\d+)?|@\d{8}|-\d{8})$/, '');
}

function priceOf(model: string): Price {
  return FALLBACK_PRICES[baseModelId(model)] ?? UNKNOWN_PRICE;
}

/** Cost of a call from its token counts. Cache writes of unknown lifetime are priced at the 1 h rate (the dearer one). */
export function estimateCostUsd(model: string, u: SdkUsage | undefined): number {
  if (!u) return 0;
  const p = priceOf(model);
  const write = u.cache_creation_input_tokens ?? 0;
  const w5 = Math.min(write, u.cache_creation?.ephemeral_5m_input_tokens ?? 0);
  const w1 = write - w5;
  const usd = ((u.input_tokens ?? 0) * p.input + (u.output_tokens ?? 0) * p.output + (u.cache_read_input_tokens ?? 0) * p.cacheRead
    + w5 * p.cacheWrite5m + w1 * p.cacheWrite1h) / 1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}

const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
const tokensOf = (u: SdkUsage | undefined): number =>
  (u?.input_tokens ?? 0) + (u?.output_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);

/** A model whose cost the SDK booked under 0.9x list for one call. */
export interface UnderBooked { model: string; sdk: number; est: number }

const underBookedLine = (low: UnderBooked[]): string =>
  `model cost: the SDK booked ${low.map((p) => `${p.model} $${p.sdk} (list $${p.est})`).join(', ')}; booking the list price`;

/**
 * Keeps the under-booking report short: the full line once per model per UTC day, then only a count, said once when
 * the day is over (at the first report of the next day). On the subscription route the SDK books every call at a
 * fraction of list, so a line per call would flood the log. Only the log is throttled; every call is still booked at
 * list price.
 */
export class UnderBookedLog {
  private day = '';
  private readonly seen = new Set<string>();
  private readonly more = new Map<string, number>();

  constructor(private readonly out: (line: string) => void, private readonly now: () => Date = () => new Date()) {}

  note(low: UnderBooked[]): void {
    const day = this.now().toISOString().slice(0, 10);
    if (day !== this.day) { this.flush(); this.day = day; }
    const fresh = low.filter((p) => !this.seen.has(p.model));
    for (const p of low) {
      if (this.seen.has(p.model)) this.more.set(p.model, (this.more.get(p.model) ?? 0) + 1);
      else this.seen.add(p.model);
    }
    if (fresh.length) this.out(`${underBookedLine(fresh)} (said once per model per UTC day)`);
  }

  /** Says the counts of the day so far and starts over. */
  flush(): void {
    for (const [m, n] of this.more) this.out(`model cost: ${n} more call${n === 1 ? '' : 's'} of ${m} under-booked on ${this.day}; each booked at the list price`);
    this.more.clear();
    this.seen.clear();
  }
}

// one per process for the default console.warn, so several model instances do not each say it again
let consoleLog: UnderBookedLog | undefined;

/**
 * What a call costs: per model that answered (the result's modelUsage), the SDK's figure or the list price of its
 * tokens, whichever is higher; without modelUsage the same for the whole call and the model asked for. Never $0 for a
 * call that used tokens, never below list price. A figure under 0.9x list is reported once per call.
 */
export function bookedCost(r: ResultLike | undefined, model: string, warn?: (line: string, low: UnderBooked[]) => void): { costUsd: number; model: string } {
  const per = r?.modelUsage && Object.keys(r.modelUsage).length ? r.modelUsage : undefined;
  const parts: UnderBooked[] = per
    ? Object.entries(per).map(([m, v]) => {
      const write = v.cacheCreationInputTokens ?? (v.cacheCreationEphemeral5mInputTokens ?? 0) + (v.cacheCreationEphemeral1hInputTokens ?? 0);
      return { model: m, sdk: num(v.costUSD), est: estimateCostUsd(m, {
        input_tokens: v.inputTokens, output_tokens: v.outputTokens, cache_read_input_tokens: v.cacheReadInputTokens,
        cache_creation_input_tokens: write, cache_creation: { ephemeral_5m_input_tokens: v.cacheCreationEphemeral5mInputTokens ?? 0, ephemeral_1h_input_tokens: v.cacheCreationEphemeral1hInputTokens ?? 0 },
      }) };
    })
    : [{ model, sdk: num(r?.total_cost_usd), est: tokensOf(r?.usage) > 0 ? estimateCostUsd(model, r?.usage) : 0 }];
  const low = parts.filter((p) => p.est > 0 && p.sdk < 0.9 * p.est);
  if (low.length && warn) warn(underBookedLine(low), low);
  const booked = parts.map((p) => ({ ...p, usd: Math.max(p.sdk, p.est) }));
  const costUsd = Math.round(booked.reduce((a, p) => a + p.usd, 0) * 1e8) / 1e8;
  // the model that really answered (the dearest one when several did), else the one asked for
  const top = per ? booked.reduce((a, p) => (p.usd > a.usd ? p : a)).model : model;
  return { costUsd, model: top };
}

function usageOf(r: ResultLike | undefined, model: string, warn?: (line: string, low: UnderBooked[]) => void): Usage {
  const u = r?.usage;
  const c = bookedCost(r, model, warn);
  return { costUsd: c.costUsd, inputTokens: u?.input_tokens, outputTokens: u?.output_tokens, cacheReadTokens: u?.cache_read_input_tokens, cacheWriteTokens: u?.cache_creation_input_tokens, model: c.model };
}

function zodShape(tool: AgentTool): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [k, p] of Object.entries(tool.schema.properties)) {
    const base = p.description ? z.string().describe(p.description) : z.string();
    shape[k] = tool.schema.required.includes(k) ? base : base.optional();
  }
  return shape;
}

/** The single policy check used by all three gates. Returns the reason when the call must not run. */
export function gateToolCall(tools: AgentTool[], gate: Gate, toolName: string, input: unknown): string | undefined {
  if (!toolName.startsWith(PREFIX)) return `tool "${toolName}" is not offered to this agent`;
  const tool = tools.find((t) => t.name === toolName.slice(PREFIX.length));
  if (!tool) return `tool "${toolName}" is not offered to this agent`;
  const checked = checkToolInput(tool, input);
  if (!checked.ok) return `bad input: ${checked.error}`;
  const call = tool.toCall?.(checked.value);
  if (!call) return undefined;
  const d = gate(call);
  return d.verdict === 'allow' ? undefined : d.verdict === 'ask' ? `needs a human approval (${d.reason}); propose it as a plan step instead` : d.reason;
}

export class AgentSdkModel implements ModelPort {
  constructor(private readonly opts: AgentSdkOptions = {}) {}

  private underBooked?: UnderBookedLog;

  private readonly warn = (_line: string, low: UnderBooked[]): void => {
    this.underBooked ??= this.opts.warn || this.opts.now
      ? new UnderBookedLog(this.opts.warn ?? ((l) => console.warn(l)), this.opts.now)
      : (consoleLog ??= new UnderBookedLog((l) => console.warn(l)));
    this.underBooked.note(low);
  };

  private async sdk(): Promise<Sdk> {
    return this.opts.sdk ?? (await import('@anthropic-ai/claude-agent-sdk'));
  }

  private base() {
    return {
      tools: [] as string[],
      settingSources: [] as never[],
      env: { ...(this.opts.env ?? sdkEnv(process.env, this.opts.route)), ...(this.opts.auth?.() ?? {}) },
      ...(this.opts.cwd ? { cwd: this.opts.cwd } : {}),
      ...(this.opts.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: this.opts.pathToClaudeCodeExecutable } : {}),
    };
  }

  private finish(r: ResultLike | undefined): ResultLike {
    if (!r) throw new Error('the agent ended without a result');
    if (r.api_error_status === 429 || r.api_error_status === 529) throw new QuotaError(`Claude is rate limited or over quota (${r.api_error_status})`);
    if (r.is_error || r.subtype !== 'success') {
      const login = claudeLoginError([r.result, ...(r.errors ?? [])].filter(Boolean).join('; ')) ?? (r.api_error_status === 401 ? new ClaudeNotConnectedError('refused', 'HTTP 401') : undefined);
      if (login) throw this.signIn(login);
    }
    this.signIn(undefined);
    return r;
  }

  /** A sign-in problem goes to the profile's Claude state; a call that answered clears it. */
  private signIn<E extends ClaudeNotConnectedError | undefined>(e: E): E {
    try { this.opts.onSignIn?.(e); } catch { /* the state only */ }
    return e;
  }

  /** "Claude Code returned an error result: Not logged in · Please run /login" and the like, as the error they mean. */
  private mapped(e: unknown): unknown {
    if (e instanceof ClaudeNotConnectedError) return e;
    const login = claudeLoginError(e instanceof Error ? e.message : String(e));
    return login ? this.signIn(login) : e;
  }

  private slots(): ProcessSlots {
    return this.opts.slots ?? processSlots();
  }

  async structured<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    return this.slots().run(() => this.structuredNow<T>(req));
  }

  private async structuredNow<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    const { query } = await this.sdk();
    let result: ResultLike | undefined;
    try {
      for await (const m of query({
        prompt: req.prompt,
        options: {
          ...this.base(),
          model: req.model,
          systemPrompt: req.system,
          maxTurns: 4,
          outputFormat: { type: 'json_schema', schema: req.schema as Record<string, unknown> },
          ...(req.maxBudgetUsd !== undefined ? { maxBudgetUsd: req.maxBudgetUsd } : {}),
          persistSession: false,
        },
      })) {
        if ((m as { type: string }).type === 'result') result = m as unknown as ResultLike;
      }
    } catch (e) { throw this.mapped(e); }
    const r = this.finish(result);
    if (r.is_error || r.subtype !== 'success' || r.structured_output === undefined) {
      throw new Error(`structured ${req.role} answer failed: ${r.subtype}${r.errors?.length ? ` (${r.errors.join('; ')})` : ''}`);
    }
    return {
      value: r.structured_output as T,
      usage: usageOf(r, req.model, this.warn),
    };
  }

  async agent(req: AgentRequest): Promise<AgentResult> {
    const aborted = (): AgentResult => ({ ok: false, text: '', usage: usageOf(undefined, req.model, this.warn), denied: [], error: 'aborted' });
    return this.slots().run(() => this.agentNow(req), { ...(req.signal ? { signal: req.signal } : {}), onAbort: aborted });
  }

  private async agentNow(req: AgentRequest): Promise<AgentResult> {
    const { query, tool, createSdkMcpServer } = await this.sdk();
    const denied: AgentResult['denied'] = [];
    // One refusal is reported once, under the tool's own name, even when several gates saw it.
    const seen = new Set<string>();
    const deny = (name: string, reason: string) => {
      const tool = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name;
      if (!seen.has(`${tool}\n${reason}`)) {
        seen.add(`${tool}\n${reason}`);
        denied.push({ tool, reason });
        try { req.onEvent?.({ kind: 'denied', tool, reason }); } catch { /* the screen only */ }
      }
      return reason;
    };

    const sdkTools = req.tools.map((t) =>
      tool(t.name, t.description, zodShape(t), async (args: Record<string, unknown>) => {
        // third gate: the handler never runs a call the policy refused
        const why = gateToolCall(req.tools, req.gate, PREFIX + t.name, args);
        if (why) return { content: [{ type: 'text' as const, text: `refused: ${deny(t.name, why)}` }], isError: true };
        const ctl = new AbortController();
        req.signal?.addEventListener('abort', () => ctl.abort(), { once: true });
        const out = await t.run(args as Record<string, string>, ctl.signal);
        return { content: [{ type: 'text' as const, text: out.text }], ...(out.isError ? { isError: true } : {}) };
      }),
    );
    const server = createSdkMcpServer({ name: SERVER, version: buildInfo().version, tools: sdkTools });
    const abort = new AbortController();
    req.signal?.addEventListener('abort', () => abort.abort(), { once: true });

    let result: ResultLike | undefined;
    // the SDK throws "Claude Code returned an error result: …" after it gave the result (a reply at its budget, its
    // turns): that result is the answer, its subtype says why; only a throw without one is an error
    try {
      for await (const m of query({
        prompt: req.resume && req.resumePrompt ? req.resumePrompt : req.prompt,
        options: {
          ...this.base(),
          model: req.model,
          systemPrompt: req.system,
          mcpServers: { [SERVER]: server },
          permissionMode: 'default',
          abortController: abort,
          ...(req.maxTurns ? { maxTurns: req.maxTurns } : {}),
          ...(req.maxBudgetUsd !== undefined ? { maxBudgetUsd: req.maxBudgetUsd } : {}),
          ...(req.resume ? { resume: req.resume } : {}),
          // first gate
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  async (input: unknown) => {
                    const i = input as { tool_name?: string; tool_input?: unknown; hook_event_name?: string };
                    const why = gateToolCall(req.tools, req.gate, i.tool_name ?? '', i.tool_input);
                    if (!why) return {};
                    deny(i.tool_name ?? '?', why);
                    return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: why } };
                  },
                ],
              },
            ],
            // a person's message to the running step: given to the model with its next request, after the tool results
            ...(req.inbox ? {
              PostToolBatch: [
                {
                  hooks: [
                    async () => {
                      let text: string | undefined;
                      try { text = req.inbox!(); } catch { text = undefined; }
                      return text ? { hookSpecificOutput: { hookEventName: 'PostToolBatch' as const, additionalContext: text } } : {};
                    },
                  ],
                },
              ],
            } : {}),
          },
          // second gate
          canUseTool: async (toolName: string, input: Record<string, unknown>) => {
            const why = gateToolCall(req.tools, req.gate, toolName, input);
            return why ? { behavior: 'deny' as const, message: deny(toolName, why) } : { behavior: 'allow' as const, updatedInput: input };
          },
        },
      })) {
        if ((m as { type: string }).type === 'result') result = m as unknown as ResultLike;
        // the model's visible text, turn by turn (thinking blocks are not shown)
        else if ((m as { type: string }).type === 'assistant' && req.onEvent) {
          const content = (m as { message?: { content?: unknown } }).message?.content;
          const text = Array.isArray(content) ? content.filter((b): b is { type: 'text'; text: string } => !!b && (b as { type?: string }).type === 'text' && typeof (b as { text?: unknown }).text === 'string').map((b) => b.text).join('\n') : '';
          if (text.trim()) try { req.onEvent({ kind: 'text', text }); } catch { /* the screen only */ }
        }
      }
    } catch (e) {
      if (!result || result.subtype === 'success') throw this.mapped(e);
    }
    if (abort.signal.aborted) return { ok: false, text: '', usage: usageOf(result, req.model, this.warn), denied, error: 'aborted' };
    const r = this.finish(result);
    const usage = usageOf(r, req.model, this.warn);
    const base = { usage, denied, ...(r.session_id ? { sessionId: r.session_id } : {}), ...(r.num_turns !== undefined ? { turns: r.num_turns } : {}) };
    if (r.subtype === 'success' && !r.is_error) return { ok: true, text: r.result ?? '', ...base };
    const error = r.subtype === 'error_max_turns' ? 'max-turns' : r.subtype === 'error_max_budget_usd' ? 'budget' : 'execution';
    return { ok: false, text: r.result ?? (r.errors ?? []).join('; '), error, ...base };
  }
}
