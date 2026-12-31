/**
 * The knowledge worker's score (SPEC §5.22.8): how far a knowledge item can be trusted, 0 to 1, with its grounds.
 * Everything that makes the number is in this one module (WEIGHTS, the line, the rules), so a calibration replaces them
 * here and nowhere else.
 *
 * - **Who said it** weighs most: a person or an owner's answer, then a repository document it quotes, then an agent's
 *   report, then the learn step's reading of finished work.
 * - **Hard anchors only.** Corroboration and contradiction compare identifiers code can read out of a text: a pull
 *   request (`owner/name#12`), a commit, a tag, a file path, a unit. Never word or vector similarity as confidence: it
 *   was measured useless (and meaningless for Russian with the live model).
 * - **Independent sources only.** A task, its retries, a task whose title names it and the chat that started it are one
 *   chain (`chainRoot`): facts of one chain never corroborate each other.
 * - **Read-only checks** (knowledge-look.ts): the pull request is merged or open as the text says, the commit, tag or
 *   file is there, a "not deployed" merge is not in the live build yet, a named setting is as the text says.
 * - **Staleness.** A transient claim ("not deployed", "open for review", "off by default") nothing could check is held
 *   below the line (`capped`); a newer fact of the same chain supersedes the older transient ones; a close text that
 *   differs in a number, version, pull request, commit or host is a possible replacement, never a corroboration.
 * - **Permission kinds always go to a person** (`permissionRule`), decided by code from the item's fields and words,
 *   English and Russian: never by the model, never by a setting, whatever the score.
 */
import type { Fact, FactScore, ScoreGround } from '@devops-operator/state';
import { stampOf } from './knowledge-quick.js';

/** The formula's version: a score of another version is made again. */
export const SCORE_V = 1;
/**
 * The default line of the scored auto-add (0..1). 0.5 holds only with the staleness checks of this module (the
 * dry-run calibration of 2026-12-30 on the live review: 5 of 6 would-be mistakes at 0.5 were staleness, which the
 * live-build compare, chain supersession and the settings check catch; without them the line was 0.7).
 */
export const SCORE_LINE = 0.5;
/** A capped item stays this far below the line. */
const CAP_GAP = 0.01;
const DAY = 86_400_000;

/** Points out of 100. The calibration changes these and nothing else. */
export const WEIGHTS = {
  base: { person: 85, owner: 75, doc: 75, import: 55, agent: 50, 'learn-work': 50, recheck: 50, 'learn-task': 45, 'learn-chat': 45, correction: 40 } as Record<SourceType, number>,
  /** The model's own number, weighted low: it does not separate good from bad. */
  confidence: 20, confidenceMid: 0.6,
  rec: { accept: 5, reject: -25 },
  corroborated: 8, corroboratedMax: 16,
  contradicted: -30,
  outcome: { done: 4, failed: -4 },
  volatile: -8, volatileDays: 2,
  verified: 8, verifiedMax: 16, falsified: -40,
  superseded: -30,
  /** Cited by an agent step or a chat answer of a task that ended Done (`knowledge.used`), another chain each. */
  used: 4, usedMax: 12,
};

export type SourceType = 'person' | 'owner' | 'doc' | 'import' | 'agent' | 'learn-work' | 'recheck' | 'learn-task' | 'learn-chat' | 'correction';

/** Who said it, from the fact's source (code, no model). */
export function sourceType(f: Pick<Fact, 'source' | 'replaces'>): SourceType {
  const s = f.source;
  if (s.claim?.basis?.some((g) => g.kind === 'doc' && g.ok)) return 'doc';
  if (s.kind === 'person') return 'person';
  if (s.kind === 'chat') return 'owner';
  if (s.kind === 'import') return 'import';
  if (s.kind === 'agent') return 'agent';
  if (s.by === 'recheck') return f.replaces ? 'correction' : 'recheck';
  const o = s.origin?.kind;
  return o === 'work' ? 'learn-work' : o === 'chat' ? 'learn-chat' : 'learn-task';
}

// ------------------------------------------------------------------ the permission class: always a person
/** Grant or pre-approval words (EN, RU). Fail-safe: a false hit only sends an item to a person. */
const GRANT = /pre-?approv|\bapproved\b.{0,40}\b(to|for)\b|without (asking|approval|a person)|no (need|approval) (to ask|needed|required)|\bmay (delete|remove|merge|restart|prune|run|apply|deploy)\b|\b(is|are) allowed to\b|\bpermitted\b|\bexempt\b|\bgrant(s|ed)?\b.{0,30}\b(access|rights|sudo|role|permission)|\bsudo rights\b/i;
const LISTS = /\b(allow|deny|block)[- ]?list\b|\ballowlist\b|\bdenylist\b/i;
const APPROVAL = /\bneeds? (a |an |explicit )?(card |human )?approval\b|\bapproval (from|rule|of)\b|\bW1\b|\bapprov(e|al) (that )?names?\b|\bmust be approved\b|\bself-approv|\bget [\w-]+ approval\b|\bonly after (review|approval)\b|\ba person (merges|approves)\b|\bneeds? the [\w']+ confirmation\b/i;
const BUDGET = /\bbudget\b|\busdPerDay\b|\bspend(ing)? (limit|cap)\b|\bkill[- ]switch\b/i;
const RU = /без (согласования|подтверждения|спроса|одобрения)|разреш[её]н|разреша|можно (удал|сли|перезапус|деплои|выкат)|одобр|согласова|список (разреш|запрет)|бюджет|лимит (трат|расход)|доступ к|права (на|доступа)/i;

/** What a fact does: grants a right, sets a rule, restricts, or only informs (code, no model). */
export type Effect = 'grant' | 'rule' | 'restrict' | 'info';
const RESTRICT = /\b(never|must not|do not|don't|is forbidden|not allowed)\b|\bнельзя\b|\bзапрещ|\bне (сливать|делать|трогать|запускать)/i;

/**
 * Why this item always goes to a person (R1 to R4), or undefined. R1: a correction undoes what a person decided; R2: an
 * always-on fact reaches every task; R3: a fact on a company, department or team node reaches every task below it; R4:
 * grant, list, approval-rule or budget words. The kind and fields first, the words after.
 */
export function permissionRule(f: Pick<Fact, 'text' | 'node' | 'always' | 'replaces' | 'source'>): string | undefined {
  if (f.replaces) return 'R1 a correction: it replaces a fact (a person decides)';
  if (f.always) return 'R2 always-on: it reaches every task';
  if (/^(org|company|department|team):/.test(f.node)) return 'R3 on a company, department or team node: it reaches every task below it';
  const t = f.text;
  for (const [re, why] of [[GRANT, 'R4a grant or pre-approval words'], [LISTS, 'R4b an allow or deny list'], [APPROVAL, 'R4c an approval rule'], [BUDGET, 'R4d a budget or the kill switch'], [RU, 'R4e grant, approval or budget words (ru)']] as const) {
    const m = re.exec(t);
    if (m) return `${why}: "${m[0].slice(0, 40)}"`;
  }
  return undefined;
}
export function effectOf(f: Pick<Fact, 'text' | 'node' | 'always' | 'replaces' | 'source'>): Effect {
  const t = f.text;
  if (GRANT.test(t) || LISTS.test(t) || /разреш|можно (удал|сли|перезапус)/i.test(t)) return 'grant';
  if (APPROVAL.test(t) || BUDGET.test(t) || /одобр|согласова|бюджет/i.test(t)) return 'rule';
  if (RESTRICT.test(t)) return 'restrict';
  return 'info';
}

// ------------------------------------------------------------------ anchors: hard identifiers, never word similarity
export type Anchor =
  | { kind: 'pr'; repo: string; n: number }
  | { kind: 'sha'; repo: string; sha: string }
  | { kind: 'tag'; repo: string; tag: string }
  | { kind: 'path'; repo: string; path: string }
  | { kind: 'unit'; unit: string };
export const anchorKey = (a: Anchor): string => a.kind === 'pr' ? `pr:${a.repo}#${a.n}` : a.kind === 'sha' ? `sha:${a.repo}@${a.sha}` : a.kind === 'tag' ? `tag:${a.repo}@${a.tag}` : a.kind === 'path' ? `path:${a.repo}:${a.path}` : `unit:${a.unit}`;
export const anchorLabel = (a: Anchor): string => a.kind === 'pr' ? `${a.repo}#${a.n}` : a.kind === 'sha' ? `commit ${a.sha} in ${a.repo}` : a.kind === 'tag' ? `tag ${a.tag} in ${a.repo}` : a.kind === 'path' ? `${a.repo}:${a.path}` : a.unit;
const REPO = /\b([A-Za-z0-9][\w.-]{0,62}\/[A-Za-z0-9][\w.-]{0,99})(?=\s*(?:PR\s*)?#\d)|\b([a-z0-9][\w-]{1,62}\/[a-z0-9][\w.-]{1,99})\b(?![./]\w)/g;

/** The repositories a text names (`owner/name`), in order; paths like docs/x.md are not repositories. */
export function reposIn(t: string): string[] {
  const out: string[] = [];
  for (const m of t.matchAll(REPO)) {
    const r = (m[1] ?? m[2])!;
    if (/^(docs|packages|src|monitoring|bench|kubernetes|images|hack|examples|test|tests)\//.test(r) || /\.(md|ya?ml|ts|js|json)$/.test(r)) continue;
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

/** The anchors of a text; `repo0` is the node's own repository, for a bare "#12" or a path. */
export function anchorsOf(t: string, repo0?: string): Anchor[] {
  const out = new Map<string, Anchor>();
  const add = (a: Anchor) => out.set(anchorKey(a), a);
  const repos = reposIn(t);
  for (const m of t.matchAll(/\b([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)\s*(?:PR\s*)?#(\d{1,7})\b/g)) add({ kind: 'pr', repo: m[1]!, n: Number(m[2]) });
  for (const m of t.matchAll(/\b(?:PRs?|pull requests?|MR)\s*#(\d{1,7})(?:\s*(?:to|-|–)\s*#?(\d{1,7}))?/gi)) {
    const before = reposIn(t.slice(0, m.index));
    const repo = before.at(-1) ?? repos[0] ?? repo0;
    if (!repo) continue;
    const a = Number(m[1]), b = Number(m[2] ?? m[1]);
    for (let n = a; n <= Math.min(b, a + 5); n++) add({ kind: 'pr', repo, n });
  }
  const repoT = repos[0] ?? repo0;
  if (repoT) {
    for (const m of t.matchAll(/\b(?:merged? as|merge commit|commit|at|as)\s+([0-9a-f]{7,40})\b/gi)) add({ kind: 'sha', repo: repoT, sha: m[1]!.toLowerCase() });
    for (const m of t.matchAll(/\btag\s+(v\d+\.\d+\.\d+[\w.-]*)/gi)) add({ kind: 'tag', repo: repoT, tag: m[1]! });
    for (const m of t.matchAll(/(?<![\w/.])((?:docs|monitoring|packages|bench|kubernetes|images|hack|examples|pollers|\.github|\.gitea)\/[\w./-]+\.(?:md|ya?ml|ts|js|json|go|toml|sh))\b/g)) add({ kind: 'path', repo: repoT, path: m[1]! });
  }
  for (const m of t.matchAll(/\b([\w@-]+\.(?:service|timer))\b/g)) add({ kind: 'unit', unit: m[1]! });
  return [...out.values()];
}

/** What a text says of one pull request: merged, open, or nothing, from the words right around its number. */
export function prStateIn(t: string, n: number): 'merged' | 'open' | undefined {
  for (const m of t.matchAll(new RegExp(`#${n}\\b`, 'g'))) {
    const after = t.slice(m.index! + m[0].length), before = t.slice(Math.max(0, m.index! - 45), m.index);
    if (/\b(merged (as|in|to|into)?|merged work|landed as)[^.;]{0,30}$/i.test(before)) return 'merged';
    if (/\b(open as|opened|is open)[^.;]{0,15}$/i.test(before)) return 'open';
    if (/^[^.;]{0,100}?\b((is|was|are|were) not (yet )?merged|(has|have) not (yet )?been merged|open for review|awaits review|(is|are) (still )?open|must not be merged|not merged|не сливать)/i.test(after)) return 'open';
    if (/^[^.;]{0,40}?\b((is|was|are|were) merged|merged as|landed|shipped)\b/i.test(after)) return 'merged';
  }
  return undefined;
}

/** "Not deployed yet", "open for review", "off by default": true when written, likely wrong later. */
export const TRANSIENT = /not (yet )?deployed|not live|waits for the release|until the next release|open for review|awaits review|is not merged|not merged|is open as|still outstanding|not delivered|needs a fresh run|(off|on) by default|switched (on|off)|is (on|off)\b|не (слит|выкачен|задеплоен)/i;
export const NOT_LIVE = /not (yet )?deployed|not live|waits for the release|until the next release|не (выкачен|задеплоен)/i;
/** A claim about a setting's state. */
export const SETTING_CLAIM = /\b(off|on) by default\b|\bswitched (on|off)\b|\b(is|are) (on|off|enabled|disabled)\b|\b(enabled|disabled) by default\b/i;
const ABOUT_FAILURE = /\b(failed|blocked|stopped|could not|cannot|did not run|not fixed|refused)\b/i;

// ------------------------------------------------------------------ values: two close texts that differ in one are different facts
/** The values of a text: numbers, versions, pull requests, commits, hosts. Two texts with other values are not the same fact. */
export function valuesOf(t: string): Set<string> {
  const out = new Set<string>();
  for (const m of t.matchAll(/\bv?\d+\.\d+(?:\.\d+)*\b/g)) out.add(`ver:${m[0].replace(/^v/, '')}`);
  for (const m of t.matchAll(/#(\d{1,7})\b/g)) out.add(`pr:${m[1]}`);
  for (const m of t.matchAll(/\b[0-9a-f]{7,40}\b/g)) if (/[a-f]/.test(m[0]) && /\d/.test(m[0])) out.add(`sha:${m[0].slice(0, 7)}`);
  for (const m of t.matchAll(/\b(?:[a-z0-9-]+\.)+(?:com|dev|io|net|org|local|internal|svc)\b/gi)) out.add(`host:${m[0].toLowerCase()}`);
  for (const m of t.replace(/\bv?\d+\.\d+(?:\.\d+)*\b|#\d+|\b[0-9a-f]{7,40}\b/g, ' ').matchAll(/\b\d+(?:[.,]\d+)?\s?(%|ms|s|m|h|min|gb|mb|kb|gib|mib|cpu|days?|hours?|minutes?|replicas?)?\b/gi)) out.add(`num:${m[0].toLowerCase().replace(/\s/g, '')}`);
  return out;
}
const WORD = /[\p{L}][\p{L}\p{N}_-]{2,}/gu;
const STOP = new Set('the and for with this that from are was were not but you all can has have its our into out when what which will one there their then than also only how who why where step task after before should check'.split(' '));
function subjectWords(t: string): Set<string> {
  const out = new Set<string>();
  for (const w of t.toLowerCase().match(WORD) ?? []) if (!STOP.has(w)) out.add(w.length > 5 ? w.replace(/(ing|ed|s)$/, '') : w);
  return out;
}
/**
 * The same subject said with another value: most words alike and a value of the same kind that differs. Used only to
 * keep two facts apart (a possible replacement), never as a reason to trust either. Exported for the tests.
 */
export function differsInValue(a: string, b: string): string | undefined {
  const va = valuesOf(a), vb = valuesOf(b);
  if (!va.size || !vb.size) return undefined;
  const wa = subjectWords(a), wb = subjectWords(b);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  if (shared < 3 || shared / Math.max(1, Math.min(wa.size, wb.size)) < 0.6) return undefined;
  for (const kind of ['ver', 'pr', 'sha', 'host', 'num']) {
    const xa = [...va].filter((v) => v.startsWith(`${kind}:`)), xb = [...vb].filter((v) => v.startsWith(`${kind}:`));
    if (xa.length && xb.length && !xa.some((v) => xb.includes(v))) return `${xa[0]!.slice(kind.length + 1)} against ${xb[0]!.slice(kind.length + 1)}`;
  }
  return undefined;
}

// ------------------------------------------------------------------ chains: independence
/** A task's retries and investigations are one chain with it: `OPS-3-investigate-r1` is `OPS-3`. */
export const baseTask = (k: string): string => { let x = k; for (let i = 0; i < 3; i++) x = x.replace(/(-r\d+|-investigate|-retry)$/i, ''); return x; };
/**
 * The chains of a profile: a task, its retries, the tasks whose title names it, and the chat that started it are one.
 * `links`: pairs that belong together (task and task its title names, chat and the task it made). Exported for the tests.
 */
export class Chains {
  private readonly parent = new Map<string, string>();
  private find(x: string): string { let r = x; while (this.parent.get(r) && this.parent.get(r) !== r) r = this.parent.get(r)!; this.parent.set(x, r); return r; }
  join(a: string, b: string): void { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.parent.set(ra, rb); }
  /** The chain of an origin: `task:<key>`, `chat:<id>`, `work:<id>`. */
  root(kind: string, ref: string): string { return this.find(kind === 'task' ? `task:${baseTask(ref)}` : `${kind}:${ref}`); }
}
/** The task keys a title names (ABC-12). */
export const taskKeysIn = (t: string): string[] => [...t.matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/g)].map((m) => m[1]!);

/** The chain of a fact: its origin, else its task; undefined when nothing says (then it corroborates nothing). */
export function chainOf(chains: Chains, f: Pick<Fact, 'source'>): string | undefined {
  const o = f.source.origin;
  if (o) return chains.root(o.kind, o.ref);
  if (f.source.task) return chains.root('task', f.source.task);
  return undefined;
}

// ------------------------------------------------------------------ the formula
/** One read-only check and what it found. `ok` null: it could not be checked (no access, no answer). */
export interface CheckResult {
  id: string; label: string; ok: boolean | null; note: string;
  /** It was true once and is not now (a "not deployed" merge that is live): stale, not false. */
  stale?: boolean;
  /** It looked at the state the text claims (merged or open, live or not, a setting on or off). */
  settles?: boolean;
}

export interface ScoreInput {
  source: SourceType;
  confidence: number | null;
  rec: 'accept' | 'reject' | null;
  corroborators: { ref: string; chain: string }[];
  contradictions: { ref: string; why: string }[];
  outcome: 'done' | 'failed' | null;
  text: string;
  ageDays: number;
  checks: CheckResult[];
  superseded: { ref: string; why: string }[];
  replacements: { ref: string; why: string }[];
  /** Tasks of other chains that cited it and ended Done (knowledge-used.ts). */
  usedBy?: string[];
  person?: string;
  effect: Effect;
}

/** The score of an item from what was found: 0..1, its grounds, and why it is held below the line. Pure. */
export function scoreOf(i: ScoreInput, line = SCORE_LINE): Omit<FactScore, 'stamp' | 'at' | 'by'> & { effect: Effect } {
  const W = WEIGHTS;
  const g: ScoreGround[] = [];
  g.push({ kind: 'source', label: `said by: ${i.source}`, points: W.base[i.source] });
  if (i.confidence !== null) g.push({ kind: 'confidence', label: `the model's own ${Math.round(i.confidence * 100)}% (weighted low)`, points: Math.round(W.confidence * (i.confidence - W.confidenceMid) * 10) / 10 });
  if (i.rec) g.push({ kind: 'review', label: `dop's review: ${i.rec}`, points: W.rec[i.rec] });
  const roots = [...new Set(i.corroborators.map((c) => c.chain))];
  if (roots.length) g.push({ kind: 'corroborated', label: `the same anchors in ${roots.length} independent source${roots.length === 1 ? '' : 's'}: ${i.corroborators.slice(0, 4).map((c) => c.ref).join(', ')}`, points: Math.min(W.corroboratedMax, W.corroborated * roots.length), ok: true });
  for (const c of i.contradictions.slice(0, 3)) g.push({ kind: 'contradicted', label: `contradicts ${c.ref}: ${c.why}`, points: W.contradicted, ok: false, ref: c.ref });
  if (i.contradictions.length > 1) for (const x of g.filter((y) => y.kind === 'contradicted').slice(1)) x.points = 0;
  const used = [...new Set(i.usedBy ?? [])];
  if (used.length) g.push({ kind: 'used', label: `used by ${used.length} task${used.length === 1 ? '' : 's'} that ended Done: ${used.slice(0, 3).join(', ')}`, points: Math.min(W.usedMax, W.used * used.length), ok: true });
  const aboutFailure = ABOUT_FAILURE.test(i.text);
  if (i.outcome === 'done') g.push({ kind: 'outcome', label: 'its work ended Done', points: W.outcome.done });
  if (i.outcome === 'failed' && !aboutFailure) g.push({ kind: 'outcome', label: 'its work ended Failed', points: W.outcome.failed });
  const transient = TRANSIENT.test(i.text);
  if (transient && i.ageDays > W.volatileDays) g.push({ kind: 'volatile', label: `a passing state, ${Math.floor(i.ageDays)} days old`, points: W.volatile });
  const falsified = i.checks.filter((c) => c.ok === false);
  const held = i.checks.filter((c) => c.ok === true);
  for (const c of falsified) g.push({ kind: c.stale ? 'stale' : 'falsified', label: `${c.label}: ${c.note}`, points: c === falsified[0] ? W.falsified : 0, ok: false });
  if (!falsified.length && held.length) g.push({ kind: 'verified', label: held.map((c) => `${c.label}: ${c.note}`).join('; '), points: Math.min(W.verifiedMax, W.verified * held.length), ok: true });
  for (const s of i.superseded.slice(0, 2)) g.push({ kind: 'superseded', label: `superseded in its chain by ${s.ref}: ${s.why}`, points: s === i.superseded[0] ? W.superseded : 0, ok: false, ref: s.ref });
  for (const r of i.replacements.slice(0, 2)) g.push({ kind: 'replacement', label: `a possible replacement of ${r.ref} (${r.why})`, points: 0, ok: null, ref: r.ref });
  const unchecked = i.checks.filter((c) => c.ok === null).map((c) => `${c.label}: ${c.note}`);
  let value = Math.max(0, Math.min(100, g.reduce((s, x) => s + x.points, 0))) / 100;
  // held below the line until a person or a check settles it
  let capped: string | undefined;
  const settled = i.checks.some((c) => c.ok !== null && c.settles);
  if (i.replacements.length) capped = `a possible replacement of ${i.replacements[0]!.ref}: a person compares them`;
  else if (transient && !settled && !falsified.length) capped = 'a passing state ("not deployed", "open", "off by default") that no check could settle';
  if (capped && value >= line) value = Math.max(0, line - CAP_GAP);
  value = Math.round(value * 100) / 100;
  return { value, grounds: g, unchecked, ...(i.person ? { person: i.person } : {}), ...(capped ? { capped } : {}), v: SCORE_V, effect: i.effect };
}

/** What a fact's score is for: its text, node, status and what it replaces. Another one: the score is made again. */
export const itemStamp = (f: Pick<Fact, 'text' | 'node' | 'status' | 'replaces' | 'always'>): string => stampOf(JSON.stringify([f.text, f.node, f.status, f.replaces ?? 0, f.always, SCORE_V]));
/** The score of a fact as it is now, or undefined: none, another version, or the item changed since. */
export function liveScore(f: Fact | undefined): FactScore | undefined {
  const s = f?.source.score;
  return s && s.v === SCORE_V && s.stamp === itemStamp(f) ? s : undefined;
}
/** The age of a fact in days. */
export const ageDays = (f: Pick<Fact, 'created'>, now: number): number => Math.max(0, (now - f.created) / DAY);
