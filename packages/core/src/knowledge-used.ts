/**
 * What the knowledge was used for (SPEC §5.6.2, §5.10.25): after a chat answer or an agent step, core reads the ids the
 * output cites (`[F12]`, `[D7]`, `[F12, D7]`) and keeps those that were really given to it or found by its
 * search_knowledge / read_doc: one audit row `knowledge.used` per answer or step. Code only, no model.
 *
 * The rows are a ranking signal: a fact or chunk cited by a task that ended Done ranks a little higher in the next
 * searches (`knowledgeBoost`), with its read count as a smaller second signal; bounded, so it re-orders close hits and
 * never lifts a poor match over a good one. `citedCounts` gives the same numbers to other code (the knowledge worker).
 */
import type { KnowledgeStore, StateStore } from '@devops-operator/state';

/** One `[...]` holding one or more ids: [F12], [D7], [F12, D7], [F12; F13]. */
const CITE = /\[((?:[FD]\d{1,12})(?:\s*[,;]\s*[FD]\d{1,12})*)\]/g;

/** The ids an output cites, in order of first mention; only those in `allowed` when it is given. */
export function citedRefs(text: string, allowed?: Iterable<string>): string[] {
  const ok = allowed ? new Set(allowed) : undefined;
  const out: string[] = [];
  for (const m of text.matchAll(CITE)) {
    for (const ref of m[1]!.split(/\s*[,;]\s*/)) if ((!ok || ok.has(ref)) && !out.includes(ref)) out.push(ref);
  }
  return out;
}

export interface KnowledgeUse {
  workspace: string;
  task?: string;
  actor: string;
  via: 'chat' | 'step';
  chat?: string;
  step?: string;
  /** The output: its citations are read. */
  text: string;
  /** Refs put into the prompt. */
  given: Iterable<string>;
  /** Refs its search_knowledge and read_doc returned. */
  searched: Iterable<string>;
}

/**
 * Write `knowledge.used` (cited: the refs the output names that were given or searched; nothing else counts). Nothing
 * is written when no knowledge was given or searched at all. Returns the cited refs.
 */
export function recordKnowledgeUsed(store: StateStore, u: KnowledgeUse): string[] {
  const given = [...new Set(u.given)].filter((r) => /^[FD]\d+$/.test(r));
  const searched = [...new Set(u.searched)].filter((r) => /^[FD]\d+$/.test(r) && !given.includes(r));
  if (!given.length && !searched.length) return [];
  const cited = citedRefs(u.text, [...given, ...searched]);
  store.audit({
    ...(u.task ? { task: u.task } : {}), actor: u.actor, kind: 'knowledge.used',
    data: { workspace: u.workspace, via: u.via, ...(u.chat ? { chat: u.chat } : {}), ...(u.step ? { step: u.step } : {}), cited, given: given.length, searched: searched.length },
  });
  return cited;
}

export interface CitedCount {
  /** Answers and steps that cited it. */
  cited: number;
  /** Distinct tasks that cited it and ended Done. */
  doneTasks: number;
}

/**
 * How often each fact and chunk was cited (`knowledge.used` rows), and by how many tasks that ended Done. Keyed by ref
 * (`F12`, `D7`). For the knowledge worker and the ranking below. `since`: only rows from then on.
 */
export function citedCounts(store: StateStore, o: { since?: number } = {}): Map<string, CitedCount> {
  const out = new Map<string, CitedCount>();
  const done = new Map<string, Set<string>>();
  const state = new Map<string, string | undefined>();
  for (const r of store.auditOf(['knowledge.used'], o.since !== undefined ? { sinceMs: o.since } : {})) {
    const cited = (r.data as { cited?: unknown }).cited;
    if (!Array.isArray(cited)) continue;
    const task = r.task ?? undefined;
    if (task && !state.has(task)) state.set(task, store.getTask(task)?.state);
    for (const ref of cited) {
      if (typeof ref !== 'string') continue;
      const c = out.get(ref) ?? { cited: 0, doneTasks: 0 };
      c.cited++;
      if (task && state.get(task) === 'Done') {
        const s = done.get(ref) ?? new Set<string>();
        s.add(task);
        done.set(ref, s);
        c.doneTasks = s.size;
      }
      out.set(ref, c);
    }
  }
  return out;
}

/** Each Done task that cited an item adds this much, up to BOOST_DONE_MAX. */
export const BOOST_PER_DONE = 0.05;
export const BOOST_DONE_MAX = 0.2;
/** Each read adds this much, up to BOOST_READS_MAX. */
export const BOOST_PER_READ = 0.005;
export const BOOST_READS_MAX = 0.05;

/** A search hit's ranking factor (1 = no boost, at most 1.25). */
export type KnowledgeBoost = (ref: string) => number;

/** The boost of the items cited by Done tasks, and a smaller one by their reads. Bounded; deterministic. */
export function knowledgeBoost(store: StateStore, know: Pick<KnowledgeStore, 'getFact' | 'getChunk'>): KnowledgeBoost {
  let counts: Map<string, CitedCount> | undefined;
  return (ref) => {
    counts ??= citedCounts(store);
    const n = /^([FD])(\d+)$/.exec(ref);
    if (!n) return 1;
    const id = Number(n[2]);
    let reads = 0;
    try { reads = (n[1] === 'F' ? know.getFact(id)?.reads : know.getChunk(id)?.reads) ?? 0; } catch { reads = 0; }
    const done = counts.get(ref)?.doneTasks ?? 0;
    return 1 + Math.min(BOOST_DONE_MAX, BOOST_PER_DONE * done) + Math.min(BOOST_READS_MAX, BOOST_PER_READ * reads);
  };
}

/** A score ranked with its boost: a higher score is better; a negative one is divided, so the boost still helps. */
export const boosted = (score: number, factor: number): number => (score >= 0 ? score * factor : score / factor);
