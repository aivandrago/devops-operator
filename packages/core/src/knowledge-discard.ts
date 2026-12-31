/**
 * Auto-discard (SPEC §5.22.8): a queued learn draft is dropped by itself, with Bring back for 7 days, when one of four
 * rules holds. Code decides; a model is asked only for rule 4 and only about what the patterns could not place.
 *
 * 1. **Duplicate**: an accepted fact on the same node already says it (the review's duplicate groups, or the same
 *    text once case, spaces and punctuation are put aside). Two texts that differ in a number, version, pull request,
 *    commit or host are never duplicates (`differsInValue`).
 * 2. **Contradicted by a live read**: one of the score's read-only checks (the code host, the live build, a setting)
 *    read the value as it is now, and it disagrees.
 * 3. **Low score**: below the policy's line (default 0.20), and dop's own review (the second check) also says drop.
 * 4. **Not knowledge**: a one-off event or the team's development chatter ("PR #412 merged", "the work item was marked
 *    done", "tests were run on the runner", a dated note about one item). Patterns first, English and Russian; the
 *    model only for the rest, within a small daily budget.
 *
 * Only learn drafts (source kind learned). Never discarded: what a person said, an agent's proposal, an import, and a fact
 * a person decides (a permission kind): those always wait for one.
 */
import type { Fact, FactScore, StateStore, KnowledgeStore } from '@devops-operator/state';
import type { ModelPort, Usage } from './model.js';
import { recordUsage } from './usage.js';
import { differsInValue, itemStamp } from './knowledge-score.js';

export type DiscardRule = 'duplicate' | 'contradicted' | 'low-score' | 'one-off';
export interface DiscardReason {
  rule: DiscardRule;
  /** The reason as the list shows it: "duplicate of F12", "contradicted: …", "low score 0.15, the review says drop", "one-off event: …". */
  why: string;
  /** The fact it repeats (duplicate) or the ground that read it (contradicted). */
  link?: string;
}

/** The default line of rule 3 (0..1). */
export const DISCARD_BELOW = 0.2;
/** Rule 4's model: at most this much a day, and this many drafts in one call. */
export const ONE_OFF_USD_DAY = 0.05;
/** The cap of one one-off call: sized for one claude-opus-5-6 call, never above what is left of the day. */
export const ONE_OFF_CALL_USD = 0.05;
export const ONE_OFF_BATCH = 10;

// ------------------------------------------------------------------ rule 4: patterns (EN, RU)
/**
 * A one-off event or development chatter, not knowledge. Each pattern is narrow: it must read as an event about one
 * item (merged, marked done, run once, tracked by), never as how something works.
 */
const ONE_OFF: [RegExp, string][] = [
  [/\b(PR|pull request|MR|merge request)s?\s*#?\d+(\s*[-–]\s*#?\d+)?\b.{0,60}\b(was |were |got |is now |has been )?(merged|closed|opened|reverted|approved)\b/i, 'a pull request was merged, opened or closed'],
  [/\b(was|were|has been|got) (merged|closed|reverted) (in|into|on|as)\b/i, 'a change was merged'],
  [/\b(work item|work board|board item|ticket|issue|task|item)\b.{0,60}\b(was |were |is |got )?(marked|moved|set) (as )?(done|closed|finished|complete|resolved|not needed)\b/i, 'a work item was marked done'],
  [/\bmarked (this |the )?(item |task |issue )?(as )?(done|closed|finished|not needed)\b/i, 'something was marked done'],
  [/\b(tests?|the suite|the full suite|CI|a build|the build|the train)\b.{0,40}\b(was|were|ran|run|passed|failed|went green|went red)\b.{0,40}\b(on|in) the\b.{0,30}\b(runner|M5|Mac|Air|laptop|CI)\b/i, 'tests were run once'],
  [/\b(PRs?|pull requests?|issues?)\s*#\d+\s*[-–]\s*#?\d+\s+(track|cover|hold|are)\b/i, 'a list of pull requests that track one piece of work'],
  [/\b(PR|pull request|issue)s?\s*#\d+(,\s*#\d+)+\b.{0,30}\b(track|cover|hold)\b/i, 'a list of pull requests that track one piece of work'],
  [/^\s*(on |as of )?(\d{4}-\d{2}-\d{2}|\d{1,2} (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{4})\b.{0,80}\b(owner|the owner|anna|we|I|the team)\b.{0,20}\b(said|asked|noted|wrote|decided|approved)\b/i, 'a dated note about one item'],
  [/\b(tracked|tracking) (as|in|by) (PRs?|pull requests?|issues?)\s*#\d+/i, 'a list of pull requests that track one piece of work'],
  [/\b(the |this )?(work item|board item|ticket)\b.{0,20}\b(was|were|got) (closed|done|finished)\b/i, 'a work item was closed'],
  [/\b(tests?|the suite|the full suite|a build|the build)\b.{0,40}\b(was|were) (run|ran|passed|failed)\b.{0,20}\b(on|in)\b/i, 'tests were run once'],
  [/\b(was|were) (gated|held|parked|blocked) (to wait|until|on)\b/i, 'one change waited on another'],
  [/\b(was|were) (built|tested|verified|checked)( and \w+)? (on|in) \S+ before\b/i, 'a one-time check'],
  [/\b(in a|during a|in the) (cleanup|clean-up|tidy-up)\b.{0,40}\b(marked|closed|removed)\b/i, 'a clean-up step'],
  [/\b(this|the) (change|fix|PR|branch) (was|has been) (deployed|rolled out|released) (on|at|today|yesterday)\b/i, 'one deploy happened'],
  // Russian
  [/\b(PR|пулл?-?реквест|MR)\s*#?\d+.{0,60}(смерж|слит|влит|закрыт|открыт|одобрен)/i, 'пулл-реквест слит или закрыт'],
  [/(задач|тикет|пункт|элемент|работ)[а-я]*.{0,60}(отмечен[аоы]?|помечен[аоы]?|переведен[аоы]?|закрыт[аоы]?)\s*(как\s*)?(сделан|выполнен|готов|закрыт|не нужн)/i, 'задача отмечена как сделанная'],
  [/(тест[ыа]?|прогон|сборк[аи])[а-я]*.{0,40}(прогнал|запущен|прошл|упал|прошёл|прошел)[а-я]*.{0,40}\s(на|в)\s.{0,20}(раннер|M5|маке|CI)/i, 'тесты прогнаны один раз'],
  [/(был[аио]?\s+)?(отложен|задержан)[аоы]?\s+до\s/i, 'одно изменение ждало другого'],
  [/^\s*\d{1,2}\.\d{1,2}\.\d{2,4}\b.{0,80}(владел|сказал|попросил|решил|одобрил)/i, 'заметка с датой об одном пункте'],
];

/** A text that also says how something works or a rule is knowledge, whatever event it names. */
const LASTING = /\b(always|must|should|do not|don't|by default|is configured|are configured|lives? in|is stored|are stored|owns|owner of|requires?|needs? to)\b|\bnever (use|run|merge|deploy|push|delete|restart|change)\b|(^|[.:;!]\s+)(use|run|set|check|copy|keep|rebuild|wait|expect|ask|add|update|restart)\b|всегда|никогда не|нельзя|нужно|должн|используй|по умолчанию|хран[ия]тся|настро[ей]н/i;

/** Rule 4 by pattern: why the text is a one-off event, or undefined. */
export function oneOffByRule(text: string): string | undefined {
  const t = text.toLowerCase();
  if (LASTING.test(t)) return undefined;
  for (const [re, why] of ONE_OFF) if (re.test(t)) return why;
  return undefined;
}

// ------------------------------------------------------------------ the decision
const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();

export interface DiscardInput {
  fact: Fact;
  score: FactScore | undefined;
  /** Accepted facts (the worker's context). */
  accepted: { f: Fact }[];
  /** The review's duplicate groups: a proposed ref → the confirmed refs it duplicates. */
  dups: Map<string, string[]>;
  /** dop's review: its preselected answer for this item. */
  rec: 'accept' | 'reject' | null;
  /** The policy's line of rule 3. */
  below: number;
  /** Rule 4's model verdict, when it was asked: a one-off (its reason) or knowledge (null). */
  model?: string | null;
}

/** Why this draft is discarded, or undefined (it waits). Pure. */
export function discardReason(i: DiscardInput): DiscardReason | undefined {
  const f = i.fact;
  if (f.status !== 'proposed') return undefined;
  // learn drafts only: a person's words, an agent's proposal, an import and a person's kind of fact are never dropped by dop
  if (f.source.kind !== 'learned' || i.score?.person || f.always || f.replaces) return undefined;
  // 1. duplicate: the review's groups, or the same text on the same node
  const text = norm(f.text);
  for (const ref of i.dups.get(`F${f.id}`) ?? []) {
    const a = i.accepted.find((x) => `F${x.f.id}` === ref);
    if (a && a.f.node === f.node && !differsInValue(f.text, a.f.text)) return { rule: 'duplicate', why: `duplicate of ${ref}`, link: ref };
  }
  for (const a of i.accepted) if (a.f.node === f.node && norm(a.f.text) === text) return { rule: 'duplicate', why: `duplicate of F${a.f.id}`, link: `F${a.f.id}` };
  // 2. contradicted by a live read: only a check of the score, as it read the value now
  const s = i.score;
  if (s && s.stamp === itemStamp(f)) {
    const g = s.grounds.find((x) => (x.kind === 'stale' || x.kind === 'falsified') && x.ok === false);
    if (g) return { rule: 'contradicted', why: `contradicted by a live read: ${g.label}`.slice(0, 300) };
    // 3. low score, and the review says drop too
    if (s.value < i.below && i.rec === 'reject') return { rule: 'low-score', why: `low score ${s.value.toFixed(2)}, and dop's review says drop` };
  }
  // 4. a one-off event: the patterns, then the model's word
  const r = oneOffByRule(f.text);
  if (r) return { rule: 'one-off', why: `one-off event: ${r}` };
  if (i.model) return { rule: 'one-off', why: `one-off event (the model): ${i.model}` };
  return undefined;
}

// ------------------------------------------------------------------ rule 4: the model, for what the patterns left
export const ONE_OFF_SYSTEM = `You sort notes a DevOps agent wanted to keep in a team's shared memory. KNOWLEDGE is something that stays true
and helps the next task: how a service is built, deployed, configured or debugged; who owns what; a rule. A ONE-OFF is not
knowledge: an event about one item (a pull request was merged, a work item was marked done, tests were run once, a list of
pull requests that track one change, a dated note about one item), or chatter about the team's own development process.
Answer for every note: "one-off" with a short reason, or "knowledge". When unsure, answer "knowledge".`;
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['notes'],
  properties: { notes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'kind', 'reason'], properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['one-off', 'knowledge'] }, reason: { type: 'string' } } } } },
};

/** Rule 4's verdicts, kept beside the drafts (a draft is asked once per text). */
const VERDICTS = 'W:one-off';
type Verdicts = Record<string, { stamp: string; oneOff: string | null; at: number }>;

export interface OneOffOptions {
  store: StateStore;
  know: KnowledgeStore;
  workspace: string;
  model?: ModelPort;
  modelName: () => string;
  usdPerDay?: number;
  now?: () => number;
  log?: (s: string) => void;
}

/** Asks the model about drafts the patterns did not place; keeps its word per draft text. */
export class OneOffModel {
  constructor(private readonly o: OneOffOptions) {}
  private get now(): number { return (this.o.now ?? Date.now)(); }
  private verdicts(): Verdicts { return this.o.know.getDraft<Verdicts>(VERDICTS)?.draft ?? {}; }
  /** The model's word on this draft as it reads now: a reason (one-off), null (knowledge), undefined (not asked). */
  verdict(f: Fact): string | null | undefined {
    const v = this.verdicts()[`F${f.id}`];
    return v && v.stamp === itemStamp(f) ? v.oneOff : undefined;
  }
  spentToday(): number {
    const day = Math.floor(this.now / 86_400_000) * 86_400_000;
    let usd = 0;
    for (const r of this.o.store.auditOf(['model.usage'], { sinceMs: day })) {
      const d = r.data as { what?: string; costUsd?: number; workspace?: string };
      if (d.what === 'knowledge-discard' && (d.workspace ?? this.o.workspace) === this.o.workspace) usd += d.costUsd ?? 0;
    }
    return usd;
  }
  /** Why it does not ask now, or undefined. */
  blocked(): string | undefined {
    if (!this.o.model) return 'no model is set up for this profile';
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) return 'the kill switch is on';
    if (this.spentToday() >= (this.o.usdPerDay ?? ONE_OFF_USD_DAY) - 1e-9) return 'the day\'s budget of the one-off check is spent';
    return undefined;
  }
  /** One call for up to ONE_OFF_BATCH drafts; their verdicts are kept. Returns how many were judged. */
  async ask(facts: Fact[], redact: (s: string) => string = (s) => s): Promise<number> {
    const want = facts.filter((f) => this.verdict(f) === undefined).slice(0, ONE_OFF_BATCH);
    if (!want.length || this.blocked()) return 0;
    const budget = Math.max(0, (this.o.usdPerDay ?? ONE_OFF_USD_DAY) - this.spentToday());
    const r = await this.o.model!.structured<{ notes?: { id?: string; kind?: string; reason?: string }[] }>({
      role: 'report', use: 'review', model: this.o.modelName(), system: ONE_OFF_SYSTEM,
      prompt: want.map((f) => `NOTE F${f.id}: ${redact(f.text).slice(0, 600)}`).join('\n'), schema: SCHEMA, maxBudgetUsd: Math.min(budget, ONE_OFF_CALL_USD),
    });
    recordUsage(this.o.store, { ...r.usage, workspace: this.o.workspace } as Usage, 'knowledge-discard');
    const v = this.verdicts();
    let judged = 0;
    for (const n of r.value?.notes ?? []) {
      const f = want.find((x) => `F${x.id}` === n.id);
      if (!f) continue;
      v[`F${f.id}`] = { stamp: itemStamp(f), oneOff: n.kind === 'one-off' ? redact(String(n.reason ?? '')).slice(0, 160) || 'not knowledge' : null, at: this.now };
      judged++;
    }
    // keep the last 2 000 verdicts
    const keys = Object.keys(v);
    if (keys.length > 2000) for (const k of keys.sort((a, b) => v[a]!.at - v[b]!.at).slice(0, keys.length - 2000)) delete v[k];
    this.o.know.setDraft(VERDICTS, v);
    return judged;
  }
}
