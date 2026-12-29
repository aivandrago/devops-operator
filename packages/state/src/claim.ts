/**
 * A fact as a claim (SPEC §5.6.22): who said it, what it rests on, when it was true. The three answers are kept inside
 * the fact's `source` (JSON), so no table or schema version changes and every store and every undo carries them.
 *
 * - `claimOf` reads any fact as a claim: one written before claims has its answers read out of the fields it has
 *   (source.by, source.evidence, expires). Nothing is rewritten for that.
 * - Code checks a ground, never a model: a quote is in the document word for word or it is not, a fact stands or it does
 *   not. `settle` turns the last checks into a doubt, or takes the check's own doubt back. It never confirms or retires.
 */
import type { Fact, FactHistory, FactSource, KnowledgeError } from './knowledge.js';

/** What a claim rests on. `ok` and `at`: the last check by code; a ground without `ok` cannot be checked by code. */
export type Ground =
  /** The words of an imported document. `commit`: where they were last found; `sha`: the file's blob then. */
  | { kind: 'doc'; service: string; repo: string; path: string; commit: string; sha: string; quote?: string; ok: boolean; at: number; why?: string }
  /** The words of a source of the node (knowledge-sources.ts); checked when the source is read again. */
  | { kind: 'source'; source: string; quote: string; ok: boolean; at: number; why?: string }
  /** Another fact: it has to be confirmed and not over. */
  | { kind: 'fact'; fact: number; ok: boolean; at: number; why?: string }
  /** What a system answered to a recheck, and when. It is a record of that moment, so it is not checked again. */
  | { kind: 'system'; by: string; quote: string; at: number }
  /** Kept as text: the step of a task, a link, evidence from before claims. */
  | { kind: 'text'; text: string };

export interface Claim {
  /** Who said it, when that is a person: apart from who or what wrote it down (source.by). */
  said?: string;
  basis?: Ground[];
  /** Days (YYYY-MM-DD, UTC): true from the first, until the day before the second. A planned end is the fact's `expires`. */
  from?: string;
  to?: string;
  /** It was never true: it is out of the past as well. */
  wrong?: boolean;
  /** No ground that code can check holds: still found, marked, and a person decides. */
  doubt?: { at: number; why: string };
  /** The last time a person said it is still true. */
  sure?: { at: number; by: string };
}

export const MAX_BASIS = 10;
export const QUOTE_MAX = 500;

/** The day of a time, UTC. */
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const isDay = (s: string): boolean => /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && dayOf(Date.parse(`${s}T00:00:00Z`)) === s;
/** What a quote and a document are compared by: letters only, without white space, case and Markdown emphasis. */
export const squeeze = (t: string): string => t.normalize('NFC').toLowerCase().replace(/[\s*_`]+/g, '');
/** A quote long enough to say something: 8 characters without white space. */
export const quoteLongEnough = (q: string): boolean => squeeze(q).length >= 8;

/** Any fact as a claim. What was written before claims is read out of its fields; what cannot be checked stays as text. */
export function claimOf(f: Pick<Fact, 'source' | 'expires'>): Claim & { basis: Ground[] } {
  const s = f.source;
  const c = s.claim ?? {};
  const to = c.to ?? (f.expires !== undefined ? dayOf(f.expires) : undefined);
  const said = c.said ?? saidBy(s);
  return { ...c, ...(said ? { said } : {}), basis: c.basis ?? groundsOf(s), ...(to ? { to } : {}) };
}
/** The person behind a fact: a learn step, an agent, a template or a document is not one. */
function saidBy(s: FactSource): string | undefined {
  if (s.kind === 'person' || s.kind === 'chat') return s.by;
  return s.kind === 'import' && s.imported && (s.imported.kind === 'person' || s.imported.kind === 'chat') ? s.imported.by : undefined;
}
function groundsOf(s: FactSource): Ground[] {
  const ev = s.evidence ?? [];
  const src = /^src:(\S+)$/.exec(s.note ?? '')?.[1];
  // a source's fact keeps [link, quote]: the daily read of the source has checked the quote so far
  if (src && ev[1]) return [{ kind: 'source', source: src, quote: ev[1], ok: true, at: 0 }];
  return ev.slice(0, MAX_BASIS).map((text) => ({ kind: 'text', text }));
}

/** The checks as a doubt: in doubt when it has grounds code can check and none holds. The same claim when nothing changes. */
export function settle(c: Claim, now: number): Claim {
  const checked = (c.basis ?? []).filter((g): g is Extract<Ground, { ok: boolean }> => 'ok' in g);
  const { doubt, ...rest } = c;
  if (!checked.length || checked.some((g) => g.ok)) return doubt ? rest : c;
  const why = [...new Set(checked.map((g) => g.why ?? 'its ground does not hold'))].join('; ').slice(0, 300);
  return doubt?.why === why ? c : { ...rest, doubt: { at: doubt?.at ?? now, why } };
}

/** Was it held true on this day? Needs the history for a retired fact: a proposal that was turned down never was. */
export function trueOn(f: Fact, day: string, history: () => FactHistory[]): boolean {
  const c = f.source.claim ?? {};
  if (c.wrong || f.status === 'proposed') return false;
  if ((c.from ?? dayOf(f.created)) > day) return false;
  if (c.to !== undefined && day >= c.to) return false;
  if (f.expires !== undefined && Date.parse(`${day}T00:00:00Z`) >= f.expires) return false;
  if (f.status !== 'retired') return true;
  const hist = history();
  if (!hist.some((h) => h.status === 'confirmed')) return false;
  const end = [...hist].reverse().find((h) => h.status === 'retired');
  return c.to !== undefined || day < dayOf(end?.at ?? f.updated);
}

/** The claim of a fact that another one took over: it ends on the day the new one begins (today when that is not said). */
export function endedBy(f: Fact, next: Claim | undefined, now: number): Claim | undefined {
  const c = f.source.claim ?? {};
  const from = next?.from;
  if (!from || from > dayOf(now) || from < (c.from ?? '') || (c.to !== undefined && c.to <= from)) return f.source.claim;
  return { ...c, to: from };
}

const cut = (t: string, n = 160) => (t.length > n ? `${t.slice(0, n)}…` : t);
/** One ground in words. */
export function groundText(g: Ground): string {
  const gone = 'ok' in g && !g.ok ? ` (${g.why ?? 'does not hold'})` : '';
  switch (g.kind) {
    case 'doc': return `${g.repo.replace(/^[a-z]+:/, '')} ${g.path} at ${g.commit.slice(0, 12)}${g.quote ? `: "${cut(g.quote)}"` : ''}${gone}`;
    case 'source': return `source ${g.source}: "${cut(g.quote)}"${gone}`;
    case 'fact': return `F${g.fact}${gone}`;
    case 'system': return `${g.by} on ${dayOf(g.at)}: "${cut(g.quote)}"`;
    case 'text': return cut(g.text);
  }
}
/** The answers that were given, in one line for a model or a reader; empty when there is nothing to add to the text. */
export function aboutClaim(f: Fact): string {
  const c = f.source.claim;
  if (!c) return '';
  return [c.said ? `said by ${c.said}` : '', c.from ? `true from ${c.from}` : '', c.to ? `until ${c.to}` : '',
    c.basis?.length ? `rests on ${c.basis.slice(0, 3).map(groundText).join('; ')}` : '', c.doubt ? `IN DOUBT: ${c.doubt.why}` : ''].filter(Boolean).join('; ');
}

/** Days and a name as a person, an agent or a file gave them; `fail` makes the error of the caller. */
export function readClaim(i: { said?: unknown; from?: unknown; to?: unknown }, fail: (m: string) => KnowledgeError): Pick<Claim, 'said' | 'from' | 'to'> {
  const text = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  const said = text(i.said), from = text(i.from), to = text(i.to);
  if (said.length > 120) throw fail('who said it: a name of at most 120 characters');
  for (const d of [from, to]) if (d && !isDay(d)) throw fail(`"${d.slice(0, 40)}" is not a day: write it as 2026-12-31`);
  if (from && to && from >= to) throw fail('it ends after the day it begins');
  return { ...(said ? { said } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) };
}
export const dayStart = (day: string): number => Date.parse(`${day}T00:00:00Z`);
