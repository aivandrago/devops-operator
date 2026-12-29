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
import { z } from 'zod';
import type { AgentRequest, AgentResult, AgentTool, Gate, ModelPort, StructuredRequest, StructuredResult } from './model.js';
import { QuotaError, checkToolInput, type Usage } from './model.js';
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
}

interface ResultLike {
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
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

function usageOf(r: ResultLike | undefined, model: string): Usage {
  const u = r?.usage;
  return { costUsd: r?.total_cost_usd ?? 0, inputTokens: u?.input_tokens, outputTokens: u?.output_tokens, cacheReadTokens: u?.cache_read_input_tokens, cacheWriteTokens: u?.cache_creation_input_tokens, model };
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

  private static finish(r: ResultLike | undefined): ResultLike {
    if (!r) throw new Error('the agent ended without a result');
    if (r.api_error_status === 429 || r.api_error_status === 529) throw new QuotaError(`Claude is rate limited or over quota (${r.api_error_status})`);
    return r;
  }

  async structured<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    const { query } = await this.sdk();
    let result: ResultLike | undefined;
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
    const r = AgentSdkModel.finish(result);
    if (r.is_error || r.subtype !== 'success' || r.structured_output === undefined) {
      throw new Error(`structured ${req.role} answer failed: ${r.subtype}${r.errors?.length ? ` (${r.errors.join('; ')})` : ''}`);
    }
    return {
      value: r.structured_output as T,
      usage: usageOf(r, req.model),
    };
  }

  async agent(req: AgentRequest): Promise<AgentResult> {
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
        prompt: req.prompt,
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
      if (!result || result.subtype === 'success') throw e;
    }
    if (abort.signal.aborted) return { ok: false, text: '', usage: usageOf(result, req.model), denied, error: 'aborted' };
    const r = AgentSdkModel.finish(result);
    const usage = usageOf(r, req.model);
    const base = { usage, denied, ...(r.session_id ? { sessionId: r.session_id } : {}), ...(r.num_turns !== undefined ? { turns: r.num_turns } : {}) };
    if (r.subtype === 'success' && !r.is_error) return { ok: true, text: r.result ?? '', ...base };
    const error = r.subtype === 'error_max_turns' ? 'max-turns' : r.subtype === 'error_max_budget_usd' ? 'budget' : 'execution';
    return { ok: false, text: r.result ?? (r.errors ?? []).join('; '), error, ...base };
  }
}
