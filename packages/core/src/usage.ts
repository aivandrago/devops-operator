/**
 * Where the AI tokens go. Every model call writes one `model.usage` row: what it was for, its tokens and the cost the
 * SDK estimates. This file writes those rows and adds them up; polling, watches and scans make no call, so no row.
 */
import type { StateStore } from '@devops-operator/state';
import type { Usage } from './model.js';
import { auditKinds } from './audit-scan.js';
import { baseModelId, estimateCostUsd } from './agent-sdk.js';

export type Stage = 'triage' | 'plan' | 'work' | 'verify' | 'report' | 'slack-sort' | 'slack-reply' | 'external-agent' | 'chat' | 'knowledge' | 'learn' | 'vacuum' | 'second-opinion' | 'arbiter' | 'knowledge-chat' | 'failure' | 'autofix' | 'recheck';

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

const stageOf = (what: string): Stage => (what.startsWith('step ') ? 'work' : (what as Stage));

/** Model spend per UTC day for the last `days` days, oldest first, the last one today (the Inbox's spend sparkline). */
export function spendByDay(store: StateStore, o: { now: number; days: number }): number[] {
  const DAY = 86_400_000;
  const today = Math.floor(o.now / DAY);
  const out: number[] = Array(o.days).fill(0);
  for (const r of auditKinds(store).of(['model.usage'], { sinceMs: (today - o.days + 1) * DAY })) {
    const i = o.days - 1 - (today - Math.floor(r.at / DAY));
    if (i >= 0 && i < o.days) out[i] = out[i]! + ((r.data as Partial<Usage>).costUsd ?? 0);
  }
  // a correction counts on the day it corrects, not on the day it was written
  for (const c of corrections(store)) {
    const i = o.days - 1 - (today - Math.floor(Date.parse(`${c.day}T00:00:00Z`) / DAY));
    if (i >= 0 && i < o.days) out[i] = out[i]! + c.deltaUsd;
  }
  return out.map((x) => Math.round(x * 1e4) / 1e4);
}

/** The audit kind of a spend correction: model calls booked under their list price, booked again (append only). */
export const SPEND_CORRECTION = 'spend.correction';

/** One `spend.correction` row: the under-booked calls of one model on one UTC day. */
export interface SpendCorrectionDay {
  model: string;
  /** The UTC day of the calls, YYYY-MM-DD. */
  day: string;
  /** How many model.usage rows, what they had booked, their list price, and the difference booked now. */
  rows: number;
  bookedUsd: number;
  listUsd: number;
  deltaUsd: number;
  /** The seqs and times of the first and the last row corrected. */
  firstSeq: number;
  lastSeq: number;
  firstAt: number;
  lastAt: number;
  /** The difference per stage and per task (calls of no task under SLACK_SPEND), as the Spend page splits it. */
  stages: Record<string, number>;
  tasks: Record<string, number>;
  /** Only rows written before this time were looked at (epoch ms). */
  before: number;
  reason: string;
}

export interface SpendCorrection {
  model: string;
  before: number;
  dryRun: boolean;
  /** The rows a correction would write (dryRun) or wrote, oldest day first. */
  days: SpendCorrectionDay[];
  rows: number;
  bookedUsd: number;
  listUsd: number;
  deltaUsd: number;
  /** model.usage rows of the model left alone: corrected before, or booked at list price already. */
  alreadyCorrected: number;
  atList: number;
}

const r8 = (x: number) => Math.round(x * 1e8) / 1e8;

function corrections(store: StateStore): SpendCorrectionDay[] {
  return auditKinds(store).of([SPEND_CORRECTION]).map((r) => r.data as SpendCorrectionDay);
}

/**
 * Books again the calls of one model that the SDK booked under 0.9x their list price (the cost guard books every call
 * at list since it went live; calls before it were booked at what the SDK said). Append only: the model.usage rows stay
 * as written; one `spend.correction` row per UTC day carries the difference, and the spend counters of that day and
 * task grow by it, so the budget, the Spend page and the totals count it. A row is corrected once: a later run leaves
 * every row up to the last one a correction of that model and day covered. Own models (a provider) are never touched.
 */
export function correctSpend(store: StateStore, o: { model: string; before: number; now: number; reason: string; actor: string; dryRun?: boolean }): SpendCorrection {
  if (!o.model.trim()) throw new Error('a model to correct is needed');
  if (!Number.isFinite(o.before) || o.before > o.now) throw new Error('before is a time in the past');
  const want = baseModelId(o.model);
  // per day: the newest row a correction of this model covered
  const done = new Map<string, number>();
  for (const c of corrections(store)) if (baseModelId(c.model) === want) done.set(c.day, Math.max(done.get(c.day) ?? 0, c.lastSeq));
  const days = new Map<string, SpendCorrectionDay>();
  let alreadyCorrected = 0, atList = 0;
  for (const r of auditKinds(store).of(['model.usage'])) {
    if (r.at >= o.before) continue;
    const d = r.data as Partial<Usage> & { what?: string };
    if (!d.model || d.provider || baseModelId(d.model) !== want) continue;
    const day = new Date(r.at).toISOString().slice(0, 10);
    if (r.seq <= (done.get(day) ?? 0)) { alreadyCorrected++; continue; }
    const booked = d.costUsd ?? 0;
    const list = estimateCostUsd(d.model, { input_tokens: d.inputTokens, output_tokens: d.outputTokens, cache_read_input_tokens: d.cacheReadTokens, cache_creation_input_tokens: d.cacheWriteTokens });
    if (!(list > 0) || booked >= 0.9 * list) { atList++; continue; }
    const delta = list - booked;
    const c = days.get(day) ?? { model: want, day, rows: 0, bookedUsd: 0, listUsd: 0, deltaUsd: 0, firstSeq: r.seq, lastSeq: r.seq, firstAt: r.at, lastAt: r.at, stages: {}, tasks: {}, before: o.before, reason: o.reason };
    c.rows++; c.bookedUsd += booked; c.listUsd += list; c.deltaUsd += delta;
    c.lastSeq = r.seq; c.lastAt = r.at;
    const stage = stageOf(d.what ?? '');
    c.stages[stage] = (c.stages[stage] ?? 0) + delta;
    const task = r.task ?? SLACK_SPEND;
    c.tasks[task] = (c.tasks[task] ?? 0) + delta;
    days.set(day, c);
  }
  const out = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((c) => ({
    ...c, bookedUsd: r8(c.bookedUsd), listUsd: r8(c.listUsd), deltaUsd: r8(c.deltaUsd),
    stages: Object.fromEntries(Object.entries(c.stages).map(([k, v]) => [k, r8(v)])),
    tasks: Object.fromEntries(Object.entries(c.tasks).map(([k, v]) => [k, r8(v)])),
  }));
  if (!o.dryRun) {
    for (const c of out) {
      // the row first: it is what a second run reads to leave these calls alone
      store.audit({ actor: o.actor, kind: SPEND_CORRECTION, data: c });
      for (const [task, usd] of Object.entries(c.tasks)) if (usd > 0) store.addSpend(task, usd, c.day);
    }
  }
  const sum = (f: (c: SpendCorrectionDay) => number) => r8(out.reduce((a, c) => a + f(c), 0));
  return { model: want, before: o.before, dryRun: !!o.dryRun, days: out, rows: out.reduce((a, c) => a + c.rows, 0), bookedUsd: sum((c) => c.bookedUsd), listUsd: sum((c) => c.listUsd), deltaUsd: sum((c) => c.deltaUsd), alreadyCorrected, atList };
}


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
  // corrections (correctSpend): their money only, no call and no token; in the window when their last call is
  for (const c of corrections(store)) {
    if (c.lastAt < o.from) continue;
    const usd = (m: Map<string, TokenSum>, k: string, x: number) => { const s = m.get(k) ?? zero(); s.usd += x; m.set(k, s); };
    if (o.task) {
      const x = c.tasks[o.task];
      if (!x) continue;
      total.usd += x; usd(models, c.model, x); usd(tasks, o.task, x);
      continue;
    }
    total.usd += c.deltaUsd;
    usd(models, c.model, c.deltaUsd);
    for (const [st, x] of Object.entries(c.stages)) usd(stages, st, x);
    for (const [t, x] of Object.entries(c.tasks)) if (t !== SLACK_SPEND) usd(tasks, t, x);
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
