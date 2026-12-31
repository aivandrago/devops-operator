/**
 * Knowledge → To review as one list (owner 2026-12-29, "D · E · F"): every item that waits for a person, once, with
 * the answer dop recommends preselected, grouped by where it came from (one group per task, then the learn step's other
 * work, facts people, agents and imports proposed, possible duplicates, the vacuum's archive suggestions, the second
 * opinion's corrections). The number on the tab, the menu and the tile is `total`, which is exactly the items listed.
 *
 * - **Made from the quick answers.** Each item is a quick question (SPEC §5.6.8) with a batch split into its parts, so a
 *   learned fact is one line, never twice; the vacuum's archives and the second opinion's corrections come from the
 *   Accept all plan (knowledge-accept.ts). Answering one anywhere (here, the Inbox, the task page, Details) goes
 *   through the same API (`/api/knowledge/quick/answer`, `/api/knowledge/quick/accept-all`), so it is gone everywhere.
 * - **A recommendation, or "you decide".** dop preselects an answer when it has something to go on (`deskPick`): a
 *   confidence outside the unsure middle, its own review of the item, the model's wording, a duplicate or conflict
 *   the clean-up found, the vacuum's reason, the second opinion's suggestion. Accept N recommended applies those only.
 * - **What dop did by itself.** `accepted`: what the learn step took in at once (at or above `minConfidence`) and what
 *   the auto mode and the standing policy accepted (the scored scope too), this week, each with Undo, who added it (the
 *   AI: the learn step; the policy: a person's standing decision), its score, and whether a person has seen it: "Seen
 *   and fine (N)" marks them seen (Undo per item). An item a person has not seen is "not yet seen".
 * - **Scores.** Each fact carries the knowledge worker's score and its grounds when it has one (SPEC §5.22.8), and the
 *   permission class read by code (`permissionRule`): such an item always waits for a person.
 * - **By import** (owner 2026-12-31): the facts one knowledge import proposed are one group per import (`import:I3`), with
 *   its file, date and count, so a person confirms all of them at once (`confirmAll`): one request, the existing
 *   batches of Accept all (500 a batch) with their Undo for 7 days. What looks like a secret (a value the import masked)
 *   or conflicts (a contradiction, a possible replacement, its chain superseded it) is held: listed, never confirmed in
 *   bulk. What the clean-up groups as a duplicate or conflict waits there, counted on its import's group.
 * - **The week.** `stats`: per day, what dop decided by itself, what a person decided and what still waits, from the
 *   audit; and how many would come to a person a week at each auto-accept threshold (`estimate`).
 */
import type { KnowledgeStore, StateStore } from '@devops-operator/state';
import { KnowledgeError } from '@devops-operator/state';
import type { AutoApply, RecEntry } from './knowledge-accept.js';
import type { Learner } from './knowledge-learn.js';
import type { QuickAnswer, QuickQuestion, QuickReview } from './knowledge-quick.js';
import { sameWorkspace } from './profile-rename.js';
import { liveScore, permissionRule } from './knowledge-score.js';
import { BATCH_MAX } from './knowledge-accept.js';
import { makeRedactor } from './redact.js';

const DAY = 86_400_000;
/** dop is unsure between these: a confidence here (and nothing else to go on) leaves the answer to the person. */
export const UNSURE_LOW = 0.4;
export const UNSURE_HIGH = 0.6;
/** The thresholds the To review header offers for "auto-accept from confidence", each with its estimate. */
export const DESK_THRESHOLDS = [0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95];
/** The Inbox shows this many of a task's items as rows; the rest are a click away. */
export const DESK_TASK_ROWS = 4;
const VIEW_CACHE_MS = 2_000;
const SEEN_KEY = 'W:auto-ok';

export type DeskGroupKind = 'task' | 'learn' | 'import' | 'proposed' | 'cleanup' | 'vacuum' | 'second';
export const DESK_GROUP_ORDER: DeskGroupKind[] = ['task', 'learn', 'import', 'proposed', 'cleanup', 'vacuum', 'second'];
export const DESK_GROUP_TITLE: Record<Exclude<DeskGroupKind, 'task'>, string> = {
  learn: 'Learn step', import: 'Import', proposed: 'Proposed facts', cleanup: 'Clean-up · possible duplicates', vacuum: 'Vacuum · archive suggestions', second: 'Second opinion',
};

export interface DeskAnswer { id: string; label: string; action: string }
export interface DeskItem {
  /** What to answer: the quick question's id (F12, L5, G:F1,F2), an archive (A:F9) or a correction (S:<batch>/<n>). */
  id: string;
  stamp: string;
  refs: string[];
  kind: 'fact' | 'node' | 'link' | 'duplicate' | 'conflict' | 'archive' | 'second';
  /** One line: dop's plain question when the model worded it, else what the item says. */
  line: string;
  question: string;
  text: string;
  where: string;
  answers: DeskAnswer[];
  /** dop's preselected answer, or null: the person decides. */
  rec: DeskAnswer | null;
  why: string;
  confidence: number | null;
  at: number;
  group: string;
  origin: { kind: string; ref: string; title: string } | null;
  /** The step of the task it came from, when known. */
  step: string | null;
  /** A starter fact with a blank: Fill in… (the editor). */
  fill: boolean;
  /** The knowledge worker's score of it now, with its grounds (facts only). */
  score: import('@devops-operator/state').FactScore | null;
  /** A permission or pre-approval kind (code): a person decides it, always. */
  permission: string | null;
  /** The knowledge import that proposed it (I3), when one did. */
  batch: string | null;
  /** Kept out of every bulk confirm (it stays listed): it looks like a secret, or it conflicts with another fact. */
  hold: { kind: 'secret' | 'conflict'; why: string } | null;
  /** Worth a look before a bulk confirm (counted in its dialog, not held): a permission kind (not a node's reach alone) or a score below the line. */
  risky: string | null;
}
/** An import's group: its file, when, and what of it waits elsewhere (the clean-up's duplicates and conflicts). */
export interface DeskImport { batch: string; file: string; at: number; by: string; facts: number; held: number; risky: number; cleanup: number }
export interface DeskGroup { key: string; kind: DeskGroupKind; title: string; ref: string | null; state: string | null; n: number; rec: number; at: number; import?: DeskImport }
export interface DeskAccepted {
  ref: string; text: string; where: string; at: number; by: 'learn' | 'auto'; origin: { kind: string; ref: string; title: string } | null; confidence: number | null; undo: { ref?: string; decision?: string };
  /** Who added it: the AI (the learn step at once) or the policy (a person's standing decision: auto mode, scored). */
  who: 'ai' | 'policy';
  /** Added by the scored scope: the score it had. */
  score: number | null;
  /** A person marked it seen and fine; null: not yet seen. */
  seen: { at: number; by: string } | null;
}

/** The score grounds that make an item conflicting: never confirmed in bulk. */
const CONFLICT_GROUNDS = new Set(['contradicted', 'falsified', 'superseded', 'replacement']);
/** At most this many in one Confirm all (BATCH_MAX each batch). */
export const CONFIRM_MAX = 5000;
const IMPORT_DRAFT = 'I:';
const redactor = makeRedactor();
/** Why a fact is held out of a bulk confirm, or null. Exported for the tests. */
export function deskHold(text: string, score: { grounds: { kind: string; ok?: boolean | null; label: string }[]; capped?: string } | null | undefined, kind?: string): DeskItem['hold'] {
  if (/\[REDACTED/.test(text) || redactor(text) !== text) return { kind: 'secret', why: 'it looks like it held a secret (masked): read it and confirm it by hand' };
  if (kind === 'conflict') return { kind: 'conflict', why: 'it conflicts with another fact: decide it by hand' };
  const g = score?.grounds.find((x) => CONFLICT_GROUNDS.has(x.kind) && x.ok !== true);
  if (g) return { kind: 'conflict', why: `${g.label}: decide it by hand` };
  return null;
}
/** The knowledge import (I3) a fact came from, or null. */
function importOf(s: { kind?: string; imported?: { batch?: string } | undefined; origin?: { kind: string; ref: string } | undefined } | undefined): string | null {
  if (!s || s.kind !== 'import') return null;
  const b = s.imported?.batch ?? (s.origin?.kind === 'import' ? s.origin.ref : undefined);
  return typeof b === 'string' && /^I\d{1,9}$/.test(b) ? b : null;
}
const oneLine = (s: string, n = 240) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const choice = (a: QuickAnswer | undefined) => !!a && a.action !== 'snooze' && a.action !== 'edit' && a.action !== 'split';

/**
 * dop's preselected answer for one item, or null ("you decide"). The plan's recommended answer counts when dop has
 * something to go on: a duplicate or conflict the clean-up found, an archive the vacuum suggests, a correction the second
 * opinion suggests; for one item, its own review (a draft), the model's wording, or a confidence outside the unsure
 * middle (UNSURE_LOW to UNSURE_HIGH). Exported for the tests.
 */
export function deskPick(q: QuickQuestion | undefined, e: RecEntry | undefined): DeskAnswer | null {
  if (!e) return null;
  const a = { id: e.answer, label: e.label, action: e.action };
  if (e.group === 'correction' || e.scope === 'archive') return a;
  if (q && (q.kind === 'duplicate' || q.kind === 'conflict')) return a;
  if (e.check || (q && q.by === 'dop')) return a;
  if (e.confidence === null) return null;
  if (e.confidence >= UNSURE_LOW && e.confidence < UNSURE_HIGH) return null;
  return a;
}

export interface DeskOptions {
  store: StateStore;
  know: KnowledgeStore;
  workspace: string;
  quick: QuickReview;
  auto: AutoApply;
  learner: Learner;
  now?: () => number;
}

type View = ReturnType<ReviewDesk['viewNow']>;

export class ReviewDesk {
  private cache: { at: number; v: View } | undefined;
  constructor(private readonly o: DeskOptions) {}
  private get now(): number { return (this.o.now ?? Date.now)(); }
  /** Any change made through the API drops the kept view (the Inbox reads it on every redraw). */
  drop(): void { this.cache = undefined; }

  /** Everything that waits, once, grouped; `total` is the one "to review" number. */
  view(): View {
    if (this.cache && this.now - this.cache.at < VIEW_CACHE_MS) return this.cache.v;
    const v = this.viewNow();
    this.cache = { at: this.now, v };
    return v;
  }

  private viewNow() {
    const src = this.o.quick.questions();
    const plan = this.o.auto.plan(src);
    const byId = new Map(plan.map((e) => [e.id, e]));
    const items: DeskItem[] = [];
    const seen = new Set<string>();
    const reviewOf = new Map(src.review.items.map((x) => [x.ref, x]));
    const groupOf = new Map(src.review.groups.map((g) => [`G:${g.key}`, g]));
    const tasks = new Map<string, { title: string; state: string } | null>();
    const line = this.o.auto.policy().scoreMin;
    const imports = new Map<string, DeskImport>();
    const importInfo = (batch: string): DeskImport => {
      let d = imports.get(batch);
      if (!d) {
        const rec = this.o.know.getDraft<{ at?: number; by?: string; from?: string; counts?: { facts?: number } }>(`${IMPORT_DRAFT}${batch}`)?.draft;
        const from = typeof rec?.from === 'string' ? rec.from : '';
        d = { batch, file: from.startsWith('file ') ? from.slice(5) : from ? `export of ${from}` : 'an import', at: Number(rec?.at) || 0, by: typeof rec?.by === 'string' ? rec.by : '', facts: Number(rec?.counts?.facts) || 0, held: 0, risky: 0, cleanup: 0 };
        imports.set(batch, d);
      }
      return d;
    };
    const taskOf = (key: string) => { if (!tasks.has(key)) { const t = this.o.store.getTask(key); tasks.set(key, t ? { title: t.title, state: t.state } : null); } return tasks.get(key)!; };
    const add = (q: QuickQuestion) => {
      if (q.kind === 'batch') { for (const p of q.parts ?? []) add(p); return; }
      if (seen.has(q.id)) return;
      seen.add(q.id);
      const e = byId.get(q.id);
      const x = reviewOf.get(q.id);
      const g = groupOf.get(q.id);
      let origin: DeskItem['origin'] = null, step: string | null = null, text = q.question, where = '', at = this.now, kind: DeskItem['kind'];
      let score: DeskItem['score'] = null, permission: string | null = null, batch: string | null = null;
      if (x) {
        text = x.text; where = x.where; at = x.at;
        origin = x.origin ? { kind: x.origin.kind, ref: x.origin.ref, title: x.origin.title } : null;
        kind = x.kind === 'fact' ? 'fact' : x.kind === 'node' ? 'node' : 'link';
        if (x.kind === 'fact') {
          const f = this.o.know.getFact(Number(x.ref.slice(1)));
          if (f?.source.step) step = f.source.step;
          if (f) { score = liveScore(f) ?? null; permission = permissionRule(f) ?? score?.person ?? null; batch = importOf(f.source); }
          // an agent's proposal names its task: it belongs with that task
          if (!origin && f?.source.task) { const t = taskOf(f.source.task); origin = { kind: 'task', ref: f.source.task, title: t?.title ?? f.source.task }; }
        }
      } else if (g) {
        kind = g.kind === 'conflict' ? 'conflict' : 'duplicate';
        text = g.members[0]?.text ?? q.question; where = g.members[0]?.where ?? ''; at = Math.max(0, ...g.members.map((m) => m.at || 0)) || this.now;
      } else kind = q.kind === 'conflict' ? 'conflict' : q.kind === 'duplicate' ? 'duplicate' : 'fact';
      const answers = q.answers.filter(choice).map((a) => ({ id: a.id, label: a.label, action: a.action }));
      const fill = q.answers.some((a) => a.id === 'fill');
      const group = kind === 'duplicate' || kind === 'conflict' ? 'cleanup' : origin && origin.kind === 'task' ? `task:${origin.ref}` : x && x.learned ? 'learn' : batch ? `import:${batch}` : 'proposed';
      const hold = kind === 'fact' ? deskHold(text, score) : null;
      // risky: a right, a rule, a correction, always-on (a node's reach alone, R3, is not), or a score below the line
      const risky = permission && !permission.startsWith('R3') ? `a person decides: ${permission}` : score && (score.value < line || score.capped) ? `score ${Math.round(score.value * 100)}, below the line ${Math.round(line * 100)}` : null;
      items.push({
        id: q.id, stamp: q.stamp, refs: q.refs, kind, line: q.by === 'dop' ? q.question : oneLine(text), question: q.question, text, where,
        answers, rec: fill ? null : deskPick(q, e), why: q.why, confidence: q.confidence, at, group, origin, step, fill, score, permission, batch, hold, risky,
      });
    };
    src.questions.forEach(add);
    // the vacuum's archives and the second opinion's corrections are not quick questions: the plan has them
    for (const e of plan) {
      if (seen.has(e.id) || !(e.id.startsWith('A:') || e.id.startsWith('S:'))) continue;
      seen.add(e.id);
      const archive = e.id.startsWith('A:');
      const answers: DeskAnswer[] = archive
        ? [{ id: 'archive', label: 'Archive it', action: 'archive' }, { id: 'keep-it', label: 'Keep it', action: 'none' }]
        : [{ id: e.answer, label: e.action === 'keep-decision' ? 'Keep the decision' : `Correct: ${e.label}`, action: e.action }, ...(e.action === 'keep-decision' ? [] : [{ id: 'keep', label: 'Keep the decision', action: 'keep-decision' }])];
      items.push({
        id: e.id, stamp: e.stamp, refs: e.refs, kind: archive ? 'archive' : 'second', line: oneLine(e.question), question: e.question, text: e.question, where: '',
        answers, rec: deskPick(undefined, e) && answers[0]!, why: e.why, confidence: e.confidence, at: this.now, group: archive ? 'vacuum' : 'second', origin: null, step: null, fill: false, score: null,
        // a correction undoes what a person decided: a person accepts it (R1)
        permission: archive ? null : 'R1 a second opinion\'s correction: it undoes a decision', batch: null, hold: null, risky: null,
      });
    }
    // groups: the tasks (the newest first), then the other kinds in their order
    const groups = new Map<string, DeskGroup>();
    for (const it of items) {
      let g = groups.get(it.group);
      if (!g) {
        const isTask = it.group.startsWith('task:');
        const imp = it.group.startsWith('import:') ? importInfo(it.group.slice(7)) : undefined;
        const ref = isTask ? it.group.slice(5) : imp ? imp.batch : null;
        const t = isTask ? taskOf(ref!) : null;
        const kind = (isTask ? 'task' : imp ? 'import' : it.group) as DeskGroupKind;
        g = { key: it.group, kind, title: isTask ? (t?.title ?? it.origin?.title ?? ref!) : imp ? `${imp.batch} · ${imp.file}` : DESK_GROUP_TITLE[kind as Exclude<DeskGroupKind, 'task'>], ref, state: t?.state ?? null, n: 0, rec: 0, at: 0, ...(imp ? { import: imp } : {}) };
        groups.set(it.group, g);
      }
      g.n++;
      if (it.rec) g.rec++;
      if (g.import) { if (it.hold) g.import.held++; else if (it.risky) g.import.risky++; }
      g.at = Math.max(g.at, it.at);
    }
    // what of an import the clean-up holds (a duplicate or conflict group with one of its facts): counted on its group
    for (const it of items) {
      if (it.group !== 'cleanup') continue;
      for (const b of new Set(it.refs.map((r) => (r.startsWith('F') ? importOf(this.o.know.getFact(Number(r.slice(1)))?.source) : null)).filter((x): x is string => !!x))) {
        const g = groups.get(`import:${b}`);
        if (g?.import) g.import.cleanup++;
      }
    }
    const ordered = [...groups.values()].sort((a, b) => DESK_GROUP_ORDER.indexOf(a.kind) - DESK_GROUP_ORDER.indexOf(b.kind) || b.at - a.at);
    const order = new Map(ordered.map((g, i) => [g.key, i]));
    items.sort((a, b) => order.get(a.group)! - order.get(b.group)!);
    const p = this.o.auto.policy();
    const blocked = this.o.auto.recBlocked(p);
    const unworded = src.questions.flatMap((q) => (q.parts ? [q, ...q.parts] : [q])).filter((q) => q.by === 'code').length;
    return {
      total: items.length, recommended: items.filter((x) => x.rec).length, snoozed: src.snoozed, items, groups: ordered,
      scored: { n: items.filter((x) => x.score).length, below: items.filter((x) => x.score && (x.score.value < p.scoreMin || x.score.capped)).length, person: items.filter((x) => x.permission).length, line: p.scoreMin, on: !!p.on && !!p.scopes.scored },
      // the header: the auto mode (#426) and the learn step's threshold, kept in the Policy
      auto: { on: p.recommended, by: p.recommended ? p.by : null, blocked: blocked === 'off' ? null : blocked, perDay: p.perDay },
      learn: { min: this.o.learner.settings().minConfidence, policy: this.o.learner.policyRef() },
      // dop words the questions in plain words (the model, within the learn budget) when the list is opened
      wording: { on: src.review.state.on, why: src.review.state.why, unworded, run: this.o.quick.preparing() },
    };
  }

  /** What one task taught dop: its waiting items, what dop accepted by itself from it, and where it lands in the tree. */
  forTask(task: string, days = 30) {
    const v = this.view();
    const items = v.items.filter((x) => x.group === `task:${task}`);
    const accepted = this.accepted(days).filter((x) => x.origin && x.origin.kind === 'task' && x.origin.ref === task);
    const lands = [...new Set([...items, ...accepted].map((x) => x.where).filter(Boolean))].slice(0, 8);
    return { task, total: items.length, recommended: items.filter((x) => x.rec).length, items, accepted, lands };
  }

  /** Inbox → Needs you: per task its count and first rows; what has no task, in one line. */
  inbox() {
    const v = this.view();
    const autoBy = new Map<string, number>();
    for (const a of this.accepted(7)) if (a.origin?.kind === 'task') autoBy.set(a.origin.ref, (autoBy.get(a.origin.ref) ?? 0) + 1);
    const tasks = v.groups.filter((g) => g.kind === 'task').map((g) => {
      const its = v.items.filter((x) => x.group === g.key);
      return { task: g.ref!, title: g.title, state: g.state, n: g.n, rec: g.rec, auto: autoBy.get(g.ref!) ?? 0, items: its.slice(0, DESK_TASK_ROWS), more: Math.max(0, its.length - DESK_TASK_ROWS), recItems: its.filter((x) => x.rec).map((x) => ({ id: x.id, stamp: x.stamp })) };
    });
    const rest = v.items.filter((x) => !x.group.startsWith('task:'));
    const kindOf = (x: DeskItem) => (x.group.startsWith('import:') ? 'import' : x.group);
    const parts = Object.fromEntries(DESK_GROUP_ORDER.filter((k) => k !== 'task').map((k) => [k, rest.filter((x) => kindOf(x) === k).length]).filter(([, n]) => n));
    return { total: v.total, recommended: v.recommended, tasks, other: { n: rest.length, rec: rest.filter((x) => x.rec).length, parts } };
  }

  /**
   * Confirm all (owner 2026-12-31): a person confirms every fact they saw (`items`: id and stamp of each, as the list
   * showed them; `import`: the import they came from, said in the audit) in one request. Each is the person's Yes, in
   * the batches of Accept all (BATCH_MAX each; one Undo takes them all back, for 7 days). Held (a secret-like or
   * conflicting fact) and changed ones are skipped and said; they stay listed. A person only (the API's guard).
   */
  confirmAll(by: string, b: { items?: unknown; import?: unknown; what?: unknown }) {
    if (!Array.isArray(b.items) || !b.items.length) throw new KnowledgeError(400, 'items: the facts you saw ({id, stamp} each)');
    if (b.items.length > CONFIRM_MAX) throw new KnowledgeError(400, `at most ${CONFIRM_MAX} at once`);
    const imp = typeof b.import === 'string' && /^I\d{1,9}$/.test(b.import) ? b.import : null;
    this.drop();
    const v = this.view();
    const byId = new Map(v.items.map((x) => [x.id, x]));
    const picks: { id: string; stamp: string; answer: string }[] = [];
    const held: { id: string; kind: string; why: string }[] = [];
    const skipped: { id: string; why: string }[] = [];
    const want = new Set<string>();
    for (const x of b.items as { id?: unknown; stamp?: unknown }[]) {
      if (!x || typeof x.id !== 'string' || typeof x.stamp !== 'string' || want.has(x.id)) continue;
      want.add(x.id);
      const it = byId.get(x.id);
      const yes = it?.answers.find((a) => a.action === 'accept');
      if (!it) skipped.push({ id: x.id, why: 'it was answered or changed' });
      else if (it.stamp !== x.stamp) skipped.push({ id: x.id, why: 'it changed since you saw it: look at it again' });
      else if (imp && it.batch !== imp) skipped.push({ id: x.id, why: `it is not from import ${imp}` });
      else if (it.hold) held.push({ id: x.id, kind: it.hold.kind, why: it.hold.why });
      else if (it.kind !== 'fact' || !yes) skipped.push({ id: x.id, why: 'it has no Yes to confirm: answer it on its own' });
      else picks.push({ id: it.id, stamp: it.stamp, answer: yes.id });
    }
    const batches: string[] = [];
    let confirmed = 0;
    for (let i = 0; i < picks.length; i += BATCH_MAX) {
      const out = this.o.auto.acceptAll(by, { items: picks.slice(i, i + BATCH_MAX) });
      if (out.decisions.length) batches.push(out.id);
      confirmed += out.decisions.length;
      skipped.push(...out.skipped);
    }
    this.drop();
    this.o.store.audit({ actor: by, kind: 'knowledge.review.confirm_all', data: { workspace: this.o.workspace, ...(imp ? { import: imp } : {}), what: typeof b.what === 'string' ? b.what.slice(0, 80) : imp ? 'import' : 'page',
      asked: want.size, confirmed, batches, held: held.length, skipped: skipped.length } });
    return { confirmed, batches, held, skipped: skipped.slice(0, 200), left: this.view().total };
  }

  /** What dop accepted by itself in the last `days`: the learn step at once, and the auto mode's batches (not undone). */
  accepted(days = 7): DeskAccepted[] {
    const since = this.now - days * DAY;
    const out: DeskAccepted[] = [];
    const seen = this.seenMap();
    const seenOf = (ref: string) => seen[ref] ?? null;
    const inBatch = new Set<string>();
    for (const b of this.o.auto.batches(since)) {
      if (b.mode !== 'auto') continue;
      for (const d of b.decisions) {
        if (d.undone) continue;
        d.refs.forEach((r) => inBatch.add(r));
        const f = d.refs[0]?.startsWith('F') ? this.o.know.getFact(Number(d.refs[0].slice(1))) : undefined;
        const o = f?.source.origin;
        const ref = d.refs.join(', ');
        out.push({ ref, text: f?.text ?? d.question, where: '', at: b.at, by: 'auto', origin: o ? { kind: o.kind, ref: o.ref, title: o.title } : null, confidence: d.confidence, undo: { decision: `${b.id}/${d.n}` }, who: 'policy', score: d.score ?? null, seen: seenOf(ref) });
      }
    }
    for (const f of this.o.know.listFacts({ status: ['confirmed'], limit: 5000 })) {
      if (f.source.kind !== 'learned' || f.created < since || inBatch.has(`F${f.id}`)) continue;
      if (f.decidedBy && f.decidedBy !== 'learn' && f.decidedBy !== f.by) continue; // a person confirmed it: not dop's own
      const o = f.source.origin;
      out.push({ ref: `F${f.id}`, text: f.text, where: f.node, at: f.created, by: 'learn', origin: o ? { kind: o.kind, ref: o.ref, title: o.title } : null, confidence: f.source.confidence ?? null, undo: { ref: `F${f.id}` }, who: 'ai', score: null, seen: seenOf(`F${f.id}`) });
    }
    for (const l of this.o.know.listLearned({ status: ['accepted'], since, limit: 5000 })) {
      if (l.created < since || l.decidedBy || inBatch.has(`L${l.id}`)) continue;
      const o = l.sources[0];
      out.push({ ref: `L${l.id}`, text: l.kind === 'edge' ? `${l.node} ${l.rel ?? ''} ${l.target ?? ''}` : `${l.type} ${l.title}`, where: l.node, at: l.created, by: 'learn', origin: o ? { kind: o.kind, ref: o.ref, title: o.title } : null, confidence: l.confidence, undo: { ref: `L${l.id}` }, who: 'ai', score: null, seen: seenOf(`L${l.id}`) });
    }
    return out.sort((a, b) => b.at - a.at);
  }

  private seenMap(): Record<string, { at: number; by: string }> {
    return this.o.know.getDraft<Record<string, { at: number; by: string }>>(SEEN_KEY)?.draft ?? {};
  }
  /**
   * "Seen and fine (N)": a person marks what dop added by itself as seen (the ones they saw, by ref); `undo`: one of them
   * is not yet seen again. Nothing about the items changes: their own Undo stays.
   */
  markSeen(by: string, b: { refs?: unknown; undo?: unknown }): { seen: number; undone?: string } {
    this.drop();
    const map = this.seenMap();
    const cut = this.now - 30 * DAY;
    for (const [k, v] of Object.entries(map)) if (v.at < cut) delete map[k];
    if (typeof b.undo === 'string' && b.undo) {
      if (!map[b.undo]) throw new KnowledgeError(404, `${b.undo} is not marked seen`);
      delete map[b.undo];
      this.o.know.setDraft(SEEN_KEY, map);
      this.o.store.audit({ actor: by, kind: 'knowledge.review.unseen', data: { workspace: this.o.workspace, item: b.undo } });
      return { seen: 0, undone: b.undo };
    }
    if (!Array.isArray(b.refs) || !b.refs.length || b.refs.length > 500) throw new KnowledgeError(400, 'refs: what you saw (F12, L5, "F1, F2"), at most 500');
    const known = new Set(this.accepted(7).map((x) => x.ref));
    const refs = b.refs.map(String).filter((r) => known.has(r) && !map[r]);
    for (const r of refs) map[r] = { at: this.now, by };
    this.o.know.setDraft(SEEN_KEY, map);
    if (refs.length) this.o.store.audit({ actor: by, kind: 'knowledge.review.seen', data: { workspace: this.o.workspace, items: refs.slice(0, 100), n: refs.length } });
    return { seen: refs.length };
  }

  /** Undo of something dop accepted by itself: an auto-mode decision (its batch's undo), or what the learn step took in (rejected). */
  undoAccepted(by: string, b: { ref?: unknown; decision?: unknown }) {
    this.drop();
    if (typeof b.decision === 'string' && b.decision) return this.o.auto.undo(by, { decision: b.decision });
    const ref = typeof b.ref === 'string' ? b.ref : '';
    const m = /^([FL])(\d+)$/.exec(ref);
    if (!m) throw new KnowledgeError(400, 'ref (F12, L5) or decision (batch/n): what to undo');
    const id = Number(m[2]);
    if (m[1] === 'F') {
      const f = this.o.know.getFact(id);
      if (!f || f.source.kind !== 'learned' || f.status !== 'confirmed') throw new KnowledgeError(409, `${ref} is not a fact dop took in by itself`);
      this.o.know.decideFact(id, 'retired', by);
    } else {
      const l = this.o.know.getLearned(id);
      if (!l || l.status !== 'accepted') throw new KnowledgeError(409, `${ref} is not an item dop took in by itself`);
      this.o.learner.decide(by, id, { action: 'reject' });
    }
    this.o.store.audit({ actor: by, kind: 'knowledge.review.undo_auto', data: { workspace: this.o.workspace, item: ref } });
    return { undone: ref };
  }

  /**
   * The week of To review: per local day (tzOffset: the browser's getTimezoneOffset), what dop decided by itself (the
   * learn step's items taken in at once, the auto mode's and the standing policy's decisions, a vacuum's merges and
   * archives), what people decided (each accept, drop, merge, keep one or keep both on the review), and what still
   * waits (by the day it came). `estimate`: how many would come to a person a week at each threshold, from the learn
   * step's items of the last 7 days (below the threshold, to a person) and the rest that came to a person (always).
   */
  stats(o: { days?: number; tzOffset?: number } = {}) {
    const days = o.days ?? 7;
    const tz = o.tzOffset ?? 0;
    const dayOf = (at: number) => Math.floor((at - tz * 60_000) / DAY);
    const today = dayOf(this.now);
    const first = today - days + 1;
    const since = (first * DAY) + tz * 60_000;
    const rows = Array.from({ length: days }, (_, i) => ({ day: new Date((first + i) * DAY).toISOString().slice(0, 10), auto: 0, person: 0, waiting: 0 }));
    const put = (at: number, k: 'auto' | 'person' | 'waiting', n = 1) => { const i = dayOf(at) - first; if (i >= 0 && i < days) rows[i]![k] += n; return i >= 0 && i < days; };
    const ws = (d: unknown) => sameWorkspace(this.o.workspace, (d as { workspace?: string } | null)?.workspace);
    const store = this.o.store;
    // dop by itself: the learn step's items taken in at once; the learn items' confidences (for the estimate)
    const learnedConf: number[] = [];
    for (const r of store.auditOf(['knowledge.learn'], { sinceMs: since })) {
      if (!ws(r.data)) continue;
      const d = r.data as { nodes?: { accepted: number }; edges?: { accepted: number }; facts?: { accepted: number }; items?: string[] };
      put(r.at, 'auto', (d.nodes?.accepted ?? 0) + (d.edges?.accepted ?? 0) + (d.facts?.accepted ?? 0));
      for (const ref of d.items ?? []) {
        const c = ref.startsWith('F') ? this.o.know.getFact(Number(ref.slice(1)))?.source.confidence : ref.startsWith('L') ? this.o.know.getLearned(Number(ref.slice(1)))?.confidence : undefined;
        if (typeof c === 'number') learnedConf.push(c);
      }
    }
    // the auto mode, the standing policy, an automatic correction: dop's; their review rows are a person's name, so they are taken off below
    const autoReview = new Map<number, number>();
    for (const b of this.o.auto.batches(since)) {
      if (!(b.mode === 'auto' || (b.mode === 'correction' && b.auto))) continue;
      const n = b.decisions.filter((d) => !d.undone).length;
      put(b.at, 'auto', n);
      const i = dayOf(b.at) - first;
      const viaReview = b.decisions.filter((d) => d.action !== 'archive').reduce((s, d) => s + (d.group === 'accept' || d.group === 'reject' ? d.refs.length : 1), 0);
      autoReview.set(i, (autoReview.get(i) ?? 0) + viaReview);
    }
    // an archive a person accepted (the vacuum's suggestion) is no review row: its batch says it
    const handArchive = new Map<number, number>();
    for (const b of this.o.auto.batches(since)) if (b.mode === 'hand' || b.mode === 'batch') { const n = b.decisions.filter((d) => !d.undone && d.action === 'archive').length; if (n) { const i = dayOf(b.at) - first; handArchive.set(i, (handArchive.get(i) ?? 0) + n); } }
    for (const r of store.auditOf(['knowledge.vacuum'], { sinceMs: since })) {
      const d = r.data as { dry?: boolean; merged?: number; archived?: number };
      if (ws(r.data) && !d.dry) put(r.at, 'auto', (d.merged ?? 0) + (d.archived ?? 0));
    }
    // people: every decision on the review (the desk, the quick answers, Accept all, the Inbox, the task page)
    const machine = new Set(['learn', 'vacuum', 'core']);
    const personDay = new Map<number, number>();
    for (const r of store.auditOf(['knowledge.review.accept', 'knowledge.review.reject', 'knowledge.review.merge', 'knowledge.review.keep', 'knowledge.review.distinct'], { sinceMs: since })) {
      if (!ws(r.data) || machine.has(r.actor)) continue;
      const i = dayOf(r.at) - first;
      personDay.set(i, (personDay.get(i) ?? 0) + 1);
    }
    let person = 0;
    for (const i of new Set([...personDay.keys(), ...handArchive.keys()])) {
      const k = Math.max(0, (personDay.get(i) ?? 0) - (autoReview.get(i) ?? 0)) + (handArchive.get(i) ?? 0);
      if (i >= 0 && i < days) { rows[i]!.person += k; person += k; }
    }
    // what waits, by the day it came; older than the window: counted apart
    const v = this.view();
    let older = 0, waitingWeek = 0;
    for (const it of v.items) { if (put(it.at, 'waiting')) waitingWeek++; else older++; }
    const min = this.o.learner.settings().minConfidence;
    const below = (t: number) => learnedConf.filter((c) => c < t).length;
    // what came to a person and was not one of the learn step's items below the threshold now: it comes whatever the threshold
    const fixed = Math.max(0, person + waitingWeek - below(min));
    const per = (t: number) => Math.round((fixed + below(t)) * 7 / days);
    const totals = rows.reduce((s, r) => ({ auto: s.auto + r.auto, person: s.person + r.person, waiting: s.waiting + r.waiting }), { auto: 0, person: 0, waiting: 0 });
    return {
      days: rows, older, totals: { ...totals, waiting: totals.waiting + older }, total: v.total,
      estimate: { min, perWeek: per(min), options: DESK_THRESHOLDS.map((t) => ({ min: t, perWeek: per(t) })), learned: learnedConf.length },
    };
  }
}
