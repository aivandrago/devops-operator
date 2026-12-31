/**
 * How an agent step ends (SPEC §7.3): `done` only on success. The agent reports its outcome with the `step_result`
 * tool (done, blocked or failed, and the reason); core then checks what it saw itself. A step ends blocked when the agent
 * says so, when it reported nothing, when every tool call of the step was refused or failed (for example its credentials
 * could not be minted; for an output step core checks the draft when it writes it), or when the step's required output
 * (`expects`) is missing. A blocked step stops the task in
 * Blocked with the reason; it never goes on to the next step.
 */
import type { PlanStep } from '@devops-operator/state';
import type { AgentResult, AgentTool } from './model.js';
import type { Redactor } from './redact.js';

export type StepOutcome = 'done' | 'blocked' | 'failed';
export const STEP_OUTCOMES: readonly StepOutcome[] = ['done', 'blocked', 'failed'];

/**
 * noChange (owner 2026-12-30, after MCP-5-r1 ended Blocked for a right "nothing to change"): the agent concluded, with
 * outcome done, that nothing needs to change. A structured flag, never read from the words: the later steps that would
 * write (a change, a pull request, an apply) are skipped and the task ends Done with "no change needed".
 */
export interface StepReport { outcome?: StepOutcome; reason?: string; noChange?: boolean }

/** One tool call of the step as core saw it: the tool, whether it worked, and the links in its output. */
export interface StepCall { tool: string; ok: boolean; command?: string; urls: string[]; error?: string }

export interface StepVerdict { outcome: StepOutcome; reason: string; by: 'agent' | 'core' }

export const STEP_RESULT = 'step_result';

export const STEP_RESULT_NOTE = [
  `When you finish this step, call ${STEP_RESULT} once with its outcome and the reason in one or two sentences:`,
  '- done: the step\'s work is really done (what you found or did);',
  '- blocked: you could not do it (no access, credentials could not be prepared, something is missing that a person must give or fix);',
  '- failed: you tried and it went wrong.',
  'Never report done when you could not do the step: core stops the task on blocked or failed and a person retries it after the fix.',
  'If you found for certain that nothing needs to change (the code or config already does what the ticket asks), report done with noChange "yes" and say why: the steps that would change something or open a pull request are then skipped, and the task ends done with "no change needed". Never set it on a step you could not do.',
].join('\n');

const URL = /https?:\/\/[^\s"'<>)\]]+/g;
const PR_URL = /^https?:\/\/\S+\/(?:pulls?|pull-requests|merge_requests)\/\d+/;

/** The step_result tool and what it was told (the last call counts). */
export function stepResultTool(): { tool: AgentTool; report: StepReport; calls: StepCall[] } {
  const report: StepReport = {};
  const tool: AgentTool = {
    name: STEP_RESULT,
    description: 'Report how this plan step ended: outcome done, blocked or failed, and the reason. Call it once, at the end of the step.',
    schema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', description: 'done, blocked or failed' },
        reason: { type: 'string', description: 'what was done, or why it could not be done (for a person to act on)' },
        noChange: { type: 'string', description: '"yes" with outcome done only, when you concluded that nothing needs to change: the later steps that would write a change or open a pull request are skipped. Leave it out otherwise' },
      },
      required: ['outcome', 'reason'],
      additionalProperties: false,
    },
    run: async (i) => {
      const o = String(i.outcome ?? '').trim().toLowerCase();
      if (!STEP_OUTCOMES.includes(o as StepOutcome)) return { text: `outcome must be one of ${STEP_OUTCOMES.join(', ')}`, isError: true };
      report.outcome = o as StepOutcome;
      report.reason = String(i.reason ?? '').slice(0, 1000);
      const nc = String(i.noChange ?? '').trim().toLowerCase();
      if (o === 'done' && ['yes', 'true'].includes(nc)) report.noChange = true; else delete report.noChange;
      return { text: `recorded: ${o}${report.noChange ? ', no change needed' : ''}` };
    },
  };
  return { tool, report, calls: [] };
}

/** The same tools, each call recorded in `calls` (the tool, whether it worked, the links its output has). */
export function trackCalls(tools: AgentTool[], calls: StepCall[]): AgentTool[] {
  return tools.map((t) => ({
    ...t,
    run: async (i, signal) => {
      let r: { text: string; isError?: boolean };
      try { r = await t.run(i, signal); } catch (e) {
        calls.push({ tool: t.name, ok: false, ...(i.command ? { command: i.command } : {}), urls: [], error: (e as Error).message.slice(0, 300) });
        throw e;
      }
      recordCall(calls, t.name, i, r);
      return r;
    },
  }));
}

/** One call and its answer in `calls` (also a call the step journal answered from its record, which runs nothing). */
export function recordCall(calls: StepCall[], tool: string, i: Record<string, string>, r: { text: string; isError?: boolean }): void {
  calls.push({ tool, ok: !r.isError, ...(i.command ? { command: i.command } : {}), urls: (r.text.match(URL) ?? []).slice(0, 20), ...(r.isError ? { error: r.text.slice(0, 300) } : {}) });
}

/** What the step's required output needs to be there, or undefined when it is. */
function missingOutput(step: PlanStep, calls: StepCall[]): string | undefined {
  const ok = calls.filter((c) => c.ok);
  if (step.expects === 'comment') {
    const posted = ok.some((c) => /comment/i.test(c.tool) || (c.command !== undefined && /\bcomment\b/.test(c.command)));
    return posted ? undefined : 'the step must write in the ticket, and no comment was posted';
  }
  if (step.expects === 'pull-request') {
    const pr = ok.some((c) => c.urls.some((u) => PR_URL.test(u)) || /pull_?request/i.test(c.tool));
    return pr ? undefined : 'the step must open a pull request, and no pull request URL came back from a tool';
  }
  return undefined;
}

/** How the step ended: the agent's report first; then core forces blocked on what it saw. */
export function judgeStep(step: PlanStep, report: StepReport, calls: StepCall[], denied: AgentResult['denied'], credFailed: number, redact: Redactor): StepVerdict {
  const said = report.reason ? redact(report.reason).slice(0, 1000) : '';
  if (report.outcome === 'blocked' || report.outcome === 'failed') return { outcome: report.outcome, reason: said || `the agent reported ${report.outcome}`, by: 'agent' };
  const used = calls.filter((c) => c.tool !== STEP_RESULT);
  const refused = denied.filter((d) => d.tool !== STEP_RESULT);
  // an output step: core checks the draft itself when it writes (a step without a draft blocks there, with what is missing)
  if (!step.output && used.length + refused.length > 0 && !used.some((c) => c.ok)) {
    const last = used.filter((c) => c.error).at(-1)?.error ?? refused.at(-1)?.reason ?? '';
    const creds = credFailed ? `; credentials could not be minted ${credFailed} time(s)` : '';
    return { outcome: 'blocked', reason: `every tool call of this step was refused or failed (${used.length + refused.length})${creds}${last ? `; last: ${redact(last).replace(/\s+/g, ' ').slice(0, 300)}` : ''}${said ? `. The agent said: ${said}` : ''}`, by: 'core' };
  }
  // "nothing needs to change" (noChange): a step that had to open a pull request or comment has nothing to show
  const missing = report.outcome === 'done' && report.noChange ? undefined : missingOutput(step, used);
  if (missing) return { outcome: 'blocked', reason: `${missing}${said ? `. The agent said: ${said}` : ''}`, by: 'core' };
  if (!report.outcome) return { outcome: 'blocked', reason: `the agent ended the step without reporting its outcome (${STEP_RESULT})`, by: 'core' };
  return { outcome: 'done', reason: said, by: 'agent' };
}
