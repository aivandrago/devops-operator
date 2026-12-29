/**
 * How long a task takes (SPEC §5.10.18): from the history of finished tasks, no model call, $0.
 *
 * Samples: the newest finished tasks (Done; failed and stopped ones are left out, so are runs far longer than the rest),
 * of the same playbook and Service when there are enough, else of the playbook, else the playbook's own
 * `spec.estimateMinutes`, else every task of the profile. Machine time (triage, plan, executing, verifying) is estimated
 * apart from the time a task waits for people (approval, questions, blocks): that one depends on people, not on dop.
 * Each estimate is recorded on the task when it starts; when it ends, accuracy = actual / estimate, and the recent
 * accuracy of a playbook corrects its next estimates (the bias factor).
 */
import type { Catalogue } from '@devops-operator/resources';
import type { StateStore, Task, TaskEstimateRecord, TaskState, TaskTimes } from '@devops-operator/state';

export type EtaStage = 'triage' | 'plan' | 'approval' | 'executing' | 'verifying' | 'waiting';
/** The stages in the order a task goes through them (waiting, for questions and blocks, may come anywhere). */
export const ETA_STAGES: EtaStage[] = ['triage', 'plan', 'approval', 'executing', 'verifying'];
export const MACHINE_STAGES: EtaStage[] = ['triage', 'plan', 'executing', 'verifying'];
export const PEOPLE_STAGES: EtaStage[] = ['approval', 'waiting'];
/** Which stage the time in a state counts for. */
export const STATE_STAGE: Partial<Record<TaskState, EtaStage>> = {
  New: 'triage', Triaged: 'plan', Planned: 'plan', Clarifying: 'waiting', AwaitingApproval: 'approval', Executing: 'executing', Verifying: 'verifying', Blocked: 'waiting',
  NeedsPlaybook: 'waiting', Waiting: 'waiting',
};

/** Finished runs looked at per estimate. */
export const ETA_LAST = 30;
/** Samples needed before a narrower group is used. */
const MIN_SERVICE = 5;
const MIN_PLAYBOOK = 3;
const MIN_AGENT = 3;
/** A run longer than this many times the median is an outlier (once there are 5 runs). */
const OUTLIER = 5;
/** Recorded estimates whose accuracy makes the bias factor, and its bounds. */
const BIAS_LAST = 10;
const BIAS_MIN_RUNS = 3;

export type Basis = 'playbook+service' | 'playbook' | 'prior' | 'agent';
export type Confidence = 'low' | 'medium' | 'high';
export interface Range { p50: number; p80: number }

/** An estimate: machine time in ms (p50, p80), people's waiting apart, per stage when there is history. */
export interface Estimate extends Range {
  people: Range | null;
  stages: Partial<Record<EtaStage, Range>> | null;
  basis: Basis;
  /** "from 14 runs of p6-terraform-change". */
  basisText: string;
  n: number;
  confidence: Confidence;
  /** The correction from recent accuracy (1: none). */
  bias: number;
  /** p50 before the bias, recorded so the next bias reads the history, not itself. */
  raw: number;
}

/** One finished task as a sample. */
export interface Sample {
  machine: number;
  people: number;
  stages: Record<EtaStage, number>;
  playbook?: string;
  service?: string;
  ended: number;
  estimate?: TaskEstimateRecord;
}

export function stageTimes(ms: TaskTimes['ms'], live?: { state: TaskState; since: number; now: number }): Record<EtaStage, number> {
  const out: Record<EtaStage, number> = { triage: 0, plan: 0, approval: 0, executing: 0, verifying: 0, waiting: 0 };
  for (const [st, v] of Object.entries(ms)) { const g = STATE_STAGE[st as TaskState]; if (g && typeof v === 'number' && v > 0) out[g] += v; }
  if (live) { const g = STATE_STAGE[live.state]; if (g) out[g] += Math.max(0, live.now - live.since); }
  return out;
}
const sum = (s: Record<EtaStage, number>, of: EtaStage[]) => of.reduce((a, k) => a + s[k], 0);

export function sampleOf(t: TaskTimes): Sample | undefined {
  if (t.ended === undefined || t.outcome !== 'Done' || t.stopped) return undefined;
  const stages = stageTimes(t.ms);
  return { machine: sum(stages, MACHINE_STAGES), people: sum(stages, PEOPLE_STAGES), stages, ended: t.ended,
    ...(t.playbook ? { playbook: t.playbook } : {}), ...(t.service ? { service: t.service } : {}), ...(t.estimate ? { estimate: t.estimate } : {}) };
}

/** The q-quantile (0..1) of the numbers, linear between the two nearest; 0 for none. */
export function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const at = (s.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return s[lo]! + (s[hi]! - s[lo]!) * (at - lo);
}
const median = (xs: number[]) => quantile(xs, 0.5);

/** The runs far longer than the rest (a task left over a weekend) are left out, once there are enough to tell. */
export function withoutOutliers(xs: Sample[]): Sample[] {
  if (xs.length < 5) return xs;
  const m = median(xs.map((x) => x.machine));
  return m > 0 ? xs.filter((x) => x.machine <= m * OUTLIER) : xs;
}

export function confidenceOf(n: number, r: Range, basis: Basis): Confidence {
  if (basis === 'prior' || n < 4 || r.p50 <= 0) return 'low';
  const spread = r.p80 / r.p50;
  if (n >= 10 && spread <= 1.6) return 'high';
  if (spread <= 2.5) return 'medium';
  return 'low';
}

/** The median accuracy of the group's recent recorded estimates (actual / estimate before the bias), bounded; 1 when too few. */
export function biasOf(xs: Sample[]): number {
  const ratios = xs.filter((x) => x.estimate && (x.estimate.raw ?? x.estimate.p50) > 0).slice(0, BIAS_LAST).map((x) => x.machine / (x.estimate!.raw ?? x.estimate!.p50));
  if (ratios.length < BIAS_MIN_RUNS) return 1;
  const b = median(ratios);
  if (Math.abs(b - 1) < 0.1) return 1;
  return Math.round(Math.min(2, Math.max(0.5, b)) * 100) / 100;
}

const range = (xs: number[], k = 1): Range => ({ p50: Math.round(median(xs) * k), p80: Math.round(quantile(xs, 0.8) * k) });

export interface EstimateQuery { playbook?: string; service?: string; /** the playbook's spec.estimateMinutes */ prior?: number }

/**
 * The estimate for a task from finished tasks (any order; the newest ETA_LAST of the group are used), or undefined
 * when there is neither history nor a prior.
 */
export function estimate(history: (TaskTimes | Sample)[], q: EstimateQuery, o: { last?: number } = {}): Estimate | undefined {
  const last = o.last ?? ETA_LAST;
  const all = history.map((h) => ('machine' in h ? h : sampleOf(h))).filter((x): x is Sample => !!x).sort((a, b) => b.ended - a.ended);
  const pick = (f: (x: Sample) => boolean) => withoutOutliers(all.filter(f).slice(0, last));
  const groups: [Basis, Sample[], number, string][] = [];
  if (q.playbook && q.service) groups.push(['playbook+service', pick((x) => x.playbook === q.playbook && x.service === q.service), MIN_SERVICE, `${q.playbook} on ${q.service}`]);
  if (q.playbook) groups.push(['playbook', pick((x) => x.playbook === q.playbook), MIN_PLAYBOOK, q.playbook]);
  const g = groups.find(([, xs, min]) => xs.length >= min);
  if (!g && q.prior && q.prior > 0) {
    const p50 = Math.round(q.prior * 60_000);
    // the playbook's own runs so far (too few to count) still correct the figure a person wrote
    const bias = biasOf(all.filter((x) => x.playbook === q.playbook));
    return { p50: Math.round(p50 * bias), p80: Math.round(p50 * 1.5 * bias), people: null, stages: null, basis: 'prior', basisText: `from the playbook's estimate (${q.prior} min)`, n: 0, confidence: 'low', bias, raw: p50 };
  }
  const [basis, xs, , what] = g ?? ['agent' as Basis, pick(() => true), MIN_AGENT, 'all tasks'];
  if (!g && xs.length < MIN_AGENT) return undefined;
  const bias = biasOf(xs);
  const machine = range(xs.map((x) => x.machine));
  const out = range(xs.map((x) => x.machine), bias);
  const stages: Partial<Record<EtaStage, Range>> = {};
  for (const s of [...ETA_STAGES, 'waiting' as EtaStage]) if (xs.some((x) => x.stages[s] > 0)) stages[s] = range(xs.map((x) => x.stages[s]), PEOPLE_STAGES.includes(s) ? 1 : bias);
  const waited = xs.filter((x) => x.people > 0);
  return { ...out, people: waited.length ? range(xs.map((x) => x.people)) : null, stages, basis, basisText: `from ${xs.length} run${xs.length === 1 ? '' : 's'} of ${what}`,
    n: xs.length, confidence: confidenceOf(xs.length, machine, basis), bias, raw: machine.p50 };
}

/** What a task shows: its estimate and where it is against it. Times in ms; null where nothing can be said. */
export interface EtaView extends Range {
  people: Range | null;
  stages: Partial<Record<EtaStage, Range>> | null;
  basis: Basis;
  basisText: string;
  n: number;
  confidence: Confidence;
  bias: number;
  /** The stage the task is in now (undefined when it ended). */
  stage?: EtaStage;
  /** Wall time since it started, and its machine and people parts. */
  elapsed: number;
  machineSpent: number;
  peopleSpent: number;
  /** Time spent per stage so far. */
  spent: Record<EtaStage, number>;
  /** While it waits for a person: for how long now. */
  waiting: number | null;
  /** Machine time left (null once it ended). */
  remaining: Range | null;
  /** Past its p80: overall, or in the stage it is in. */
  runningLong: boolean;
  stageLong: boolean;
  /** Ended: what it took, the estimate recorded at its start and actual / estimate. */
  actual?: { machine: number; people: number; total: number };
  recorded?: TaskEstimateRecord;
  accuracy?: number;
}

/** Where a task stands against its estimate. `est` is the estimate for it now; a recorded one wins for an ended task. */
export function etaView(est: Estimate | undefined, t: TaskTimes | undefined, task: Task, now: number): EtaView | null {
  const ended = task.state === 'Done' || task.state === 'Failed';
  const rec = t?.estimate;
  const base: Estimate | undefined = est ?? (rec ? { p50: rec.p50, p80: rec.p80, people: rec.people ? { p50: rec.people, p80: rec.people } : null, stages: null, basis: rec.basis as Basis, basisText: `estimated at the start (${rec.basis})`, n: rec.n, confidence: rec.confidence, bias: 1, raw: rec.p50 } : undefined);
  if (!base) return null;
  const live = t && !ended ? { state: task.state, since: t.stateAt, now } : undefined;
  const spent = t ? stageTimes(t.ms, live) : stageTimes({}, { state: task.state, since: task.created, now });
  const machine = sum(spent, MACHINE_STAGES);
  const people = sum(spent, PEOPLE_STAGES);
  const stage = ended ? undefined : STATE_STAGE[task.state];
  const out: EtaView = { p50: base.p50, p80: base.p80, people: base.people, stages: base.stages, basis: base.basis, basisText: base.basisText, n: base.n, confidence: base.confidence, bias: base.bias,
    elapsed: Math.max(0, (ended ? t?.ended ?? task.updated : now) - (t?.started ?? task.created)), machineSpent: machine, peopleSpent: people, spent, waiting: null, remaining: null, runningLong: false, stageLong: false,
    ...(stage ? { stage } : {}) };
  if (ended) {
    out.actual = { machine, people, total: out.elapsed };
    if (rec) { out.recorded = rec; if (task.state === 'Done' && rec.p50 > 0) out.accuracy = Math.round((machine / rec.p50) * 100) / 100; }
    return out;
  }
  if (stage && PEOPLE_STAGES.includes(stage) && t) out.waiting = Math.max(0, now - t.stateAt);
  out.remaining = remainingOf(base, spent, stage);
  out.runningLong = machine > base.p80;
  const sr = stage && base.stages ? base.stages[stage] : undefined;
  out.stageLong = !!(sr && stage && MACHINE_STAGES.includes(stage) && spent[stage] > sr.p80 && sr.p80 > 0);
  return out;
}

/** Machine time left: per stage when known (the stages behind count nothing, the current one what is left of it). */
export function remainingOf(est: Estimate, spent: Record<EtaStage, number>, stage: EtaStage | undefined): Range {
  if (!est.stages) {
    const m = sum(spent, MACHINE_STAGES);
    return { p50: Math.max(0, est.p50 - m), p80: Math.max(0, est.p80 - m) };
  }
  // waiting (a question, a block) holds the task where it was: the furthest stage it reached
  let pos = stage && stage !== 'waiting' ? ETA_STAGES.indexOf(stage) : Math.max(0, ...ETA_STAGES.map((s, i) => (spent[s] > 0 ? i : 0)));
  if (pos < 0) pos = 0;
  const left: Range = { p50: 0, p80: 0 };
  ETA_STAGES.forEach((s, i) => {
    if (!MACHINE_STAGES.includes(s) || i < pos) return;
    const r = est.stages![s];
    if (!r) return;
    left.p50 += i === pos ? Math.max(0, r.p50 - spent[s]) : r.p50;
    left.p80 += i === pos ? Math.max(0, r.p80 - spent[s]) : r.p80;
  });
  return { p50: Math.round(left.p50), p80: Math.round(left.p80) };
}

/**
 * Accuracy per playbook: of the finished tasks with a recorded estimate. `runs` are the Done ones (what estimates are
 * made from); `ended` counts every finished run of the newest `last` (failed and stopped too) and `failed` those of them
 * that did not end Done, so a playbook whose runs keep failing is listed and says why it has no estimate.
 */
export interface AccuracyRow { playbook: string; runs: number; estimated: number; medianRatio: number | null; withinP80: number | null; p50: number | null; ended: number; failed: number }

export function accuracy(history: TaskTimes[], o: { last?: number } = {}): { playbooks: AccuracyRow[]; all: AccuracyRow } {
  const last = o.last ?? ETA_LAST;
  const finished = history.filter((t) => t.ended !== undefined).sort((a, b) => b.ended! - a.ended!);
  const xs = finished.map(sampleOf).filter((x): x is Sample => !!x);
  const nameOf = (x: { playbook?: string }) => x.playbook ?? '(no playbook)';
  const row = (name: string, ys: Sample[], fin: TaskTimes[]): AccuracyRow => {
    const e = ys.filter((y) => y.estimate && y.estimate.p50 > 0);
    const ratios = e.map((y) => y.machine / y.estimate!.p50);
    return { playbook: name, runs: ys.length, estimated: e.length, medianRatio: ratios.length ? Math.round(median(ratios) * 100) / 100 : null,
      withinP80: e.length ? Math.round((e.filter((y) => y.machine <= y.estimate!.p80).length / e.length) * 100) : null, p50: ys.length ? Math.round(median(ys.map((y) => y.machine))) : null,
      ended: fin.length, failed: fin.filter((t) => !sampleOf(t)).length };
  };
  const names = [...new Set(finished.map(nameOf))].sort();
  const playbooks = names.map((n) => row(n, xs.filter((x) => nameOf(x) === n).slice(0, last), finished.filter((t) => nameOf(t) === n).slice(0, last)))
    .sort((a, b) => b.runs - a.runs || b.ended - a.ended || a.playbook.localeCompare(b.playbook));
  return { playbooks, all: row('all', xs.slice(0, last * 10), finished.slice(0, last * 10)) };
}

/** The estimates of one profile, read from its store. */
export class Estimates {
  constructor(private readonly o: { store: StateStore; workspace: string; prior?: (playbook: string) => number | undefined; now?: () => number }) {}

  private now(): number { return (this.o.now ?? Date.now)(); }
  /** The finished tasks the estimates read (the newest 2000). */
  history(): TaskTimes[] {
    try { return this.o.store.taskTimes({ workspace: this.o.workspace, ended: true, limit: 2000 }); } catch { return []; }
  }

  estimateFor(task: Pick<Task, 'playbook'>, service?: string, history = this.history()): Estimate | undefined {
    const prior = task.playbook ? this.o.prior?.(task.playbook) : undefined;
    return estimate(history, { ...(task.playbook ? { playbook: task.playbook } : {}), ...(service ? { service } : {}), ...(prior ? { prior } : {}) });
  }

  /** Views of many tasks with one read of the history. */
  views(tasks: Task[]): Map<string, EtaView | null> {
    const history = this.history();
    let times: Map<string, TaskTimes>;
    try { times = new Map(this.o.store.taskTimes({ workspace: this.o.workspace }).map((t) => [t.task, t])); } catch { times = new Map(); }
    const now = this.now();
    const out = new Map<string, EtaView | null>();
    // one estimate per playbook and Service: a long list asks for the same few many times
    const memo = new Map<string, Estimate | undefined>();
    const of = (t: Task, service?: string) => {
      const k = `${t.playbook ?? ''}\u0000${service ?? ''}`;
      if (!memo.has(k)) memo.set(k, this.estimateFor(t, service, history));
      return memo.get(k);
    };
    for (const t of tasks) {
      const tt = times.get(t.key);
      const ended = t.state === 'Done' || t.state === 'Failed';
      out.set(t.key, etaView(ended && tt?.estimate ? undefined : of(t, tt?.service), tt, t, now));
    }
    return out;
  }

  view(task: Task): EtaView | null { return this.views([task]).get(task.key) ?? null; }

  /**
   * Record the estimate on the task as it starts. One made without a playbook (at intake) is replaced once triage
   * chose one; one made with a playbook stays: it is what the task is measured against.
   */
  record(key: string, service?: string): TaskEstimateRecord | undefined {
    const { store } = this.o;
    const task = store.getTask(key);
    if (!task || task.workspace !== this.o.workspace) return undefined;
    const have = store.getTaskTimes(key)?.estimate;
    if (have && (have.basis !== 'agent' || !task.playbook)) return have;
    const e = this.estimateFor(task, service);
    if (!e) return undefined;
    const rec: TaskEstimateRecord = { p50: e.p50, p80: e.p80, ...(e.people ? { people: e.people.p50 } : {}), basis: e.basis, n: e.n, confidence: e.confidence, at: this.now(), raw: e.raw };
    store.setTaskEstimate(key, rec, service);
    return rec;
  }

  accuracy(): ReturnType<typeof accuracy> { return accuracy(this.history()); }
}

/** A playbook's own estimate (its `spec.estimateMinutes`) in the catalogue in force. */
export function playbookEstimate(cat: () => Catalogue): (playbook: string) => number | undefined {
  return (pb) => (cat().ofKind('Playbook').find((e) => e.name === pb)?.resource?.spec as { estimateMinutes?: number } | undefined)?.estimateMinutes;
}

/** A duration as people read it: "<1 min", "~12 min", "~1.5 h", "~6 h". */
export function durText(ms: number): string {
  const m = ms / 60_000;
  if (m < 1) return '<1 min';
  if (m < 90) return `~${Math.round(m)} min`;
  const h = m / 60;
  return `~${h < 10 ? Math.round(h * 2) / 2 : Math.round(h)} h`;
}

/** One line for lists (MCP, the terminal): "~12 min left", "≈ 25 min", "waiting for you 40 min; then ~8 min", "took 31 min (est. 25)". */
export function etaText(v: EtaView | null | undefined): string | null {
  if (!v) return null;
  if (v.actual) return `took ${durText(v.actual.machine)}${v.recorded ? ` (est. ${durText(v.recorded.p50).replace('~', '')})` : ''}`;
  if (v.waiting !== null && v.remaining) return `waiting ${durText(v.waiting).replace('~', '')}; then ${durText(v.remaining.p50)}`;
  if (v.runningLong) return `running long (est. ${durText(v.p50).replace('~', '')})`;
  if (v.remaining && v.machineSpent > 0) return `${durText(v.remaining.p50)} left`;
  return `≈ ${durText(v.p50).replace('~', '')}`;
}
