/**
 * Voice control through the Claude app (SPEC §5.3 b, docs/mcp.md "Use dop from the Claude app"): the helpers of the
 * spoken tools, kept apart from the API server so they can be tested on their own.
 *
 * - Two phases: a tool that changes something first answers what exactly will happen, with a confirmation id that
 *   lives two minutes; only `confirm` with that id, from the same person and the same connector grant, does it. An id
 *   is used once: a second confirm (a replay) is refused.
 * - Small spoken ids: "task 28" is the task whose key ends in 28, "step 2" the second step of its plan, "finding 5"
 *   finding 5. A task may also be named by words of its title; when two fit, the answer asks which one.
 * - Answers are short: the first sentence says it all.
 */
import { randomInt } from 'node:crypto';

/** How long a prepared action waits for its confirmation. */
export const CONFIRM_TTL_MS = 2 * 60_000;

export interface Prepared {
  /** The id to say back: four digits. */
  id: string;
  /** The person who prepared it, the connector grant it came through: only they confirm it. */
  person: string;
  grant: string;
  tool: string;
  /** What will happen, in one or two sentences, as it is read back. */
  summary: string;
  until: number;
  run: () => Promise<VoiceAnswer> | VoiceAnswer;
}

/** What a voice tool answers: `say` is read out; the rest is for Claude to look at. */
export interface VoiceAnswer {
  say: string;
  [k: string]: unknown;
}

export class ConfirmError extends Error {}

/** The actions that wait for their confirmation, in memory only: a restart drops them (say it again). */
export class Confirmations {
  private readonly open = new Map<string, Prepared>();
  constructor(private readonly now: () => number = Date.now) {}

  private sweep(): void {
    const t = this.now();
    for (const [k, p] of this.open) if (p.until <= t) this.open.delete(k);
  }

  prepare(p: Omit<Prepared, 'id' | 'until'>): Prepared {
    this.sweep();
    // one person keeps at most 10 open at once: an old one goes first
    const mine = [...this.open.values()].filter((x) => x.person === p.person).sort((a, b) => a.until - b.until);
    while (mine.length >= 10) this.open.delete(mine.shift()!.id);
    let id = '';
    for (let i = 0; i < 50 && (!id || this.open.has(id)); i++) id = String(randomInt(1000, 10_000));
    if (this.open.has(id)) throw new ConfirmError('too many actions wait for a confirmation; confirm or cancel one first');
    const out: Prepared = { ...p, id, until: this.now() + CONFIRM_TTL_MS };
    this.open.set(id, out);
    return out;
  }

  /** Take the action of this id for this person: it is gone afterwards, whatever happens next. */
  take(id: string, person: string, grant: string): Prepared {
    this.sweep();
    const k = String(id ?? '').replace(/\D/g, '');
    const p = this.open.get(k);
    if (!p) throw new ConfirmError(`there is nothing to confirm with ${k || 'that id'}: it was done, cancelled or older than two minutes. Ask again.`);
    if (p.person !== person || p.grant !== grant) throw new ConfirmError(`confirmation ${k} was not prepared by you here; it stays as it is`);
    this.open.delete(k);
    return p;
  }

  cancel(id: string, person: string): boolean {
    const k = String(id ?? '').replace(/\D/g, '');
    const p = this.open.get(k);
    if (!p || p.person !== person) return false;
    this.open.delete(k);
    return true;
  }

  pending(person: string): Prepared[] {
    this.sweep();
    return [...this.open.values()].filter((p) => p.person === person);
  }
}

/** Words of a title, for matching what a person said. */
const words = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter((w) => w.length > 1);

export type Match<T> = { one: T } | { many: T[] } | { none: true };

/**
 * A task by what a person said: its key ("PLAT-28"), its number ("28", "task 28"), or words of its title
 * ("the node group resize"). Several equally good: { many } (the answer asks which one).
 */
export function matchTask<T extends { key: string; title: string; updated?: number }>(tasks: T[], said: string): Match<T> {
  const s = String(said ?? '').trim();
  if (!s) return { none: true };
  const exact = tasks.find((t) => t.key.toLowerCase() === s.toLowerCase());
  if (exact) return { one: exact };
  const num = /^(?:task\s*|job\s*|number\s*|#)?(\d{1,9})$/i.exec(s)?.[1];
  if (num) {
    const hits = tasks.filter((t) => new RegExp(`(?:^|[^0-9])${num}$`).test(t.key));
    if (hits.length === 1) return { one: hits[0]! };
    if (hits.length > 1) return { many: hits.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0)).slice(0, 4) };
    return { none: true };
  }
  const want = words(s).filter((w) => !['task', 'the', 'job', 'one', 'about', 'for'].includes(w));
  if (!want.length) return { none: true };
  const scored = tasks.map((t) => {
    const have = new Set(words(`${t.title} ${t.key}`));
    const hit = want.filter((w) => have.has(w) || [...have].some((h) => h.length > 3 && (h.startsWith(w) || w.startsWith(h)))).length;
    return { t, score: hit / want.length };
  }).filter((x) => x.score >= 0.5).sort((a, b) => b.score - a.score || (b.t.updated ?? 0) - (a.t.updated ?? 0));
  if (!scored.length) return { none: true };
  const top = scored.filter((x) => x.score === scored[0]!.score);
  return top.length === 1 ? { one: top[0]!.t } : { many: top.slice(0, 4).map((x) => x.t) };
}

/** A step of a plan by what was said: "2", "step 2", "second" or its id ("apply"). */
export function matchStep<T extends { id: string }>(steps: T[], said: string | undefined): T | undefined {
  const s = String(said ?? '').trim().toLowerCase();
  if (!s) return undefined;
  const byId = steps.find((x) => x.id.toLowerCase() === s);
  if (byId) return byId;
  const ord = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
  const n = Number(/^(?:step\s*)?(\d{1,3})$/.exec(s)?.[1] ?? (ord.indexOf(s.replace(/^the\s+/, '').replace(/\s+step$/, '')) + 1));
  return Number.isInteger(n) && n >= 1 ? steps[n - 1] : undefined;
}

/** "PLAT-28" read out: "task 28"; another key as it is. */
export function spokenTask(key: string): string {
  const n = /(\d+)$/.exec(key)?.[1];
  return n ? `task ${n}` : key;
}

/** One line with up to `max` items and how many more: "A, B and C" / "A, B, C and 4 more". */
export function spokenList(items: string[], max = 3): string {
  if (!items.length) return '';
  const shown = items.slice(0, max);
  const more = items.length - shown.length;
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

/** "3 minutes", "2 hours", "5 days" since a moment. */
export function spokenAgo(at: number | null | undefined, now: number): string {
  if (!at) return 'a while';
  const m = Math.max(0, Math.round((now - at) / 60_000));
  if (m < 60) return `${m || 1} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'}`;
}
