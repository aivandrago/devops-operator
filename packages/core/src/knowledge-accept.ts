/**
 * Accept all recommended, and the standing policy that applies dop's recommendations by itself (SPEC §5.6.9).
 *
 * - **Accept all recommended (N).** Every quick question (§5.6.8) whose recommended answer is an existing action, and
 *   the archive suggestions of the vacuum's last dry run, as one compact list grouped as: to accept, merges, conflicts'
 *   winners, rejections, archive. A person confirms once: each is applied as that person's answer (the same mapping as a
 *   quick answer), in one audited batch with one entry per item. A question that changed since the person saw it is
 *   skipped and said.
 * - **Undo.** The whole batch, or one item, for 7 days: a merge or keep one is the combine's undo, keep both forgets the
 *   pair, an accept or a reject puts the items back as they were (unless one was changed since: then that one is left
 *   and said). Nothing is ever deleted: only accept / reject / merge / keep / keep both / archive, all reversible.
 * - **The standing policy** (Settings → Knowledge → "Auto-apply dop's recommendation"), off by default and set only by a
 *   person (audited as that person's standing decision): scopes (learned facts, duplicates, conflicts, archive
 *   suggestions), an optional minimum confidence, a delay (60 min by default) during which the recommendation waits so a
 *   person can see or skip it. Then it is applied as the person who set the policy, in a batch marked `auto`. An item
 *   that touches a fact a person wrote or confirmed is applied only when the scope "conflicts" is on. The kill switch
 *   stops it. The Inbox says "Auto-applied N recommendations · Undo". No model is called: the budget is unchanged.
 * - Hand answers (one quick answer) are recorded the same way (mode `hand`), so the second opinion (§5.6.10) can look
 *   at them and a correction can be undone.
 * - **Second-opinion corrections** (owner 2026-12-22): an open disagreement with a suggested answer is a recommendation
 *   too (`S:<batch/n>`, group `correction`). Accepted with the others, in the same batch: the decision is undone and the
 *   suggested answer applied; Undo of the batch puts the items back as the decision had left them and opens the
 *   disagreement again. The standing policy never applies one (no scope offers it).
 * - **Scored** (SPEC §5.22.8, scope `scored`, off by default): a learned or proposed fact the knowledge worker scored at
 *   or above the policy's `scoreMin` is added by itself after the delay, with Undo, within the day's cap (`perDay`);
 *   below it, it waits under To review. With the scope on, nothing is added by this policy without a score. A
 *   **permission kind** (knowledge-score.ts `permissionRule`: a correction, an always-on fact, a company or team node,
 *   grant, list, approval or budget words) is never applied by any scope or the auto mode: a person decides, always.
 */
import { DISCARD_BELOW, type DiscardReason } from './knowledge-discard.js';
import { randomBytes } from 'node:crypto';
import type { ItemSnap, KnowledgeStore, StateStore } from '@devops-operator/state';
import { KnowledgeError } from '@devops-operator/state';
import type { QuickAnswer, QuickQuestion, QuickReview } from './knowledge-quick.js';
import { stampOf } from './knowledge-quick.js';
import type { DupGroup, Reviewer } from './knowledge-review.js';
import type { Vacuum } from './knowledge-vacuum.js';
import type { ArbiterVerdict } from './knowledge-arbiter.js';
import { arbiterSide } from './knowledge-arbiter.js';
import { SCORE_LINE, liveScore, permissionRule } from './knowledge-score.js';

/** `corrections` is never a scope of the standing policy: a person accepts a second opinion's correction. */
export type RecScope = 'facts' | 'duplicates' | 'conflicts' | 'archive' | 'scored' | 'corrections';
export type RecGroup = 'accept' | 'merge' | 'conflict' | 'reject' | 'archive' | 'correction';
export const REC_GROUPS: RecGroup[] = ['accept', 'merge', 'conflict', 'reject', 'archive', 'correction'];
/** The scopes the standing policy may have (never `corrections`). */
export type PolicyScope = Exclude<RecScope, 'corrections'>;
export const REC_SCOPES: PolicyScope[] = ['facts', 'duplicates', 'conflicts', 'archive', 'scored'];
/** A batch (and each item of it) can be undone for this long. */
export const UNDO_MS = 7 * 86_400_000;
/** At most this many in one batch. */
export const BATCH_MAX = 500;
/** The auto mode accepts at most this many a day by default (the policy's `perDay`). */
export const RECOMMENDED_PER_DAY = 50;
/** Batches are kept this long (the second opinion's trend reads them). */
const KEEP_MS = 30 * 86_400_000;
const TICK_MS = 5 * 60_000;
/** The auto mode looks this often (the daemon's loop is about as often). */
const REC_TICK_MS = 30_000;
/** Needs you shows this many knowledge questions as rows; the rest are on Knowledge → To review. */
export const NEEDS_ROWS = 8;
const NEEDS_CACHE_MS = 10_000;
const POLICY_KEY = 'P:auto-apply';
const SEEN_KEY = 'W:auto-seen';

export interface RecAlt { id: string; label: string; action: string }
/** One recommendation: a quick question (or an archive suggestion) with the answer dop recommends. */
export interface RecEntry {
  /** The question (F12, L5, G:F1,F2) or an archive suggestion (A:F12). */
  id: string;
  stamp: string;
  scope: RecScope;
  group: RecGroup;
  question: string;
  answer: string;
  label: string;
  action: string;
  refs: string[];
  confidence: number | null;
  why: string;
  /** It touches a fact a person wrote or confirmed. */
  person: boolean;
  /** The other answers (a correction picks one). */
  alternatives: RecAlt[];
  /** A second opinion's disagreement the arbiter settled: 2 of 3 agree. */
  via?: 'arbiter';
  /** dop's review of the item: its verdict (accept: good as drafted). */
  check?: 'accept' | 'edit' | 'reject';
  /** A fact that replaces another (a correction). */
  replaces?: string;
  /** A person picked this answer themselves (not dop's recommendation): its decision says so. */
  picked?: boolean;
  /** The knowledge worker's score of its items now (the lowest), when every item has one. */
  score?: number;
  /** Held below the line by the worker (a passing state no check settled, a possible replacement). */
  capped?: string;
  /** A permission or pre-approval kind (decided by code): never applied by a policy, a person decides. */
  permission?: string;
}

export interface Opinion {
  verdict: 'agree' | 'doubt' | 'disagree';
  reason: string;
  score: number;
  /** The answer it would give instead (one of the decision's alternatives). */
  suggest?: string;
  evidence: { label: string; link?: string }[];
  model: string;
  costUsd: number;
  at: number;
  /** The arbiter's verdict on it (a third opinion), when one was asked. */
  arbiter?: ArbiterVerdict;
  /** What became of it: open (a card), kept, corrected (by a person or by the policy), discussed. */
  state: 'open' | 'kept' | 'corrected' | 'discuss';
  by?: string;
  /** The batch of the correction. */
  correction?: string;
  /** When a person last asked it to look again (Check again), and who. */
  rechecked?: number;
  recheckedBy?: string;
}
export interface Decision {
  n: number;
  id: string;
  question: string;
  answer: string;
  label: string;
  action: string;
  scope: RecScope;
  group: RecGroup;
  refs: string[];
  recommended: boolean;
  confidence: number | null;
  why: string;
  alternatives: RecAlt[];
  before: ItemSnap[];
  after: ItemSnap[];
  combine?: number;
  distinct?: string[];
  at: number;
  undone?: { at: number; by: string };
  opinion?: Opinion;
  /** Auto-discard: the rule and the reason the list shows ("duplicate of F12", …). */
  discard?: DiscardReason;
  /** A correction: the decision it corrects (`batch/n`). */
  corrects?: string;
  /** A correction accepted with Accept all: `before` is as the corrected decision had left the items; Undo opens the disagreement again. */
  restores?: boolean;
  /** Applied by the scored scope: the score it had. */
  score?: number;
}
export interface Batch {
  id: string;
  mode: 'batch' | 'auto' | 'hand' | 'correction' | 'discard';
  by: string;
  at: number;
  decisions: Decision[];
  skipped: { id: string; why: string }[];
  /** auto: applied under the standing policy the person set at this time. */
  standing?: number;
  /** correction: by the second opinion under the policy (auto) or by a person. */
  auto?: boolean;
  /** auto: accepted by the auto mode "Auto-accept recommended knowledge", at once. */
  rec?: boolean;
}

export interface AutoPolicy {
  on: boolean;
  scopes: Record<PolicyScope, boolean>;
  minConfidence: number | null;
  delayMinutes: number;
  /** The second opinion (§5.6.10) checks decisions nightly and after each batch. */
  second: boolean;
  /** The second opinion may correct auto-applied decisions it disagrees with, surely. */
  correct: boolean;
  /** The model of the second opinion; empty: the learn step's model with its own adversarial prompt. */
  secondModel: string;
  secondUsdPerDay: number;
  /** Ask the arbiter after each second-opinion run (off by default; it never applies anything itself). */
  arbiterAfter: boolean;
  /** Auto-accept recommended knowledge (owner 2026-12-29): what is recommended (recommendedWhy) is accepted at once. */
  recommended: boolean;
  /** At most this many a day by the auto mode (1 to 500), and as many by the scored scope. */
  perDay: number;
  /** The scored scope adds what the knowledge worker scored at least this (0 to 1). */
  scoreMin: number;
  /** Auto-discard (SPEC §5.22.8): drafts that are duplicates, contradicted, low-scored or one-off events are dropped with Bring back. On by default. */
  discard: boolean;
  /** Rule 3 of auto-discard: below this score (0 to 0.5), when the review says drop too. */
  discardBelow: number;
  by: string | null;
  at: number | null;
}
export const AUTO_DEFAULTS: AutoPolicy = {
  on: false, scopes: { facts: true, duplicates: true, conflicts: false, archive: false, scored: false }, minConfidence: 0.8, delayMinutes: 60,
  second: false, correct: false, secondModel: '', secondUsdPerDay: 0.2, arbiterAfter: false, recommended: false, perDay: RECOMMENDED_PER_DAY, scoreMin: SCORE_LINE, discard: true, discardBelow: DISCARD_BELOW, by: null, at: null,
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string, n: number) => clip(s.replace(/\s+/g, ' ').trim(), n);
/** The policy applies this entry because of its score (the scored scope), not by confidence. */
const factAccept = (e: RecEntry): boolean => e.scope === 'facts' && e.group === 'accept' && e.action === 'accept' && e.refs.length > 0 && e.refs.every((r) => /^F\d+$/.test(r));
const byScoreOf = (e: RecEntry, p: AutoPolicy): boolean => !!p.scopes.scored && factAccept(e) && e.score !== undefined;
const choiceOf = (a: QuickAnswer) => a.action !== 'snooze' && a.action !== 'edit' && a.action !== 'split';

/** The entry of one question with one of its answers. Exported for the tests. */
export function entryOf(q: QuickQuestion, a: QuickAnswer, person = false): RecEntry {
  const scope: RecScope = q.kind === 'conflict' ? 'conflicts' : q.kind === 'duplicate' ? 'duplicates' : 'facts';
  const group: RecGroup = q.kind === 'conflict' ? 'conflict' : q.kind === 'duplicate' ? 'merge' : a.action === 'reject' ? 'reject' : 'accept';
  return {
    id: q.id, stamp: q.stamp, scope, group, question: q.question, answer: a.id, label: a.label, action: a.action, refs: q.refs, confidence: q.confidence, why: q.why, person,
    alternatives: q.answers.filter((x) => choiceOf(x) && x.id !== a.id).map((x) => ({ id: x.id, label: x.label, action: x.action })),
    ...(q.check ? { check: q.check } : {}), ...(q.replaces ? { replaces: q.replaces } : {}),
  };
}

/**
 * The recommendations of the questions (a batch question by its parts, so each item has its own entry and its own undo)
 * and the archive suggestions. A question whose recommended answer opens the editor is left out. Exported for the tests.
 */
export function planOf(questions: QuickQuestion[], groups: DupGroup[], archives: { ref: string; text: string; why: string }[] = []): RecEntry[] {
  const person = new Map(groups.map((g) => [`G:${g.key}`, g.members.some((m) => m.person)]));
  const out: RecEntry[] = [];
  const seen = new Set<string>();
  const add = (q: QuickQuestion) => {
    if (q.kind === 'batch') { for (const p of q.parts ?? []) add(p); return; }
    const rec = q.answers.find((a) => a.recommended);
    if (!rec || !choiceOf(rec) || seen.has(q.id)) return;
    seen.add(q.id);
    out.push(entryOf(q, rec, person.get(q.id) ?? false));
  };
  questions.forEach(add);
  for (const a of archives) {
    if (out.some((e) => e.refs.includes(a.ref))) continue;
    out.push({ id: `A:${a.ref}`, stamp: stampOf(`${a.ref}|${a.text}|${a.why}`), scope: 'archive', group: 'archive', question: `Archive ${a.ref}: “${oneLine(a.text, 120)}”?`, answer: 'archive', label: 'Yes, archive it',
      action: 'archive', refs: [a.ref], confidence: null, why: a.why, person: false, alternatives: [{ id: 'keep-it', label: 'No, keep it', action: 'none' }] });
  }
  return out;
}

/** Whether the standing policy applies this recommendation by itself. Exported for the tests. */
export function eligible(e: RecEntry, p: AutoPolicy): boolean {
  // a second opinion's correction is never applied by the policy: a person accepts it
  if (e.group === 'correction' || e.scope === 'corrections') return false;
  // a permission or pre-approval kind: never by any scope (decided by code from the item, never by a setting)
  if (e.permission) return false;
  // scored (SPEC §5.22.8): an accept of a fact is decided by the knowledge worker's score, and only with one
  if (p.scopes.scored && factAccept(e)) {
    if (e.score === undefined || e.capped || e.person) return false;
    return e.score >= (p.scoreMin ?? SCORE_LINE);
  }
  if (!p.scopes[e.scope as PolicyScope]) return false;
  // a fact a person wrote or confirmed is only ever touched with the scope "conflicts" on
  if (e.person && !p.scopes.conflicts) return false;
  if (p.minConfidence !== null && (e.confidence === null || e.confidence < p.minConfidence)) return false;
  return true;
}

/**
 * "Recommended" (owner 2026-12-29: one click in Needs you, and the auto mode "Auto-accept recommended knowledge"): the
 * recommendations dop is surest of, defined here only. A recommendation is recommended when it accepts a learned fact,
 * node or link (never a drop, a merge, a conflict's winner, an archive or a correction), dop is at least
 * RECOMMENDED_MIN sure of it, it touches nothing a person wrote or confirmed, it replaces no fact, dop's own review of
 * it did not ask for a change or a drop, no second opinion doubts or disagrees about its items, and it is no possible
 * duplicate (a duplicate is a question of its own and never an accept). The reason says why, for the hover.
 */
export const RECOMMENDED_MIN = 0.8;
/** Why this recommendation is recommended, or null: it is not. `disputed`: the refs a second opinion doubts. Exported for the tests. */
export function recommendedWhy(e: RecEntry, disputed: ReadonlySet<string> = new Set()): string | null {
  if (e.scope !== 'facts' || e.group !== 'accept' || e.action !== 'accept') return null;
  if (e.confidence === null || e.confidence < RECOMMENDED_MIN) return null;
  if (e.person || e.replaces || e.permission) return null;
  if (e.check === 'edit' || e.check === 'reject') return null;
  if (e.refs.some((r) => disputed.has(r))) return null;
  return [`${Math.round(e.confidence * 100)}% sure (recommended from ${Math.round(RECOMMENDED_MIN * 100)}%)`, e.check === 'accept' ? 'dop\'s review: good as drafted' : '', 'no possible duplicate',
    'touches no fact a person wrote', e.why].filter(Boolean).join(' · ');
}

/** Check a policy a person sends; what is not given stays. Exported for the tests. */
export function parsePolicy(b: Record<string, unknown>, cur: AutoPolicy): Omit<AutoPolicy, 'by' | 'at'> {
  const p: Omit<AutoPolicy, 'by' | 'at'> = { on: cur.on, scopes: { ...cur.scopes }, minConfidence: cur.minConfidence, delayMinutes: cur.delayMinutes, second: cur.second, correct: cur.correct, secondModel: cur.secondModel, secondUsdPerDay: cur.secondUsdPerDay, arbiterAfter: cur.arbiterAfter ?? false, recommended: cur.recommended ?? false, perDay: cur.perDay ?? RECOMMENDED_PER_DAY, scoreMin: cur.scoreMin ?? SCORE_LINE, discard: cur.discard ?? true, discardBelow: cur.discardBelow ?? DISCARD_BELOW };
  const bool = (k: string) => { if (b[k] === undefined) return undefined; if (typeof b[k] !== 'boolean') throw new KnowledgeError(400, `${k} is true or false`); return b[k] as boolean; };
  p.on = bool('on') ?? p.on;
  p.second = bool('second') ?? p.second;
  p.correct = bool('correct') ?? p.correct;
  p.arbiterAfter = bool('arbiterAfter') ?? p.arbiterAfter;
  p.recommended = bool('recommended') ?? p.recommended;
  p.discard = bool('discard') ?? p.discard;
  if (b.discardBelow !== undefined) {
    if (typeof b.discardBelow !== 'number' || !(b.discardBelow >= 0 && b.discardBelow <= 0.5)) throw new KnowledgeError(400, 'discardBelow is 0 to 0.5');
    p.discardBelow = b.discardBelow;
  }
  if (b.perDay !== undefined) {
    if (!Number.isInteger(b.perDay) || (b.perDay as number) < 1 || (b.perDay as number) > BATCH_MAX) throw new KnowledgeError(400, `perDay is 1 to ${BATCH_MAX}`);
    p.perDay = b.perDay as number;
  }
  if (b.scopes !== undefined) {
    if (!b.scopes || typeof b.scopes !== 'object' || Array.isArray(b.scopes)) throw new KnowledgeError(400, `scopes: ${REC_SCOPES.join(', ')} each true or false`);
    for (const [k, v] of Object.entries(b.scopes as Record<string, unknown>)) {
      if (!REC_SCOPES.includes(k as PolicyScope) || typeof v !== 'boolean') throw new KnowledgeError(400, `scopes: ${REC_SCOPES.join(', ')} each true or false`);
      p.scopes[k as PolicyScope] = v;
    }
  }
  if (b.minConfidence !== undefined) {
    if (b.minConfidence !== null && (typeof b.minConfidence !== 'number' || !(b.minConfidence >= 0 && b.minConfidence <= 1))) throw new KnowledgeError(400, 'minConfidence is 0 to 1, or null for none');
    p.minConfidence = b.minConfidence as number | null;
  }
  if (b.scoreMin !== undefined) {
    if (typeof b.scoreMin !== 'number' || !(b.scoreMin >= 0.3 && b.scoreMin <= 1)) throw new KnowledgeError(400, 'scoreMin is 0.3 to 1');
    p.scoreMin = b.scoreMin;
  }
  if (b.delayMinutes !== undefined) {
    if (!Number.isInteger(b.delayMinutes) || (b.delayMinutes as number) < 15 || (b.delayMinutes as number) > 1440) throw new KnowledgeError(400, 'delayMinutes is 15 to 1440');
    p.delayMinutes = b.delayMinutes as number;
  }
  if (b.secondModel !== undefined) {
    if (typeof b.secondModel !== 'string' || (b.secondModel && !/^[a-z0-9][a-z0-9.-]{2,63}$/.test(b.secondModel))) throw new KnowledgeError(400, 'secondModel is a model name (claude-opus-5-6) or empty for the learn model');
    p.secondModel = b.secondModel;
  }
  if (b.secondUsdPerDay !== undefined) {
    if (typeof b.secondUsdPerDay !== 'number' || !(b.secondUsdPerDay >= 0 && b.secondUsdPerDay <= 5)) throw new KnowledgeError(400, 'secondUsdPerDay is 0 to 5');
    p.secondUsdPerDay = b.secondUsdPerDay;
  }
  if (p.correct && !p.second) p.correct = false;
  return p;
}

export interface AutoApplyOptions {
  store: StateStore;
  know: KnowledgeStore;
  workspace: string;
  quick: QuickReview;
  reviewer: Reviewer;
  vacuum?: Vacuum;
  now?: () => number;
  log?: (s: string) => void;
  /** Called after an auto batch was applied (the second opinion looks at it). */
  onBatch?: (b: Batch) => void;
  /** The Policy in force says dry-run: the auto mode only says what it would accept. */
  dryRun?: () => boolean;
}

export class AutoApply {
  private ticked = 0;
  private recTicked = 0;
  /** The Needs you view, kept a moment (the Inbox reads it on every redraw); dropped by every change made here. */
  private needsCache: { at: number; v: ReturnType<AutoApply['needsViewNow']> } | undefined;
  onBatch: ((b: Batch) => void) | undefined;

  constructor(private readonly o: AutoApplyOptions) { this.onBatch = o.onBatch; }
  private get now(): number { return (this.o.now ?? Date.now)(); }

  // ---------------------------------------------------------------- the policy
  policy(): AutoPolicy {
    const d = this.o.know.getDraft<Partial<AutoPolicy>>(POLICY_KEY)?.draft ?? {};
    return { ...AUTO_DEFAULTS, ...d, scopes: { ...AUTO_DEFAULTS.scopes, ...(d.scopes ?? {}) } };
  }
  /** A person sets the standing policy: their standing decision, audited as theirs. */
  setPolicy(by: string, b: Record<string, unknown>): AutoPolicy {
    const cur = this.policy();
    const p: AutoPolicy = { ...parsePolicy(b, cur), by, at: this.now };
    this.o.know.setDraft(POLICY_KEY, p);
    // a recommendation waits its delay from now on: switching on never applies at once what waited before
    if (p.on && !cur.on) this.o.know.dropDraft(SEEN_KEY);
    this.o.store.audit({ actor: by, kind: 'knowledge.autoapply.policy', data: { workspace: this.o.workspace, standing: true, on: p.on, scopes: p.scopes, minConfidence: p.minConfidence, scoreMin: p.scoreMin, delayMinutes: p.delayMinutes, second: p.second, correct: p.correct, secondModel: p.secondModel || null, secondUsdPerDay: p.secondUsdPerDay, recommended: p.recommended, perDay: p.perDay, discard: p.discard, discardBelow: p.discardBelow } });
    this.needsCache = undefined;
    // the auto mode switched on: what is recommended now is accepted at once (within the day's cap)
    if (p.recommended && !cur.recommended) { try { this.applyRecommended(); } catch (e) { this.o.log?.(`auto-accept: ${(e as Error).message}`); } }
    return p;
  }

  // ---------------------------------------------------------------- what is recommended
  /** The archive suggestions of the vacuum's last dry run whose items are still there. */
  private archives(): { ref: string; text: string; why: string }[] {
    const last = this.o.vacuum?.last();
    if (!last || !last.dry) return [];
    const snoozed = this.o.know.drafts<{ until?: number }>();
    const out: { ref: string; text: string; why: string }[] = [];
    for (const a of last.actions) {
      if (a.kind !== 'archive') continue;
      for (const ref of a.items) {
        const z = snoozed.get(`Z:A:${ref}`)?.draft;
        if (z && (z.until ?? 0) > this.now) continue;
        if (ref.startsWith('F')) { const f = this.o.know.getFact(Number(ref.slice(1))); if (f && f.status !== 'retired') out.push({ ref, text: f.text, why: a.why }); } else if (ref.startsWith('L')) { const l = this.o.know.getLearned(Number(ref.slice(1))); if (l && l.status !== 'rejected') out.push({ ref, text: l.title, why: a.why }); }
      }
    }
    return out;
  }
  plan(src = this.o.quick.questions()): RecEntry[] {
    const { questions, review } = src;
    return [...planOf(questions, review.groups, this.archives()).map((e) => this.scored(e)), ...this.corrections()];
  }
  /**
   * An entry with what the knowledge worker found of its facts (the lowest score; held or a permission kind if one of
   * them is). The permission class is read from the facts by code, scored or not.
   */
  private scored(e: RecEntry): RecEntry {
    const facts = e.refs.map((r) => (/^F\d+$/.test(r) ? this.o.know.getFact(Number(r.slice(1))) : undefined));
    let permission: string | undefined, capped: string | undefined, score: number | undefined;
    let all = facts.length > 0;
    for (const f of facts) {
      if (!f) { all = false; continue; }
      // a correction (R1) is what the Conflicts scope a person ticked is for: there it stays the person's standing
      // decision; every other path (the facts scope, the score, the auto mode) leaves a correction to a person
      const rule = (r: string | undefined) => (r && !(e.scope === 'conflicts' && r.startsWith('R1')) ? r : undefined);
      permission ??= rule(permissionRule(f));
      const s = liveScore(f);
      if (!s) { all = false; continue; }
      permission ??= rule(s.person);
      capped ??= s.capped;
      score = score === undefined ? s.value : Math.min(score, s.value);
    }
    return { ...e, ...(all && score !== undefined ? { score } : {}), ...(capped ? { capped } : {}), ...(permission ? { permission } : {}) };
  }
  /** The second opinion's open disagreements with a suggested answer, as recommendations (`S:<batch/n>`). */
  corrections(): RecEntry[] {
    const out: RecEntry[] = [];
    for (const b of this.batches()) {
      if (b.mode === 'correction') continue;
      for (const d of b.decisions) {
        const op = d.opinion;
        if (!op || d.undone || op.verdict !== 'disagree' || !(op.state === 'open' || op.state === 'discuss')) continue;
        const key = `${b.id}/${d.n}`;
        const head = `Second opinion · ${d.question} · decided: ${d.label}`;
        const side = arbiterSide(op);
        // the arbiter looked: sure for a side, that side is recommended (2 of 3 agree); unsure, a person decides
        if (op.arbiter && op.arbiter.at >= op.at && !side) continue;
        if (side === 'keep') {
          out.push({ id: `S:${key}`, stamp: `${op.at}:keep:${op.arbiter!.at}`, scope: 'corrections', group: 'correction', question: `${head} · 2 of 3 agree`, answer: 'keep', label: `keep: ${d.label}`, action: 'keep-decision', refs: d.refs, confidence: op.arbiter!.confidence, why: op.arbiter!.reason, person: true, alternatives: [], via: 'arbiter' });
          continue;
        }
        const alt = op.suggest ? d.alternatives.find((a) => a.id === op.suggest) : undefined;
        if (!alt) continue;
        out.push({ id: `S:${key}`, stamp: `${op.at}:${op.suggest}${side ? `:${op.arbiter!.at}` : ''}`, scope: 'corrections', group: 'correction', question: side ? `${head} · 2 of 3 agree` : head, answer: alt.id, label: alt.label, action: 'correct', refs: d.refs, confidence: side ? op.arbiter!.confidence : op.score, why: side ? op.arbiter!.reason : op.reason, person: true, alternatives: [], ...(side ? { via: 'arbiter' as const } : {}) });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- batches
  private batchKey(id: string) { return `X:${id}`; }
  private save(b: Batch): void { this.o.know.setDraft(this.batchKey(b.id), b); }
  batch(id: string): Batch | undefined { return /^[a-z]+-[a-z0-9]+-[0-9a-f]{6}$/.test(id) ? this.o.know.getDraft<Batch>(this.batchKey(id))?.draft : undefined; }
  /** The batches since then, newest first. */
  batches(since = this.now - UNDO_MS): Batch[] {
    const out: Batch[] = [];
    for (const [k, d] of this.o.know.drafts<Batch>()) if (k.startsWith('X:') && d.draft.at >= since) out.push(d.draft);
    return out.sort((a, b) => b.at - a.at);
  }
  /** One decision by its key (`batch/n`). */
  decision(key: string): { batch: Batch; d: Decision } | undefined {
    const m = /^(.+)\/(\d+)$/.exec(key);
    const b = m ? this.batch(m[1]!) : undefined;
    const d = b?.decisions.find((x) => x.n === Number(m![2]));
    return b && d ? { batch: b, d } : undefined;
  }
  /** Change a decision kept in its batch (the second opinion's verdict, its state). */
  update(key: string, fn: (d: Decision, b: Batch) => void): Decision {
    const x = this.decision(key);
    if (!x) throw new KnowledgeError(404, `no decision ${key}`);
    fn(x.d, x.batch);
    this.save(x.batch);
    return x.d;
  }

  /** The refs a decision changes: its items and, for a fact that replaces another, that one too (it is retired). */
  private touched(refs: string[]): string[] {
    const out = [...refs];
    for (const r of refs) if (r.startsWith('F')) { const f = this.o.know.getFact(Number(r.slice(1))); if (f?.replaces) out.push(`F${f.replaces}`); }
    return [...new Set(out)];
  }
  /** Apply one entry as `by`'s answer: the quick answer's mapping, with the state before and after kept. */
  private applyOne(by: string, e: RecEntry, n: number, o: { stamp?: boolean; recommended?: boolean; scored?: boolean } = {}): Decision {
    const refs = this.touched(e.refs);
    const before = this.o.know.snapshots(refs);
    let combine: number | undefined;
    let distinct: string[] | undefined;
    if (e.action === 'archive') {
      const c = this.o.know.combine({ action: 'archive', items: e.refs, by, note: oneLine(e.why, 300) });
      combine = c.id;
      this.o.know.dropDraft(e.refs[0]!);
    } else {
      const r = this.o.quick.answer(by, { id: e.id, answer: e.answer, ...(o.stamp === false ? {} : { stamp: e.stamp }) });
      const res = r.result as { id?: number; distinct?: string[] } | undefined;
      if ((e.action === 'merge' || e.action === 'keep') && typeof res?.id === 'number') combine = res.id;
      if (e.action === 'distinct') distinct = e.refs;
    }
    const after = this.o.know.snapshots(refs);
    return {
      n, id: e.id, question: e.question, answer: e.answer, label: e.label, action: e.action, scope: e.scope, group: e.group, refs: e.refs, recommended: o.recommended ?? !e.picked,
      confidence: e.confidence, why: e.why, alternatives: e.alternatives, before, after, ...(combine !== undefined ? { combine } : {}), ...(distinct ? { distinct } : {}), at: this.now,
      ...(o.scored && e.score !== undefined ? { score: e.score } : {}),
    };
  }
  private run(by: string, mode: Batch['mode'], entries: RecEntry[], extra: Partial<Batch> = {}, o: { stamp?: boolean; recommended?: boolean; throws?: boolean; scored?: (e: RecEntry) => boolean } = {}): Batch {
    const b: Batch = { id: `${mode}-${this.now.toString(36)}-${randomBytes(3).toString('hex')}`, mode, by, at: this.now, decisions: [], skipped: [], ...extra };
    for (const e of entries) {
      try {
        const d = e.group === 'correction' ? this.correctOne(by, e, b) : this.applyOne(by, e, b.decisions.length + 1, { ...o, scored: o.scored?.(e) ?? false });
        b.decisions.push(d);
        this.o.store.audit({ actor: by, kind: 'knowledge.autoapply.item', data: { workspace: this.o.workspace, batch: b.id, mode, n: d.n, question: e.id, answer: e.answer, action: e.action, items: e.refs.slice(0, 50), ...(mode === 'auto' ? { standing: b.standing } : {}) } });
      } catch (err) { if (o.throws) throw err; b.skipped.push({ id: e.id, why: (err as Error).message }); }
    }
    if (b.decisions.length || b.skipped.length) this.save(b);
    this.needsCache = undefined;
    const groups = Object.fromEntries(REC_GROUPS.map((g) => [g, b.decisions.filter((d) => d.group === g).length]));
    this.o.store.audit({ actor: by, kind: 'knowledge.autoapply.batch', data: { workspace: this.o.workspace, batch: b.id, mode, applied: b.decisions.length, skipped: b.skipped.length, groups, ...(b.standing ? { standing: b.standing } : {}), ...(b.auto ? { auto: true } : {}) } });
    return b;
  }

  /**
   * A second opinion's correction inside a batch: the state before is kept as the corrected decision had left it, the
   * decision is undone, the suggested answer applied (if it does something). Undo puts it all back.
   */
  private correctOne(by: string, e: RecEntry, b: Batch): Decision {
    const key = e.id.slice(2);
    const x = this.decision(key);
    if (!x?.d.opinion) throw new KnowledgeError(404, `no second opinion on ${key}`);
    const { batch: ob, d: od } = x;
    if (od.undone) throw new KnowledgeError(409, `${key} is undone already`);
    if (e.answer === 'keep') {
      // 2 of 3 agree to keep it: nothing changes; the disagreement closes as kept (Undo opens it again)
      const refs = this.touched(od.refs);
      const snap = this.o.know.snapshots(refs);
      od.opinion = { ...od.opinion!, state: 'kept', by };
      this.save(ob);
      return { n: b.decisions.length + 1, id: od.id, question: od.question, answer: 'keep', label: e.label, action: 'keep-decision', scope: od.scope, group: 'correction', refs: od.refs, recommended: true, confidence: e.confidence, why: e.why, alternatives: [], before: snap, after: snap, at: this.now, corrects: key, restores: true };
    }
    const alt = od.alternatives.find((a) => a.id === e.answer);
    if (!alt) throw new KnowledgeError(400, `answer is one of ${od.alternatives.map((a) => a.id).join(', ') || '(none)'}`);
    const refs = this.touched(od.refs);
    const before = this.o.know.snapshots(refs);
    this.undoOne(by, ob, od);
    let d: Decision;
    try {
      if (alt.action === 'none') {
        d = { n: b.decisions.length + 1, id: od.id, question: od.question, answer: alt.id, label: alt.label, action: 'none', scope: od.scope, group: 'correction', refs: od.refs, recommended: true, confidence: e.confidence, why: e.why, alternatives: [], before, after: this.o.know.snapshots(refs), at: this.now };
      } else {
        const all = this.o.quick.questions().questions;
        const flat = all.flatMap((q) => (q.parts ? [q, ...q.parts] : [q]));
        const q = flat.find((y) => y.id === od.id && y.kind !== 'batch') ?? flat.find((y) => y.kind !== 'batch' && od.refs.every((r) => y.refs.includes(r)));
        const a = q?.answers.find((y) => y.id === alt.id);
        if (!q || !a) throw new KnowledgeError(409, `${od.id}: its question is not asked the same way any more, correct it by hand`);
        d = this.applyOne(by, { ...entryOf(q, a), scope: od.scope, group: 'correction' }, b.decisions.length + 1, { stamp: false });
      }
    } catch (err) {
      // nothing applied: the decision stands as it was
      try { this.o.know.restore(before, this.o.know.snapshots(refs), by, `kept: ${od.action} (${ob.id})`); } catch { /* changed since */ }
      delete od.undone;
      this.save(ob);
      throw err;
    }
    d.corrects = key;
    // a plain accept or reject, on both sides: Undo puts the items back as the decision had left them and opens the
    // disagreement again; a merge or keep both is undone its own way (the items then wait under To review)
    if (d.combine === undefined && !d.distinct && od.combine === undefined && !od.distinct) { d.before = before; d.restores = true; }
    od.opinion = { ...od.opinion!, state: 'corrected', by, correction: b.id };
    this.save(ob);
    return d;
  }

  /**
   * A person accepts all the recommendations they saw (`items`: id and stamp of each, as the preview listed them). One
   * that changed since, or is no longer asked, is skipped and said. An item may name its `answer` (one of its choices):
   * the person picked it for all of them (Knowledge → To review, "Accept all from this task"); that one is recorded as
   * the person's answer, not as dop's recommendation, in the same batch (one Undo).
   */
  acceptAll(by: string, b: { items?: unknown }): Batch {
    if (!Array.isArray(b.items) || !b.items.length) throw new KnowledgeError(400, 'items: the recommendations you saw ({id, stamp} each)');
    if (b.items.length > BATCH_MAX) throw new KnowledgeError(400, `at most ${BATCH_MAX} at once`);
    const want = new Map<string, { stamp: string; answer: string | null }>();
    for (const x of b.items as { id?: unknown; stamp?: unknown; answer?: unknown }[]) if (x && typeof x.id === 'string' && typeof x.stamp === 'string') want.set(x.id, { stamp: x.stamp, answer: typeof x.answer === 'string' ? x.answer : null });
    const src = this.o.quick.questions();
    const plan = new Map(this.plan(src).map((e) => [e.id, e]));
    const asked = new Map<string, QuickQuestion>();
    for (const q of src.questions) for (const p of q.kind === 'batch' ? q.parts ?? [] : [q]) asked.set(p.id, p);
    const entries: RecEntry[] = [];
    const skipped: Batch['skipped'] = [];
    for (const [id, w] of want) {
      const e = plan.get(id);
      const q = asked.get(id);
      if (w.answer !== null && (!e || e.answer !== w.answer)) {
        // the person's own pick: a choice of a question that is asked now, as they saw it
        const a = q?.answers.find((x) => x.id === w.answer);
        if (!q) skipped.push({ id, why: 'it was answered or changed' });
        else if (q.stamp !== w.stamp) skipped.push({ id, why: 'it changed since you saw it: look at it again' });
        else if (!a || !choiceOf(a)) skipped.push({ id, why: `it has no answer ${w.answer}` });
        else entries.push({ ...entryOf(q, a, e?.person ?? false), picked: true });
        continue;
      }
      if (!e) skipped.push({ id, why: 'it was answered or changed' });
      else if (e.stamp !== w.stamp) skipped.push({ id, why: 'it changed since you saw it: look at it again' });
      else entries.push(e);
    }
    const out = this.run(by, 'batch', entries);
    out.skipped.unshift(...skipped);
    if (skipped.length) this.save(out);
    const fixed = out.decisions.filter((d) => d.corrects);
    if (fixed.length) this.o.store.audit({ actor: by, kind: 'knowledge.second_opinion.apply_batch', data: { workspace: this.o.workspace, batch: out.id, corrected: fixed.map((d) => d.corrects!) } });
    return out;
  }

  /** One quick answer by hand, recorded as a decision (a skip, an edit or One by one is only passed on). */
  answer(by: string, b: { id?: unknown; answer?: unknown; stamp?: unknown }) {
    this.needsCache = undefined;
    const id = String(b.id ?? '');
    if (id.startsWith('A:')) return this.answerArchive(by, id, String(b.answer ?? ''));
    const all = this.o.quick.questions().questions;
    const q = all.find((x) => x.id === id) ?? all.flatMap((x) => x.parts ?? []).find((x) => x.id === id);
    const a = q?.answers.find((x) => x.id === String(b.answer ?? ''));
    if (!q || !a || !choiceOf(a) || (b.stamp !== undefined && String(b.stamp) !== q.stamp)) return this.o.quick.answer(by, b);
    const e = entryOf(q, a);
    const batch = this.run(by, 'hand', [e], {}, { recommended: !!a.recommended, throws: true });
    return { question: q.id, answer: a.id, action: a.action, batch: batch.id };
  }
  private answerArchive(by: string, id: string, answer: string) {
    const e = this.plan().find((x) => x.id === id);
    if (!e) throw new KnowledgeError(404, `no suggestion ${id}: it was answered or changed`);
    if (answer === 'keep-it' || answer === 'skip') {
      this.o.know.setDraft(`Z:${id}`, { until: this.now + UNDO_MS, by });
      this.o.store.audit({ actor: by, kind: 'knowledge.autoapply.keep', data: { workspace: this.o.workspace, question: id } });
      return { question: id, answer, action: 'snooze' };
    }
    if (answer !== 'archive') throw new KnowledgeError(400, 'answer is archive, keep-it or skip');
    const batch = this.run(by, 'hand', [e], {}, { throws: true });
    return { question: id, answer, action: 'archive', batch: batch.id };
  }

  // ---------------------------------------------------------------- undo
  private undoOne(by: string, b: Batch, d: Decision): void {
    if (d.undone) return;
    if (this.now - b.at > UNDO_MS) throw new KnowledgeError(409, `${d.id}: older than 7 days, change it by hand`);
    if (d.combine !== undefined) this.o.reviewer.undo(by, d.combine);
    else if (d.distinct) { for (let i = 0; i < d.distinct.length; i++) for (let j = i + 1; j < d.distinct.length; j++) this.o.know.unmarkDistinct(d.distinct[i]!, d.distinct[j]!); }
    else if (d.action !== 'keep-decision') this.o.know.restore(d.before, d.after, by, `undone: ${d.action} (${b.mode} ${b.id})`);
    d.undone = { at: this.now, by };
    if (d.restores && d.corrects) {
      const x = this.decision(d.corrects);
      if (x) { delete x.d.undone; if (x.d.opinion) { const { correction: _c, ...op } = x.d.opinion; x.d.opinion = { ...op, state: 'open', by }; } this.save(x.batch); }
    }
  }
  /** Undo one decision (`decision`: batch/n), a whole batch (`batch`), or several batches (`batches`), newest first. */
  undo(by: string, o: { batch?: unknown; decision?: unknown; batches?: unknown }) {
    const done: string[] = [];
    const failed: { key: string; why: string }[] = [];
    const one = (b: Batch, d: Decision) => { const key = `${b.id}/${d.n}`; if (d.undone) return; try { this.undoOne(by, b, d); done.push(key); } catch (e) { failed.push({ key, why: (e as Error).message }); } };
    if (typeof o.decision === 'string') {
      const x = this.decision(o.decision);
      if (!x) throw new KnowledgeError(404, `no decision ${o.decision}`);
      one(x.batch, x.d);
      this.save(x.batch);
    } else {
      const ids = typeof o.batch === 'string' ? [o.batch] : Array.isArray(o.batches) ? o.batches.map(String).slice(0, 100) : [];
      if (!ids.length) throw new KnowledgeError(400, 'batch, batches or decision: what to undo');
      const list = ids.map((id) => this.batch(id));
      if (list.some((b) => !b)) throw new KnowledgeError(404, 'no such batch');
      for (const b of (list as Batch[]).sort((x, y) => y.at - x.at)) { for (const d of [...b.decisions].reverse()) one(b, d); this.save(b); }
    }
    this.needsCache = undefined;
    this.o.store.audit({ actor: by, kind: 'knowledge.autoapply.undo', data: { workspace: this.o.workspace, done, failed } });
    return { done, failed };
  }

  // ---------------------------------------------------------------- the standing policy at work
  /** The recommendations the policy will apply, with when (each waits its delay from when it was first seen). */
  private waiting(p: AutoPolicy, plan = this.plan()): { e: RecEntry; due: number }[] {
    const seen = this.o.know.getDraft<Record<string, { stamp: string; first: number }>>(SEEN_KEY)?.draft ?? {};
    return plan.filter((e) => eligible(e, p)).map((e) => { const s = seen[e.id]; return { e, due: (s && s.stamp === e.stamp ? s.first : this.now) + p.delayMinutes * 60_000 }; });
  }
  /** The daemon's hook (every five minutes at most): what waited its delay is applied as the policy's person. */
  tick(force = false): Batch | undefined {
    // the auto mode does not wait the standing policy's five minutes: what is recommended is accepted within a loop
    if (force || this.now - this.recTicked >= REC_TICK_MS) { this.recTicked = this.now; try { this.applyRecommended(); } catch (e) { this.o.log?.(`auto-accept: ${(e as Error).message}`); } }
    if (!force && this.now - this.ticked < TICK_MS) return undefined;
    this.ticked = this.now;
    for (const b of this.batches(0)) if (this.now - b.at > KEEP_MS) this.o.know.dropDraft(this.batchKey(b.id));
    const p = this.policy();
    if (!p.on || !p.by) return undefined;
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) return undefined;
    const plan = this.plan();
    const old = this.o.know.getDraft<Record<string, { stamp: string; first: number }>>(SEEN_KEY)?.draft ?? {};
    const seen: Record<string, { stamp: string; first: number }> = {};
    const due: RecEntry[] = [];
    // the scored scope adds at most perDay a day (undone ones count too)
    let scoredRoom = Math.max(0, p.perDay - this.scoredToday());
    for (const e of plan) {
      if (!eligible(e, p)) continue;
      const s = old[e.id] && old[e.id]!.stamp === e.stamp ? old[e.id]! : { stamp: e.stamp, first: this.now };
      const byScore = byScoreOf(e, p);
      if (s.first + p.delayMinutes * 60_000 <= this.now && due.length < BATCH_MAX && (!byScore || scoredRoom > 0)) { due.push(e); if (byScore) scoredRoom--; } else seen[e.id] = s;
    }
    this.o.know.setDraft(SEEN_KEY, seen);
    if (!due.length) return undefined;
    const b = this.run(p.by, 'auto', due, { standing: p.at ?? undefined }, { scored: (e) => byScoreOf(e, p) });
    this.o.log?.(`knowledge: auto-applied ${b.decisions.length} recommendations (${b.id})`);
    if (b.decisions.length) try { this.onBatch?.(b); } catch (e) { this.o.log?.(`auto-apply: ${(e as Error).message}`); }
    return b;
  }

  // ---------------------------------------------------------------- recommended: one click, and the auto mode
  /** The items a second opinion doubts or disagrees about now: never recommended. */
  private disputed(): Set<string> {
    const out = new Set<string>();
    for (const b of this.batches()) for (const d of b.decisions) {
      const op = d.opinion;
      if (op && !d.undone && op.verdict !== 'agree' && (op.state === 'open' || op.state === 'discuss')) for (const r of d.refs) out.add(r);
    }
    return out;
  }
  /** The recommendations that are recommended (recommendedWhy), each with its reason. */
  recommended(plan = this.plan()): { e: RecEntry; why: string }[] {
    const disputed = this.disputed();
    const out: { e: RecEntry; why: string }[] = [];
    for (const e of plan) { const why = recommendedWhy(e, disputed); if (why) out.push({ e, why }); }
    return out;
  }
  /** How many the scored scope added in the last 24 hours (its cap counts them, undone ones too). */
  scoredToday(): number {
    return this.batches(this.now - 86_400_000).filter((b) => b.mode === 'auto').reduce((s, b) => s + b.decisions.filter((d) => d.score !== undefined).length, 0);
  }
  /**
   * Check all N (SPEC §5.22.8): the facts the worker's fresh look passed (at or above the line, no permission kind,
   * nothing held) are accepted as the person's answer in one batch, with Undo; the rest stay for the person.
   */
  addChecked(by: string, refs: string[]): Batch | undefined {
    const want = new Set(refs);
    const p = this.policy();
    const entries = this.plan().filter((e) => e.scope === 'facts' && e.group === 'accept' && e.action === 'accept' && e.refs.length > 0 && e.refs.every((r) => want.has(r))
      && !e.permission && !e.capped && !e.person && e.score !== undefined && e.score >= (p.scoreMin ?? SCORE_LINE));
    if (!entries.length) return undefined;
    return this.run(by, 'batch', entries.slice(0, BATCH_MAX), {}, { scored: () => true });
  }
  /**
   * Auto-discard (SPEC §5.22.8): drop these drafts in one batch, each with its reason; Bring back (undo) for 7 days.
   * A draft that changed or was decided since is skipped. Audited per item (`knowledge.auto.discard`).
   */
  discard(by: string, items: { fact: number; reason: DiscardReason }[]): Batch | undefined {
    const b: Batch = { id: `discard-${this.now.toString(36)}-${randomBytes(3).toString('hex')}`, mode: 'discard', by, at: this.now, decisions: [], skipped: [] };
    for (const { fact, reason } of items.slice(0, BATCH_MAX)) {
      const ref = `F${fact}`;
      try {
        const f = this.o.know.getFact(fact);
        if (!f || f.status !== 'proposed') { b.skipped.push({ id: ref, why: 'no longer waiting' }); continue; }
        const before = this.o.know.snapshots([ref]);
        this.o.know.decideFact(fact, 'retired', by);
        const after = this.o.know.snapshots([ref]);
        b.decisions.push({ n: b.decisions.length + 1, id: ref, question: f.text, answer: 'reject', label: 'Discard', action: 'reject', scope: 'facts', group: 'reject', refs: [ref], recommended: true, confidence: f.source.confidence ?? null, why: reason.why, alternatives: [], before, after, at: this.now, discard: reason });
        this.o.store.audit({ actor: by, kind: 'knowledge.auto.discard', data: { workspace: this.o.workspace, batch: b.id, fact: ref, rule: reason.rule, why: reason.why, ...(reason.link ? { link: reason.link } : {}) } });
      } catch (e) { b.skipped.push({ id: ref, why: (e as Error).message }); }
    }
    if (!b.decisions.length) return undefined;
    this.save(b);
    this.needsCache = undefined;
    return b;
  }
  /** What auto-discard dropped in the last 7 days, newest first (with Bring back while it can be undone). */
  discarded(): { key: string; ref: string; text: string; rule: string; why: string; link: string | null; at: number; undone: { at: number; by: string } | null }[] {
    const out: ReturnType<AutoApply['discarded']> = [];
    for (const b of this.batches()) if (b.mode === 'discard') for (const d of b.decisions) if (d.discard) out.push({ key: `${b.id}/${d.n}`, ref: d.refs[0]!, text: d.question, rule: d.discard.rule, why: d.discard.why, link: d.discard.link ?? null, at: d.at, undone: d.undone ?? null });
    return out.sort((a, b) => b.at - a.at);
  }
  /** Bring back one discarded draft (a person): it waits under To review again. */
  restore(by: string, key: unknown) {
    const x = typeof key === 'string' ? this.decision(key) : undefined;
    if (!x || x.batch.mode !== 'discard' || !x.d.discard) throw new KnowledgeError(404, `no discarded draft ${String(key ?? '')}`);
    if (x.d.undone) throw new KnowledgeError(409, 'brought back already');
    this.undoOne(by, x.batch, x.d);
    this.save(x.batch);
    this.needsCache = undefined;
    this.o.store.audit({ actor: by, kind: 'knowledge.auto.restore', data: { workspace: this.o.workspace, decision: key, fact: x.d.refs[0], rule: x.d.discard.rule } });
    return { decision: key, ref: x.d.refs[0], restored: true };
  }
  /** How many the auto mode accepted in the last 24 hours (its cap counts them, undone ones too). */
  private recToday(): number {
    return this.batches(this.now - 86_400_000).filter((b) => b.mode === 'auto' && b.rec).reduce((s, b) => s + b.decisions.length, 0);
  }
  /** Why the auto mode accepts nothing now, or null. */
  recBlocked(p = this.policy()): string | null {
    if (!p.recommended || !p.by) return 'off';
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) return 'the kill switch is on';
    if (this.o.dryRun?.()) return 'the Policy is in dry-run: dop only says what it would accept';
    if (this.recToday() >= p.perDay) return `today's cap of ${p.perDay} is reached`;
    return null;
  }
  /**
   * The auto mode at work: every recommended one is accepted at once as the person who switched it on, in one batch
   * marked auto (Undo takes it back), within the day's cap; the kill switch and dry-run stop it. The rest still wait.
   */
  applyRecommended(): Batch | undefined {
    const p = this.policy();
    if (this.recBlocked(p)) return undefined;
    const room = Math.max(0, p.perDay - this.recToday());
    const due = this.recommended().slice(0, Math.min(room, BATCH_MAX)).map((x) => x.e);
    if (!due.length) return undefined;
    const b = this.run(p.by!, 'auto', due, { standing: p.at ?? undefined, rec: true });
    this.o.log?.(`knowledge: auto-accepted ${b.decisions.length} recommended (${b.id})`);
    if (b.decisions.length) try { this.onBatch?.(b); } catch (e) { this.o.log?.(`auto-accept: ${(e as Error).message}`); }
    return b;
  }
  /**
   * Inbox → Needs you (owner 2026-12-29): the first questions as rows with their one-click answers (Accept: the
   * recommended answer or the plain accept; Reject: the drop, or "keep both" of a duplicate), whether each is
   * recommended and why, the ids and stamps of every recommended one (Accept all recommended), and the auto mode.
   */
  needsView() {
    if (this.needsCache && this.now - this.needsCache.at < NEEDS_CACHE_MS) return this.needsCache.v;
    const v = this.needsViewNow();
    this.needsCache = { at: this.now, v };
    return v;
  }
  private needsViewNow() {
    const src = this.o.quick.questions();
    const { questions } = src;
    const plan = this.plan(src);
    const rec = this.recommended(plan);
    const whyOf = new Map(rec.map((x) => [x.e.id, x.why]));
    const pick = (q: QuickQuestion, ...acts: QuickAnswer['action'][]) => {
      const a = q.answers.find((x) => x.recommended && acts.includes(x.action)) ?? q.answers.find((x) => acts.includes(x.action));
      return a ? { answer: a.id, label: a.label } : null;
    };
    const rows = questions.slice(0, NEEDS_ROWS).map((q) => {
      const parts = q.kind === 'batch' ? (q.parts ?? []) : [q];
      const why = parts.length && parts.every((x) => whyOf.has(x.id)) ? (q.kind === 'batch' ? `All ${parts.length} are recommended: ${whyOf.get(parts[0]!.id)}` : whyOf.get(q.id)!) : null;
      const recAns = q.answers.find((x) => x.recommended);
      return {
        id: q.id, stamp: q.stamp, kind: q.kind, question: q.question, detail: q.detail.slice(0, 3), why: q.why, confidence: q.confidence,
        recommended: why, suggests: recAns ? { answer: recAns.id, label: recAns.label, action: recAns.action } : null,
        accept: q.kind === 'conflict' ? pick(q, 'keep') : pick(q, 'accept', 'merge'),
        reject: q.kind === 'duplicate' ? pick(q, 'distinct') : pick(q, 'reject'),
        source: q.sources[0] ?? null,
      };
    });
    const p = this.policy();
    const blocked = this.recBlocked(p);
    return {
      total: questions.length, rows, more: Math.max(0, questions.length - rows.length),
      recommended: { n: rec.length, min: RECOMMENDED_MIN, items: rec.slice(0, BATCH_MAX).map((x) => ({ id: x.e.id, stamp: x.e.stamp, why: x.why })) },
      auto: { on: p.recommended, by: p.recommended ? p.by : null, at: p.recommended ? p.at : null, perDay: p.perDay, today: this.recToday(), blocked: blocked === 'off' ? null : blocked },
    };
  }

  /** A correction of a decision: undo it, then the other answer on the question it is again (SPEC §5.6.10). */
  correct(by: string, key: string, answer: string, o: { auto?: boolean } = {}): Batch {
    const x = this.decision(key);
    if (!x) throw new KnowledgeError(404, `no decision ${key}`);
    const { batch: ob, d } = x;
    if (d.undone) throw new KnowledgeError(409, `${key} is undone already`);
    const alt = d.alternatives.find((a) => a.id === answer);
    if (!alt) throw new KnowledgeError(400, `answer is one of ${d.alternatives.map((a) => a.id).join(', ') || '(none)'}`);
    this.undoOne(by, ob, d);
    this.save(ob);
    let entry: RecEntry | undefined;
    if (alt.action !== 'none') {
      const all = this.o.quick.questions().questions;
      const flat = all.flatMap((q) => (q.parts ? [q, ...q.parts] : [q]));
      const q = flat.find((y) => y.id === d.id && y.kind !== 'batch') ?? flat.find((y) => y.kind !== 'batch' && d.refs.every((r) => y.refs.includes(r)));
      const a = q?.answers.find((y) => y.id === answer);
      if (!q || !a) {
        // the question is not asked again as it was: the decision is put back as it was, nothing else changes
        try {
          if (d.distinct) { for (let i = 0; i < d.distinct.length; i++) for (let j = i + 1; j < d.distinct.length; j++) this.o.know.markDistinct(d.distinct[i]!, d.distinct[j]!, by); delete d.undone; }
          else if (d.combine === undefined) { this.o.know.restore(d.after, d.before, by, `kept: ${d.action} (${ob.id})`); delete d.undone; }
        } catch (e) { this.o.log?.(`correction ${key}: ${(e as Error).message}`); }
        this.save(ob);
        throw new KnowledgeError(409, `${d.id}: its question is not asked the same way any more, correct it by hand`);
      }
      entry = { ...entryOf(q, a), scope: d.scope, group: d.group };
    }
    const b = this.run(by, 'correction', entry ? [entry] : [], { ...(o.auto ? { auto: true } : {}) }, { stamp: false, recommended: false });
    if (b.decisions[0]) { b.decisions[0].corrects = key; this.save(b); }
    if (!entry) this.save(b);
    return b;
  }

  // ---------------------------------------------------------------- views
  private batchView(b: Batch) {
    const open = b.decisions.filter((d) => !d.undone).length;
    return { id: b.id, mode: b.mode, by: b.by, at: b.at, auto: !!b.auto, applied: b.decisions.length, open, undoable: this.now - b.at <= UNDO_MS && open > 0, skipped: b.skipped,
      decisions: b.decisions.map((d) => ({ key: `${b.id}/${d.n}`, id: d.id, question: d.question, label: d.label, action: d.action, group: d.group, undone: !!d.undone, ...(d.corrects ? { corrects: d.corrects } : {}), ...(d.opinion ? { opinion: { verdict: d.opinion.verdict, reason: d.opinion.reason, score: d.opinion.score, state: d.opinion.state } } : {}) })) };
  }
  /** The Accept all preview: the recommendations by group, the policy, what it will apply and when, recent batches. */
  view() {
    const plan = this.plan();
    const p = this.policy();
    const counts = Object.fromEntries(REC_GROUPS.map((g) => [g, plan.filter((e) => e.group === g).length])) as Record<RecGroup, number>;
    const wait = p.on ? this.waiting(p, plan).sort((a, b) => a.due - b.due) : [];
    return {
      entries: plan.map(({ alternatives: _a, ...e }) => e), counts, total: plan.length, policy: p, recommendedMin: RECOMMENDED_MIN, scoredToday: this.scoredToday(),
      pending: p.on ? { n: wait.length, next: wait[0]?.due ?? null, items: wait.slice(0, 50).map((w) => ({ id: w.e.id, question: w.e.question, label: w.e.label, group: w.e.group, due: w.due })) } : null,
      batches: this.batches().filter((b) => b.mode !== 'hand').slice(0, 20).map((b) => this.batchView(b)),
      killed: !!this.o.store.isDenied([`workspace:${this.o.workspace}`]),
    };
  }
  /** The Inbox line: what the policy (and the second opinion's corrections) applied in the last day, still in force. */
  digest(): { n: number; corrected: number; recommended: number; batches: string[]; at: number | null } | null {
    const day = this.batches(this.now - 86_400_000).filter((b) => b.mode === 'auto' || (b.mode === 'correction' && b.auto));
    const live = day.filter((b) => b.decisions.some((d) => !d.undone));
    if (!live.length) return null;
    const open = (b: Batch) => b.decisions.filter((d) => !d.undone).length;
    return { n: live.filter((b) => b.mode === 'auto').reduce((s, b) => s + open(b), 0), recommended: live.filter((b) => b.mode === 'auto' && b.rec).reduce((s, b) => s + open(b), 0), corrected: live.filter((b) => b.mode === 'correction').length, batches: live.map((b) => b.id), at: live[0]!.at };
  }
}
