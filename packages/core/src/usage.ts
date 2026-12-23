/**
 * Where the AI tokens go. Every model call writes one `model.usage` row: what it was for, its tokens and the cost the
 * SDK estimates. This file writes those rows and adds them up; polling, watches and scans make no call, so no row.
 */
import type { StateStore } from '@devops-operator/state';
import type { Usage } from './model.js';
import { auditKinds } from './audit-scan.js';

export type Stage = 'triage' | 'plan' | 'work' | 'verify' | 'report' | 'slack-sort' | 'slack-reply' | 'external-agent' | 'chat' | 'knowledge' | 'learn' | 'vacuum' | 'second-opinion' | 'arbiter' | 'knowledge-chat';

/** Spend of calls that belong to no ticket is kept under this name, so the daily budget counts it too. */
export const SLACK_SPEND = 'slack';

export function recordUsage(store: StateStore, u: Usage, what: string, task?: string): void {
  if (u.costUsd > 0) store.addSpend(task ?? SLACK_SPEND, u.costUsd);
  store.audit({ ...(task ? { task } : {}), actor: 'core', kind: 'model.usage', data: { what, ...u } });
}

export interface TokenSum { calls: number; input: number; cacheRead: number; cacheWrite: number; output: number; tokens: number; usd: number }
const zero = (): TokenSum => ({ calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 0, usd: 0 });

function add(s: TokenSum, u: Partial<Usage>): void {
  const [input, cacheRead, cacheWrite, output] = [u.inputTokens ?? 0, u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0, u.outputTokens ?? 0];
  s.calls++;
  s.input += input; s.cacheRead += cacheRead; s.cacheWrite += cacheWrite; s.output += output;
  s.tokens += input + cacheRead + cacheWrite + output;
  s.usd += u.costUsd ?? 0;
}

/** Model spend per UTC day for the last `days` days, oldest first, the last one today (the Inbox's spend sparkline). */
export function spendByDay(store: StateStore, o: { now: number; days: number }): number[] {
  const DAY = 86_400_000;
  const today = Math.floor(o.now / DAY);
  const out: number[] = Array(o.days).fill(0);
  for (const r of auditKinds(store).of(['model.usage'], { sinceMs: (today - o.days + 1) * DAY })) {
    const i = o.days - 1 - (today - Math.floor(r.at / DAY));
    if (i >= 0 && i < o.days) out[i] = out[i]! + ((r.data as Partial<Usage>).costUsd ?? 0);
  }
  return out.map((x) => Math.round(x * 1e4) / 1e4);
}

const stageOf = (what: string): Stage => (what.startsWith('step ') ? 'work' : (what as Stage));

export interface UsageView {
  from: number;
  total: TokenSum;
  stages: ({ stage: Stage } & TokenSum)[];
  /** By model; an own model (SPEC §5.1.1) carries its provider and whether it runs in your network. */
  models: ({ model: string; provider?: string; local?: boolean } & TokenSum)[];
  /** The calls own models answered (any ModelProvider): what they would have cost is not counted, only their own price. */
  own: TokenSum & { local: TokenSum };
  /** The ten most expensive tickets. */
  tasks: ({ task: string; title: string } & TokenSum)[];
  /** Slack messages in watched channels: how many plain code sorted, and how many the model had to read. */
  slack: { messages: number; byCode: number; byModel: number };
}

export function usageView(store: StateStore, o: { from: number; task?: string }): UsageView {
  const total = zero();
  const stages = new Map<string, TokenSum>();
  const models = new Map<string, TokenSum>();
  const tasks = new Map<string, TokenSum>();
  const slack = { messages: 0, byCode: 0, byModel: 0 };
  const own = { ...zero(), local: zero() };
  const kindOf = new Map<string, { provider: string; local: boolean }>();
  const put = (m: Map<string, TokenSum>, k: string, u: Partial<Usage>) => { const s = m.get(k) ?? zero(); add(s, u); m.set(k, s); };
  // one task's rows come by the task index; all of them from the kind cache (no index by kind)
  for (const r of o.task ? store.auditOf(['model.usage', 'slack.sorted'], { sinceMs: o.from, task: o.task }) : auditKinds(store).of(['model.usage', 'slack.sorted'], { sinceMs: o.from })) {
    if (r.kind === 'slack.sorted') {
      const d = r.data as { messages: number; byModel: number };
      slack.messages += d.messages; slack.byModel += d.byModel; slack.byCode += d.messages - d.byModel;
    }
    if (r.kind !== 'model.usage') continue;
    const d = r.data as Partial<Usage> & { what: string };
    add(total, d);
    put(stages, stageOf(d.what), d);
    if (d.model) put(models, d.model, d);
    if (d.model && d.provider) kindOf.set(d.model, { provider: d.provider, local: d.local === true });
    if (d.provider) { add(own, d); if (d.local) add(own.local, d); }
    if (r.task) put(tasks, r.task, d);
  }
  const top = (a: TokenSum, b: TokenSum) => b.usd - a.usd || b.tokens - a.tokens;
  return {
    from: o.from, total, slack,
    stages: [...stages].map(([stage, s]) => ({ stage: stage as Stage, ...s })).sort(top),
    models: [...models].map(([model, s]) => ({ model, ...(kindOf.get(model) ?? {}), ...s })).sort(top),
    own,
    tasks: [...tasks].map(([task, s]) => ({ task, title: store.getTask(task)?.title ?? '', ...s })).sort(top).slice(0, 10),
  };
}

/** The model spend of a period by service, for the Canvas's Cost layer (SPEC §11.4). */
export interface ServiceSpend {
  from: number;
  /** Where the money comes from: `tokens` = the model calls of tasks, by the service each task is about. */
  source: 'tokens';
  total: { usd: number; tokens: number };
  services: { service: string; usd: number; tokens: number; tasks: number }[];
  /** Spend of tasks with no known service, and of calls that belong to no task (Slack sorting, chats, the learn step). */
  unassigned: { usd: number; tokens: number };
}

/**
 * The model spend since `from` by service: each `model.usage` row of a task counts for the service recorded for that
 * task (`task.service`, the newest one: a person's choice or core's match); a task without one, and a call of no task,
 * count as unassigned. One read of each kind, no model call.
 */
export function usageByService(store: StateStore, o: { from: number }): ServiceSpend {
  const svc = new Map<string, string | null>();
  for (const r of store.auditOf(['task.service'])) if (r.task) svc.set(r.task, ((r.data as { service?: string | null }).service) || null);
  const by = new Map<string, { usd: number; tokens: number; tasks: Set<string> }>();
  const total = { usd: 0, tokens: 0 }, unassigned = { usd: 0, tokens: 0 };
  for (const r of store.auditOf(['model.usage'], { sinceMs: o.from })) {
    const s = zero();
    add(s, r.data as Partial<Usage>);
    total.usd += s.usd; total.tokens += s.tokens;
    const name = r.task ? svc.get(r.task) : null;
    if (!name) { unassigned.usd += s.usd; unassigned.tokens += s.tokens; continue; }
    const x = by.get(name) ?? { usd: 0, tokens: 0, tasks: new Set<string>() };
    x.usd += s.usd; x.tokens += s.tokens; x.tasks.add(r.task!);
    by.set(name, x);
  }
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  return {
    from: o.from, source: 'tokens', total: { usd: r6(total.usd), tokens: total.tokens }, unassigned: { usd: r6(unassigned.usd), tokens: unassigned.tokens },
    services: [...by].map(([service, x]) => ({ service, usd: r6(x.usd), tokens: x.tokens, tasks: x.tasks.size })).sort((a, b) => b.usd - a.usd || b.tokens - a.tokens || a.service.localeCompare(b.service)),
  };
}
