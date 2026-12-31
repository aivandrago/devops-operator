/**
 * The model port (SPEC §5.1: "the model layer sits behind an adapter interface"). Core talks only to this interface.
 * - `structured`: one answer that must match a JSON Schema (triage, plan, report).
 * - `agent`: an agent loop with tools; every tool call goes through `gate` before it runs.
 * Adapters: Agent SDK (agent-sdk.ts) for real runs, ScriptedModel (testing.ts) for tests.
 */
import type { Call, Decision } from '@devops-operator/policy';

export type Role = 'triage' | 'plan' | 'execute' | 'verify' | 'report' | 'chat';

export interface Usage {
  costUsd: number;
  /** Read at the full price, cached tokens not included. */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  model?: string;
  /** An own model (SPEC §5.1.1): the ModelProvider that answered, and whether it runs in your network. */
  provider?: string;
  local?: boolean;
  /** The time the own model worked on the call, when its GPU hours are priced. */
  gpuSeconds?: number;
  /** Models tried before this one that did not answer, with why. */
  fellBack?: { model: string; why: string }[];
}

/**
 * What a call is for, so the router (model-router.ts) can send it to the model set for that use, agent or playbook:
 * a stage of a task (the role) or one of the small jobs without tools.
 */
export interface Routing {
  use?: 'learn' | 'wording' | 'review' | 'suggest' | 'outbox' | 'slack-sort' | 'slack-reply' | 'issue' | 'second-opinion' | 'arbiter' | 'knowledge-chat' | 'failure' | 'autofix' | 'recheck';
  agent?: string;
  playbook?: string;
}

export interface StructuredRequest extends Routing {
  role: Role;
  model: string;
  system: string;
  prompt: string;
  /** JSON Schema of the answer (draft-07 style, objects closed). */
  schema: object;
  /** Stop when this much has been spent on the call (client-side estimate). */
  maxBudgetUsd?: number;
}

export interface StructuredResult<T> {
  value: T;
  usage: Usage;
}

/** A tool the agent may call. Its input is validated against `schema` before `run`. */
export interface AgentTool {
  name: string;
  description: string;
  /** JSON Schema of the input; must be a closed object with string properties in v0.1. */
  schema: { type: 'object'; properties: Record<string, { type: 'string'; description?: string }>; required: string[]; additionalProperties: false };
  /** Map a call to a policy check. Returning undefined means the call needs no policy (pure in-process tools). */
  toCall?: (input: Record<string, string>) => Parameters<Gate>[0] | undefined;
  /**
   * The step journal (step-journal.ts): for a call that changes something and that the policy lets run now, its tier
   * and where it goes; undefined for a read, a refusal or a card for a person. Only such calls are journaled.
   */
  journal?: (input: Record<string, string>) => { tier: string; target?: string } | undefined;
  /** The state of the work folder a journaled call's effect depends on (step-journal.ts callState), part of its identity. */
  journalState?: (input: Record<string, string>, signal: AbortSignal) => Promise<string | undefined>;
  run: (input: Record<string, string>, signal: AbortSignal) => Promise<{ text: string; isError?: boolean }>;
}

export type Gate = (call: Call) => Decision;

export interface AgentRequest extends Routing {
  role: Role;
  model: string;
  system: string;
  prompt: string;
  tools: AgentTool[];
  gate: Gate;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** Continue an earlier session of the same task agent (a step a person paused). Claude only; others start afresh. */
  resume?: string;
  /** The prompt to send when `resume` is used (the session has the rest); `prompt` is used without it. */
  resumePrompt?: string;
  signal?: AbortSignal;
  /**
   * What a person wrote to the agent while it works (SPEC §5.13), already framed; read after each batch of tool calls,
   * before the next model request, and given to the model with it. Undefined: nothing new.
   */
  inbox?: () => string | undefined;
  /** What the agent does as it goes, for the session screen: its visible text (never hidden reasoning) and refused calls. */
  onEvent?: (e: AgentEvent) => void;
}

export type AgentEvent = { kind: 'text'; text: string } | { kind: 'denied'; tool: string; reason: string };

export interface AgentResult {
  ok: boolean;
  text: string;
  usage: Usage;
  sessionId?: string;
  turns?: number;
  /** Calls the gate refused, with the reason given to the model. */
  denied: { tool: string; reason: string }[];
  /** Why it stopped when ok is false. */
  error?: 'max-turns' | 'budget' | 'execution' | 'quota' | 'aborted';
}

export interface ModelPort {
  structured<T>(req: StructuredRequest): Promise<StructuredResult<T>>;
  agent(req: AgentRequest): Promise<AgentResult>;
}

/** Raised when Claude refuses for lack of quota (subscription window) or rate limits: the task parks, it does not fail. */
export class QuotaError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'QuotaError';
  }
}

/** Where a person connects Claude for the profile they are in (Connections → Add → Claude). */
export const CLAUDE_CONNECT_LINK = '#connections/add/other/claude';

/**
 * Raised when Claude Code has no sign-in it may use in this profile ("Not logged in"), or the one it has was refused
 * (an expired or revoked token, a wrong key). Every profile connects its own Claude (owner 2026-12-31): there is no
 * sign-in shared across profiles, so the answer is always "connect Claude here", with the link to do it.
 */
export class ClaudeNotConnectedError extends Error {
  readonly code = 'claude-not-connected';
  readonly link = CLAUDE_CONNECT_LINK;
  constructor(readonly reason: 'missing' | 'refused', readonly detail?: string) {
    super(reason === 'missing'
      ? 'Claude is not connected in this profile: connect it in Connections → Add → Claude'
      : `Claude refused the sign-in of this profile${detail ? ` (${detail})` : ''}: connect Claude again in Connections → Add → Claude`);
    this.name = 'ClaudeNotConnectedError';
  }
}

/** Claude Code's own words for "no sign-in" and "the sign-in was refused", in an error or a result text. */
const NOT_LOGGED_IN = /\bnot logged in\b|please run \/login/i;
const REFUSED = /invalid api key|oauth token (has expired|has been revoked|is invalid)|authentication_error|invalid (x-api-key|bearer token)|\b401\b.*(unauthori[sz]ed|authentication)/i;

/** The ClaudeNotConnectedError a text of Claude Code means, if it is about its sign-in. */
export function claudeLoginError(text: string | undefined): ClaudeNotConnectedError | undefined {
  if (!text) return undefined;
  if (NOT_LOGGED_IN.test(text)) return new ClaudeNotConnectedError('missing');
  const m = REFUSED.exec(text);
  return m ? new ClaudeNotConnectedError('refused', m[0].slice(0, 80)) : undefined;
}

/** Validate a tool input against the closed string-only schema of AgentTool. */
export function checkToolInput(tool: AgentTool, input: unknown): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'input must be an object' };
  const obj = input as Record<string, unknown>;
  for (const k of Object.keys(obj)) if (!(k in tool.schema.properties)) return { ok: false, error: `unknown field "${k}"` };
  for (const k of tool.schema.required) if (typeof obj[k] !== 'string' || obj[k] === '') return { ok: false, error: `"${k}" is required` };
  for (const [k, v] of Object.entries(obj)) if (typeof v !== 'string') return { ok: false, error: `"${k}" must be a string` };
  return { ok: true, value: obj as Record<string, string> };
}
