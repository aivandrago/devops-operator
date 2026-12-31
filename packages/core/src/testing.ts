/**
 * ScriptedModel: a ModelPort without a model, for tests (`--model scripted:<file>` is a test fixture, not a user option).
 * Structured answers come from a function per role; agent runs replay a list of tool calls through the real
 * gate and tools, so the policy path is exercised exactly as with Claude.
 */
import type { AgentRequest, AgentResult, ModelPort, Role, StructuredRequest, StructuredResult } from './model.js';
import { checkToolInput } from './model.js';
import { DEFAULT_STYLE, Outbox } from './outbox.js';
import type { StateStore } from '@devops-operator/state';

export interface ScriptedCall {
  tool: string;
  input: Record<string, string>;
}

export interface Script {
  structured?: Partial<Record<Role, (req: StructuredRequest) => unknown>>;
  /** Tool calls a task agent makes for a given prompt (matched by substring), then its final text. */
  agent?: (req: AgentRequest) => {
    calls: ScriptedCall[];
    text: string;
    /**
     * How the agent reports the step when it was offered step_result and its calls do not report it: done (the default),
     * blocked or failed with `reason`, or none (it reports nothing).
     */
    outcome?: 'done' | 'blocked' | 'failed' | 'none';
    reason?: string;
  };
  costUsd?: number;
}

export class ScriptedModel implements ModelPort {
  readonly log: { kind: 'structured' | 'agent'; role: Role; model: string; prompt: string; heard?: string[] }[] = [];

  constructor(private readonly script: Script) {}

  async structured<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    this.log.push({ kind: 'structured', role: req.role, model: req.model, prompt: req.prompt });
    const f = this.script.structured?.[req.role];
    if (!f) throw new Error(`no scripted ${req.role} answer`);
    return { value: f(req) as T, usage: { costUsd: this.script.costUsd ?? 0.01, model: req.model } };
  }

  async agent(req: AgentRequest): Promise<AgentResult> {
    const entry: (typeof this.log)[number] = { kind: 'agent', role: req.role, model: req.model, prompt: req.prompt };
    this.log.push(entry);
    const given = this.script.agent?.(req) ?? { calls: [], text: 'nothing to do' };
    // like a model that follows its instructions: the step's outcome is reported last, unless the script says otherwise
    const reports = req.tools.some((t) => t.name === 'step_result') && given.outcome !== 'none' && !given.calls.some((c) => c.tool === 'step_result');
    const plan = reports ? { ...given, calls: [...given.calls, { tool: 'step_result', input: { outcome: given.outcome ?? 'done', reason: (given.reason || given.text || 'done').slice(0, 500) } }] } : given;
    const denied: AgentResult['denied'] = [];
    const deny = (tool: string, reason: string) => { denied.push({ tool, reason }); req.onEvent?.({ kind: 'denied', tool, reason }); };
    const outputs: string[] = [];
    if (plan.text) req.onEvent?.({ kind: 'text', text: plan.text });
    for (const c of plan.calls) {
      if (req.signal?.aborted) break; // like the SDK: an aborted run takes no more tool calls
      const tool = req.tools.find((t) => t.name === c.tool);
      if (!tool) { deny(c.tool, 'not offered'); continue; }
      const checked = checkToolInput(tool, c.input);
      if (!checked.ok) { deny(c.tool, checked.error); continue; }
      const call = tool.toCall?.(checked.value);
      if (call) {
        const d = req.gate(call);
        if (d.verdict !== 'allow') { deny(c.tool, d.reason); continue; }
      }
      const out = (await tool.run(checked.value, req.signal ?? new AbortController().signal)).text;
      if (c.tool !== 'step_result') outputs.push(out);
      // like the SDK's PostToolBatch hook: what a person wrote reaches the next turn
      const said = req.inbox?.();
      if (said) (entry.heard ??= []).push(said);
    }
    return { ok: true, text: [plan.text, ...outputs].join('\n'), usage: { costUsd: this.script.costUsd ?? 0.01, model: req.model }, denied, turns: given.calls.length + 1 };
  }
}

/**
 * An outbox that lets every kind go out by itself, approval notices too: for tests of the loop that are about something
 * else than the outbox (the default outbox keeps every message for a person's Send).
 */
export function autoOutbox(store: StateStore): Outbox {
  return new Outbox({ store, policy: () => ({ auto: ['question', 'approval', 'status-note', 'root-cause', 'summary', 'new-ticket'], notifyApprovals: 'auto', style: DEFAULT_STYLE }) });
}
