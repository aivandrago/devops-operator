/**
 * ScriptedModel: a ModelPort without a model, for tests and `--model scripted` demos.
 * Structured answers come from a function per role; agent runs replay a list of tool calls through the real
 * gate and tools, so the policy path is exercised exactly as with Claude.
 */
import type { AgentRequest, AgentResult, ModelPort, Role, StructuredRequest, StructuredResult } from './model.js';
import { checkToolInput } from './model.js';

export interface ScriptedCall {
  tool: string;
  input: Record<string, string>;
}

export interface Script {
  structured?: Partial<Record<Role, (req: StructuredRequest) => unknown>>;
  /** Tool calls a task agent makes for a given prompt (matched by substring), then its final text. */
  agent?: (req: AgentRequest) => { calls: ScriptedCall[]; text: string };
  costUsd?: number;
}

export class ScriptedModel implements ModelPort {
  readonly log: { kind: 'structured' | 'agent'; role: Role; model: string; prompt: string }[] = [];

  constructor(private readonly script: Script) {}

  async structured<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    this.log.push({ kind: 'structured', role: req.role, model: req.model, prompt: req.prompt });
    const f = this.script.structured?.[req.role];
    if (!f) throw new Error(`no scripted ${req.role} answer`);
    return { value: f(req) as T, usage: { costUsd: this.script.costUsd ?? 0.01, model: req.model } };
  }

  async agent(req: AgentRequest): Promise<AgentResult> {
    this.log.push({ kind: 'agent', role: req.role, model: req.model, prompt: req.prompt });
    const plan = this.script.agent?.(req) ?? { calls: [], text: 'nothing to do' };
    const denied: AgentResult['denied'] = [];
    const outputs: string[] = [];
    for (const c of plan.calls) {
      if (req.signal?.aborted) break; // like the SDK: an aborted run takes no more tool calls
      const tool = req.tools.find((t) => t.name === c.tool);
      if (!tool) { denied.push({ tool: c.tool, reason: 'not offered' }); continue; }
      const checked = checkToolInput(tool, c.input);
      if (!checked.ok) { denied.push({ tool: c.tool, reason: checked.error }); continue; }
      const call = tool.toCall?.(checked.value);
      if (call) {
        const d = req.gate(call);
        if (d.verdict !== 'allow') { denied.push({ tool: c.tool, reason: d.reason }); continue; }
      }
      outputs.push((await tool.run(checked.value, req.signal ?? new AbortController().signal)).text);
    }
    return { ok: true, text: [plan.text, ...outputs].join('\n'), usage: { costUsd: this.script.costUsd ?? 0.01, model: req.model }, denied, turns: plan.calls.length + 1 };
  }
}
