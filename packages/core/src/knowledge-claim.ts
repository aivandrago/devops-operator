/**
 * Claims (SPEC §5.6.22): a fact says who said it, what it rests on and when it was true, and code watches the grounds.
 *
 * - Given: a quote is looked up in the document it names, a fact it rests on has to stand. What does not hold is
 *   refused, so an agent cannot make up a source. Documents labelled internal are never quoted: a fact is read by more
 *   people than they are.
 * - Watched: `check` looks at the grounds of every fact again, at once when a knowledge base changed and every minute
 *   from the core loop. It reads a document only when its blob changed. A fact none of whose checkable grounds holds is
 *   in doubt: search and prompts still give it, marked; when the words are back the doubt goes by itself.
 * - Decided by a person: still true, no longer true (from a day), or never true. The check confirms and retires nothing.
 */
import { INTERNAL_KEY, KnowledgeError, MAX_BASIS, QUOTE_MAX, aboutClaim, claimOf, dayOf, dayStart, isDay, quoteLongEnough, readClaim, settle, squeeze, type Claim, type DocChunk, type Fact, type Ground, type KnowledgeStore, type StateStore } from '@devops-operator/state';
import { makeRedactor } from './redact.js';
import type { KbChange } from './knowledge-repos.js';

const EVERY_MS = 60_000;
const bad = (m: string) => new KnowledgeError(400, m);
const redact = makeRedactor();

/** The words of a file as they are stored, without its internal ones. */
function textOf(know: KnowledgeStore, d: { service: string; repo: string; path: string }): DocChunk[] {
  return know.chunks({ service: d.service, repo: d.repo, path: d.path, limit: 5000 });
}
const holds = (chunks: DocChunk[], quote: string): boolean => squeeze(chunks.map((c) => `${c.heading.split(' > ').at(-1) ?? ''}\n${c.text}`).join('\n')).includes(squeeze(quote))
  // a quote over the end of a chunk: the headings between are left out
  || squeeze(chunks.map((c) => c.text).join('\n')).includes(squeeze(quote));
const stands = (f: Fact | undefined, now: number): boolean => !!f && f.status === 'confirmed' && !(f.expires !== undefined && f.expires <= now);

/** A quote as it is kept, or why not. */
export function readQuote(v: unknown): string {
  const quote = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  if (!quoteLongEnough(quote)) throw bad('a document as the ground needs a quote from it, of a few words at least');
  if (quote.length > QUOTE_MAX) throw bad(`a quote is at most ${QUOTE_MAX} characters: take the sentence that says it`);
  if (redact(quote) !== quote) throw bad('that quote looks like it holds a secret');
  return quote;
}
/** The words of a document as a ground: the chunk they were read in, looked up in its whole file. */
export function docGround(know: KnowledgeStore, chunk: DocChunk | undefined, quoted: unknown, now: number): Ground {
  if (!chunk) throw bad('no such document (or it is internal: a fact is read by more people than it is)');
  const quote = readQuote(quoted);
  if (!holds(textOf(know, chunk), quote)) throw bad(`the quote is not in ${chunk.path} word for word`);
  return { kind: 'doc', service: chunk.service, repo: chunk.repo, path: chunk.path, commit: chunk.commit, sha: know.files(chunk.service, chunk.repo).get(chunk.path)?.sha ?? '', quote, ok: true, at: now };
}
/** Grounds as an agent, a person or the API gives them: `{ doc: "D12", quote }`, `{ fact: "F12" }` or `{ link }`. `may`: the nodes the giver reads. */
export function readBasis(know: KnowledgeStore, given: unknown, now: number, may?: (node: string) => boolean): Ground[] {
  if (given === undefined || given === null) return [];
  if (!Array.isArray(given) || given.length > MAX_BASIS) throw bad(`basis: a list of at most ${MAX_BASIS} grounds`);
  const idOf = (v: unknown, letter: string) => Number(new RegExp(`^${letter}?(\\d{1,12})$`, 'i').exec(String(v).trim())?.[1]);
  return given.map((g: { doc?: unknown; quote?: unknown; fact?: unknown; link?: unknown } | null): Ground => {
    if (g?.doc !== undefined) {
      const c = know.getChunk(idOf(g.doc, 'D') || 0);
      return docGround(know, c && (!may || may(c.node)) ? c : undefined, g.quote, now);
    }
    if (g?.fact !== undefined) {
      const f = know.getFact(idOf(g.fact, 'F') || 0);
      if (!f || !stands(f, now) || (may && !may(f.node))) throw bad(`${String(g.fact).slice(0, 20)} is not a confirmed fact that holds now`);
      return { kind: 'fact', fact: f.id, ok: true, at: now };
    }
    if (typeof g?.link === 'string') {
      let u: URL;
      try { u = new URL(g.link.trim()); } catch { throw bad('the link is not an address'); }
      if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.href.length > 1000 || redact(u.href) !== u.href) throw bad('a link is a plain http or https address, without a password or key in it');
      return { kind: 'text', text: u.href };
    }
    throw bad('a ground is a document with a quote, a fact or a link');
  });
}
/** The claim part of a new fact, and its planned end. Undefined when no answer was given. */
export function newClaim(know: KnowledgeStore, i: { said?: unknown; from?: unknown; to?: unknown; basis?: unknown }, now: number, may?: (node: string) => boolean): { claim?: Claim; expires?: number } {
  const { to, ...c } = readClaim(i, bad);
  if (c.said && redact(c.said) !== c.said) throw bad('that name looks like a secret');
  if (to && to <= dayOf(now)) throw bad('it was over already on that day: a new fact is true now or later');
  const basis = readBasis(know, i.basis, now, may);
  const claim: Claim = { ...c, ...(basis.length ? { basis } : {}) };
  return { ...(Object.keys(claim).length ? { claim } : {}), ...(to ? { expires: dayStart(to) } : {}) };
}

/** What stands beside a fact's text for a model: its doubt, or (`all`) every answer it has. */
export function claimNote(f: Fact | undefined, all = false): string {
  const c = f?.source.claim;
  if (!c) return '';
  const t = all ? aboutClaim(f) : c.doubt ? `IN DOUBT: ${c.doubt.why}` : '';
  return t ? ` {${t}}` : '';
}

export type ClaimAnswer = 'still' | 'ended' | 'never';

export class Claims {
  private last = 0;
  constructor(private readonly o: { know: KnowledgeStore; store: StateStore; workspace: string; now?: () => number; log?: (s: string) => void }) {}
  private get now(): number { return (this.o.now ?? Date.now)(); }

  /** Subscribe to a knowledge base's changes (KbSync.onChange). */
  readonly changed = (_c: KbChange): void => { this.check(); };
  /** From the core loop: once a minute. */
  tick(): void {
    if (this.now - this.last < EVERY_MS) return;
    this.last = this.now;
    this.check();
  }

  /** Look at every ground code can check. Cheap: a document is read only when its blob is another one. */
  check(): { looked: number; doubted: number[]; cleared: number[] } {
    const { know } = this.o;
    const now = this.now;
    const res = { looked: 0, doubted: [] as number[], cleared: [] as number[] };
    const files = new Map<string, ReturnType<KnowledgeStore['files']>>();
    const filesOf = (service: string, repo: string) => {
      const k = `${service}\n${repo}`;
      if (!files.has(k)) files.set(k, know.files(service, repo));
      return files.get(k)!;
    };
    const texts = new Map<string, DocChunk[]>();
    for (const f of know.listFacts({ status: ['confirmed', 'proposed'], limit: 100_000 })) {
      const c = f.source.claim;
      if (!c?.basis?.some((g) => g.kind === 'doc' || g.kind === 'fact')) continue;
      res.looked++;
      const basis = c.basis.map((g) => (g.kind === 'doc' ? this.doc(g, filesOf, texts, now) : g.kind === 'fact' ? this.fact(g, now) : g));
      const next = settle(basis.some((g, i) => g !== c.basis![i]) ? { ...c, basis } : c, now);
      if (next === c) continue;
      const flips = !!next.doubt !== !!c.doubt;
      try {
        know.setClaim(f.id, () => next, 'dop', flips ? (next.doubt ? `in doubt: ${next.doubt.why}` : 'no longer in doubt') : undefined);
      } catch (e) { this.o.log?.(`claim F${f.id}: ${(e as Error).message}`); continue; }
      if (!flips) continue;
      (next.doubt ? res.doubted : res.cleared).push(f.id);
      this.audit('dop', next.doubt ? 'knowledge.claim.doubt' : 'knowledge.claim.cleared', { id: f.id, node: f.node, ...(next.doubt ? { why: next.doubt.why } : {}) });
    }
    return res;
  }

  private doc(g: Extract<Ground, { kind: 'doc' }>, filesOf: (s: string, r: string) => ReturnType<KnowledgeStore['files']>, texts: Map<string, DocChunk[]>, now: number): Ground {
    const files = filesOf(g.service, g.repo);
    let path = g.path;
    const at = files.get(path);
    if (at && at.sha === g.sha && g.ok) return g;
    const lost = (why: string, keep = true): Ground => {
      const quote = keep ? g.quote : undefined;
      if (!g.ok && g.why === why && g.quote === quote) return g;
      const { quote: _q, ...rest } = g;
      return { ...rest, ...(quote ? { quote } : {}), ok: false, why, at: now };
    };
    if (!at) {
      // labelled internal since: its words are not shown to every reader of the fact any more
      if (filesOf(`${g.service}${INTERNAL_KEY}`, g.repo).has(path)) return lost(`${path} is labelled internal now`, false);
      const moved = g.sha ? [...files].find(([, x]) => x.sha === g.sha)?.[0] : undefined;
      if (!moved) return lost(`${path} is not there any more`);
      path = moved;
    }
    if (!g.quote) return lost(`${path} has to be quoted again`);
    const k = `${g.service}\n${g.repo}\n${path}`;
    if (!texts.has(k)) texts.set(k, textOf(this.o.know, { ...g, path }));
    const chunks = texts.get(k)!;
    if (!holds(chunks, g.quote)) return lost(`${path} does not say it any more`);
    const { why: _w, ...rest } = g;
    return { ...rest, path, commit: chunks[0]!.commit, sha: files.get(path)!.sha, ok: true, at: now };
  }
  private fact(g: Extract<Ground, { kind: 'fact' }>, now: number): Ground {
    const f = this.o.know.getFact(g.fact);
    const ok = stands(f, now);
    const why = ok ? undefined : `F${g.fact} ${!f ? 'is gone' : f.status === 'confirmed' ? 'is over' : `is ${f.status}`}`;
    if (ok === g.ok && why === g.why) return g;
    return { kind: 'fact', fact: g.fact, ok, at: now, ...(why ? { why } : {}) };
  }

  /** Facts in doubt, the oldest doubt first. */
  doubts(): Fact[] {
    return this.o.know.listFacts({ status: ['confirmed', 'proposed'], limit: 100_000 }).filter((f) => f.source.claim?.doubt)
      .sort((a, b) => a.source.claim!.doubt!.at - b.source.claim!.doubt!.at);
  }

  private audit(actor: string, kind: string, data: Record<string, unknown>): void { this.o.store.audit({ actor, kind, data: { workspace: this.o.workspace, ...data } }); }
}

/**
 * A person's answer about a fact. `still`: it holds, on their word; the grounds that no longer do are dropped, or the
 * next check would doubt it again. `ended`: it was true until `day` (today by default). `never`: it was wrong all along.
 */
export function answerClaim(know: KnowledgeStore, by: string, id: number, answer: ClaimAnswer, day: string | undefined, now: number): Fact {
  const f = know.getFact(id);
  if (!f) throw new KnowledgeError(404, `no fact F${id}`);
  if (f.status !== 'confirmed') throw new KnowledgeError(409, `F${id} is ${f.status}: only a confirmed fact is asked about`);
  if (answer === 'still') {
    return know.setClaim(id, () => {
      const { doubt: _d, basis: _b, ...c } = f.source.claim ?? {};
      const all = claimOf(f).basis;
      const basis = all.filter((g) => !('ok' in g) || g.ok);
      return { ...c, ...(f.source.claim?.basis || basis.length !== all.length ? { basis } : {}), sure: { at: now, by } };
    }, by, 'still true');
  }
  const end = day ?? dayOf(now);
  if (answer === 'ended') {
    if (!isDay(end) || end > dayOf(now)) throw bad('the day it stopped being true: today or earlier, as 2026-12-31');
    if (end < (f.source.claim?.from ?? '')) throw bad('it ends before the day it begins');
  }
  know.setClaim(id, (c) => (answer === 'never' ? { ...c, wrong: true } : { ...c, to: end }), by, answer === 'never' ? 'never true' : `true until ${end}`);
  return know.decideFact(id, 'retired', by);
}
