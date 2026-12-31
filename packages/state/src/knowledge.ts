/**
 * The knowledge store of one profile (SPEC §5.6): facts and document chunks, each on exactly one node of the knowledge
 * tree, with a full-text index (BM25). The tables live in the profile's own store, so
 * knowledge never crosses profiles; every query also filters by the workspace.
 *
 * Search is behind `KnowledgeIndex`, so a vector index (local embeddings) can be added later next to the text index
 * without changing its callers.
 */
import { sha256 } from './hash.js';
import { endedBy, trueOn, type Claim } from './claim.js';

export type FactStatus = 'proposed' | 'confirmed' | 'retired';
/** What a fact is about, when the person who wrote it said so: a rule, where things live, a contact, how to do something. */
export const FACT_TOPICS = ['rule', 'where', 'contact', 'howto'] as const;
export type FactTopic = (typeof FACT_TOPICS)[number];

/** Who or what a fact came from. Never a secret: the text is redacted before it gets here. */
export interface FactSource {
  kind: 'person' | 'chat' | 'agent' | 'import' | 'learned';
  by: string;
  task?: string;
  step?: string;
  note?: string;
  /** What it is about (Quick add's chips); kept with the source, so no column is needed. */
  topic?: FactTopic;
  /** Learned facts (SPEC §5.6.5): how sure the learn step was (0–1), what showed it, and the work it came from. */
  confidence?: number;
  evidence?: string[];
  origin?: LearnedOrigin;
  /** Who said it, what it rests on, when it was true (SPEC §5.6.22). Read it with `claimOf`: older facts have none. */
  claim?: Claim;
  /** Facts merged into this one (SPEC §5.6.6): their text and provenance. */
  merged?: { ref: string; text: string; source: FactSource }[];
  /** Learned facts: what sort of knowledge it is. */
  learnedKind?: 'howto' | 'pitfall' | 'command' | 'where' | 'rule';
  /** Why a learned fact waits for a person (low confidence, it contradicts F12). */
  why?: string;
  /**
   * A fact a knowledge import brought in (docs/knowledge-export.md): the batch, the profile and fact it came from, and
   * what the file said of it (who wrote and confirmed it, when), so a later export gives them back.
   */
  imported?: { batch: string; from: string; ref: string; kind: FactSource['kind']; by: string; note?: string; status: FactStatus; confirmedBy?: string; confirmedAt?: number; created?: number; updated?: number; checked?: { at: number; by: string } };
  /**
   * The knowledge worker's score (SPEC §5.22.8): kept in the source JSON, so no table or schema version changes. Written
   * only by core (setScore), for the item as it read when scored (`stamp`): a changed item is scored again.
   */
  score?: FactScore;
}

/** One ground of a score: what was looked at, what it gave (points out of 100), and whether a check held. */
export interface ScoreGround { kind: string; label: string; points: number; ok?: boolean | null; ref?: string }
/** A knowledge item's score, 0 to 1, with its grounds (knowledge-score.ts in core makes it; the formula's version is `v`). */
export interface FactScore {
  value: number;
  grounds: ScoreGround[];
  /** What could not be checked (no access, no answer): never read as "fine". */
  unchecked: string[];
  /** A permission or pre-approval kind (decided by code): it always goes to a person, whatever the value. */
  person?: string;
  /** The score is held below the line until a person looks (a staleness claim nothing could check, a possible replacement). */
  capped?: string;
  stamp: string;
  v: number;
  at: number;
  by: string;
}

/** The state of a review item kept by a combine (SPEC §5.6.6), so that it can be undone. */
export interface ItemSnap {
  ref: string;
  status: string;
  text?: string;
  /** A fact's node; a learned item's node (or an edge's start), kept since edges move when their node is merged. */
  node?: string;
  /** A learned edge: the node it points to. */
  target?: string;
  source?: FactSource;
  decidedBy?: string;
  sources?: LearnedOrigin[];
  evidence?: string[];
  confidence?: number;
  version?: number;
  /** A learned item's title and the node it hangs under (kept by `snapshots`, restored by `restore`). */
  title?: string;
  parent?: string | null;
  why?: string | null;
}
/** A merge, a "keep one" or an archive of review items, by a person or a vacuum run. */
export interface Combine {
  id: number;
  run?: string;
  action: 'merge' | 'keep' | 'archive';
  keep?: string;
  items: string[];
  note?: string;
  before: ItemSnap[];
  after: ItemSnap[];
  at: number;
  by: string;
  undone?: number;
  undoneBy?: string;
}
/** Where a learned item came from: a task, a chat with tool use, an item of the work board, the inventory of a cluster agent (ref: the cluster), or a knowledge import (ref: its batch, I3). */
export interface LearnedOrigin { kind: 'task' | 'chat' | 'work' | 'cluster' | 'import'; ref: string; title: string; at: number }

export type LearnedStatus = 'accepted' | 'review' | 'rejected';
export type LearnedType = 'service' | 'host' | 'cluster' | 'runner' | 'team' | 'department';
/**
 * A node or an edge of the knowledge graph that the learn step found in finished work (SPEC §5.6.5). A node has its own
 * node id (`service:<name>`, `host:<name>`, `cluster:<name>`, `runner:<label>`, `org:<name>`); an edge links two node
 * ids with a relation ("calls", "runs-on", "cert-on", "ci-runner", …). Nothing here is ever a secret.
 */
export interface LearnedItem {
  id: number;
  workspace: string;
  kind: 'node' | 'edge';
  key: string;
  type: LearnedType | 'edge';
  name: string;
  title: string;
  /** The node id (a node), or the node an edge starts at. */
  node: string;
  /** An edge: the node it points to, and the relation. */
  target?: string;
  rel?: string;
  /** A node: where it hangs in the tree (a team or the company). */
  parent?: string;
  /** A service: its repositories (`owner/name` on a host). */
  repos?: { host: string; repo: string }[];
  status: LearnedStatus;
  confidence: number;
  why?: string;
  evidence: string[];
  /** Every piece of work it was learned from, the first one first (at most 10). */
  sources: LearnedOrigin[];
  version: number;
  created: number;
  updated: number;
  by: string;
  decidedBy?: string;
}
export interface LearnedHistory { at: number; by: string; action: string; version: number; data: Record<string, unknown> }
export type LearnedInput = Pick<LearnedItem, 'kind' | 'type' | 'name' | 'title' | 'node' | 'status' | 'confidence'> & Partial<Pick<LearnedItem, 'target' | 'rel' | 'parent' | 'repos' | 'why' | 'evidence'>> & { source: LearnedOrigin; by: string }

export interface Fact {
  id: number;
  workspace: string;
  /** The node it sits on: org:<name>, service:<name>, service:<name>/repo:<host>:<owner/name>, …/env:<env>, …/cloud:<provider>:<id>, task:<key>. */
  node: string;
  text: string;
  hash: string;
  status: FactStatus;
  /** Always given to every step under its node, not only when the search finds it. */
  always: boolean;
  source: FactSource;
  expires?: number;
  reads: number;
  lastRead?: number;
  created: number;
  updated: number;
  by: string;
  decidedBy?: string;
  /** The older fact this one replaces when it is confirmed. */
  replaces?: number;
}

export interface FactHistory { at: number; by: string; action: string; text: string; node: string; status: FactStatus }

export interface DocChunk {
  id: number;
  node: string;
  service: string;
  /** host:owner/name */
  repo: string;
  path: string;
  commit: string;
  /** The headings above it, joined with " > ". */
  heading: string;
  text: string;
  hash: string;
  tokens: number;
  ord: number;
  reads: number;
}

export interface RepoSync {
  service: string;
  repo: string;
  commit?: string;
  at: number;
  ok: boolean;
  files: number;
  chunks: number;
  skipped: { path: string; why: string }[];
  errors: string[];
}

/**
 * A link of a knowledge-base file (docs/knowledge-repos.md): a [[wiki link]] or a relative Markdown link, kept with the
 * file (put and dropped with its chunks, in one transaction), and the path it resolves to ('' while nothing does).
 */
export interface DocLink { service: string; repo: string; from: string; ord: number; target: string; kind: 'wiki' | 'md'; to: string }
/**
 * The service key of the files of a knowledge base that are labelled internal ends with this. Search, chunks and
 * getChunk leave such chunks out unless the caller passes `internal: true` (core decides who may: kb-access.ts).
 */
export const INTERNAL_KEY = '!internal';
export const isInternalKey = (service: string): boolean => service.endsWith(INTERNAL_KEY);

export interface KnowledgeHit {
  kind: 'fact' | 'chunk';
  id: number;
  node: string;
  text: string;
  heading?: string;
  repo?: string;
  path?: string;
  always?: boolean;
  /** Higher is better (the negated BM25 of FTS5). */
  score: number;
  tokens: number;
}

export interface KnowledgeQuery {
  text: string;
  /** Only items on these nodes. */
  nodes: string[];
  kinds?: ('fact' | 'chunk')[];
  limit: number;
  /** Chunks labelled internal too (a knowledge base's internal files); left out by default. */
  internal?: boolean;
  /** Facts held true on this day (YYYY-MM-DD), retired ones too, instead of those that count now. Documents have no past here. */
  asOf?: string;
}

/** Search over facts and chunks. The text index (FTS5 BM25) now; a vector index can implement the same later. */
export interface KnowledgeIndex {
  search(q: KnowledgeQuery): KnowledgeHit[];
}

/** About 4 characters a token: the estimate used for budgets everywhere in context assembly. */
export const tokensOf = (s: string): number => Math.ceil(s.length / 4);

/** Text for the duplicate check: lower case, one space. */
export const factHash = (text: string): string => sha256(text.toLowerCase().replace(/\s+/g, ' ').trim());

/**
 * The words of a search: lower case, no stop words, each once. Split where FTS5's tokenizer (unicode61) splits, so
 * `runbook_url` is two words, as it is two terms in the index (it was one quoted phrase before).
 */
export function searchWords(text: string, max = 32): string[] {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w)))].slice(0, max);
}
/** An FTS5 query from free text: its words, each quoted, any of them. Empty when it has none. */
export function ftsQuery(text: string, max = 32): string {
  return searchWords(text, max).map((w) => `"${w}"`).join(' OR ');
}
const STOP = new Set(['an', 'to', 'of', 'in', 'on', 'is', 'it', 'be', 'by', 'at', 'as', 'or', 'if', 'do', 'we', 'me', 'my', 'no', 'so', 'up', 'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'not', 'but', 'you', 'all', 'can', 'has', 'have', 'its', 'our', 'into', 'out', 'when', 'what', 'which', 'will', 'one', 'there', 'their', 'then', 'than', 'also', 'only', 'how', 'who', 'why', 'where', 'step', 'ticket', 'please']);

type Row = Record<string, unknown>;
const val = (x: unknown): unknown => (x === undefined ? null : (x as unknown));

/** A row of knowledge_facts as a Fact. */
export function factOf(r: Row): Fact {
  return {
    id: Number(r.id), workspace: String(r.workspace), node: String(r.node), text: String(r.text), hash: String(r.hash), status: r.status as FactStatus,
    always: !!r.always, source: JSON.parse(String(r.source)) as FactSource, ...(r.expires != null ? { expires: Number(r.expires) } : {}),
    reads: Number(r.reads), ...(r.last_read != null ? { lastRead: Number(r.last_read) } : {}), created: Number(r.created), updated: Number(r.updated),
    by: String(r.by), ...(r.decided_by != null ? { decidedBy: String(r.decided_by) } : {}), ...(r.replaces != null ? { replaces: Number(r.replaces) } : {}),
  };
}

/** A row of knowledge_learned as a LearnedItem. */
export function learnedOf(r: Row): LearnedItem {
  const attrs = JSON.parse(String(r.attrs)) as { repos?: LearnedItem['repos']; evidence?: string[] };
  return {
    id: Number(r.id), workspace: String(r.workspace), kind: r.kind as 'node' | 'edge', key: String(r.key), type: r.type as LearnedItem['type'], name: String(r.name), title: String(r.title),
    node: String(r.node), ...(r.target != null ? { target: String(r.target) } : {}), ...(r.rel != null ? { rel: String(r.rel) } : {}), ...(r.parent != null ? { parent: String(r.parent) } : {}),
    ...(attrs.repos?.length ? { repos: attrs.repos } : {}), status: r.status as LearnedStatus, confidence: Number(r.confidence), ...(r.why != null ? { why: String(r.why) } : {}),
    evidence: attrs.evidence ?? [], sources: JSON.parse(String(r.sources)) as LearnedOrigin[], version: Number(r.version), created: Number(r.created), updated: Number(r.updated),
    by: String(r.by), ...(r.decided_by != null ? { decidedBy: String(r.decided_by) } : {}),
  };
}

export class KnowledgeError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 429 | 502, message: string) { super(message); this.name = 'KnowledgeError'; }
}

/** Facts that share less than this of their words with a new one are not shown as close to it (0 to 1). */
export const CLOSE_WORDS = 0.25;

/** The knowledge of a profile; its rows are the store's (record-knowledge.ts). */
export abstract class KnowledgeStore implements KnowledgeIndex {
  constructor(readonly workspace: string) {}

  /** The key that makes one node or one edge one row, however often it is learned. */
  static learnedKey(i: { kind: 'node' | 'edge'; node: string; rel?: string; target?: string }): string {
    return i.kind === 'node' ? `node:${i.node}` : `edge:${i.node}|${(i.rel ?? '').toLowerCase()}|${i.target ?? ''}`;
  }

  /** A fact with the same text on the same node that is not retired (the exact duplicate check). */
  abstract duplicateOf(node: string, text: string): Fact | undefined;
  /**
   * Add a fact. People's facts are confirmed at once, agents' are proposed. An exact duplicate (same text, same node,
   * not retired) is refused with the one that is there.
   */
  abstract addFact(i: { node: string; text: string; status: 'proposed' | 'confirmed'; source: FactSource; always?: boolean; expires?: number; replaces?: number }): Fact;
  abstract getFact(id: number): Fact | undefined;
  abstract listFacts(o?: { nodes?: string[]; status?: FactStatus[]; limit?: number }): Fact[];
  /** A person changes a fact: its text, its node, whether it is always given, when it ends. History keeps the old text. */
  abstract updateFact(id: number, patch: { text?: string; node?: string; always?: boolean; expires?: number | null }, by: string): Fact;
  /** Confirm a proposed fact (it replaces the one it names), or retire any fact. Retired facts are kept, hidden. */
  abstract decideFact(id: number, to: 'confirmed' | 'retired', by: string): Fact;
  /**
   * The claim of a fact (SPEC §5.6.22), as `change` makes it of the one stored now. `updated` stays: a check is not an
   * edit. With `action` the fact's history says it.
   */
  abstract setClaim(id: number, change: (c: Claim) => Claim, by: string, action?: string): Fact;
  /** The knowledge worker's score of a fact (SPEC §5.22.8), or none: in the source JSON; `updated` and the history stay. */
  abstract setScore(id: number, score: FactScore | undefined): Fact;
  abstract history(id: number): FactHistory[];
  /** Confirmed facts close to this text on the same node (the possible duplicates of a proposal), best first. */
  abstract similar(node: string, text: string, limit?: number): { fact: Fact; score: number }[];
  /**
   * Confirmed facts in force on these nodes that share the most words with a new text (rare words weigh more), best
   * first, from CLOSE_WORDS on; 1 is the same words. For the writer to judge ("the same", "corrects it" or "new"):
   * nothing is decided by it. A store that cannot tell answers none.
   */
  abstract closeFacts(nodes: string[], text: string, limit?: number): { fact: Fact; score: number }[];
  /** Counted when an item goes into a prompt or an agent reads it. */
  abstract markRead(kind: 'fact' | 'chunk', ids: number[]): void;
  /** Confirmed, not expired, always-on facts of these nodes. */
  abstract alwaysOn(nodes: string[]): Fact[];
  /** The files imported from a repository of a service: path → blob sha (or content hash). */
  abstract files(service: string, repo: string): Map<string, { sha: string; chunks: number; bytes: number }>;
  /** Replace the chunks of one file. A chunk sits on the service's node, or on its own `node` (a team repository's memory, SPEC §5.20.4). */
  abstract putFile(f: { service: string; repo: string; path: string; sha: string; commit: string; bytes: number; chunks: { heading: string; text: string; node?: string }[]; links?: { target: string; kind: 'wiki' | 'md'; to: string }[] }): void;
  /** Move the files that did not change to the new commit (their chunks stay). */
  abstract touchFiles(service: string, repo: string, commit: string): void;
  abstract removeFile(service: string, repo: string, path: string): void;
  /** The links of one key's files of a repository: all, of one file (`from`), or to one file (`to`). */
  abstract links(o: { service: string; repo: string; from?: string; to?: string }): DocLink[];
  /** Where links resolve to now (a file came, went or moved): only the rows that change, in one transaction. */
  abstract relink(service: string, repo: string, changes: { from: string; ord: number; to: string }[]): void;
  /** Forget a repository of a service (it was removed from the Service, or the service is gone). */
  abstract dropRepo(service: string, repo: string): void;
  abstract setRepo(s: RepoSync): void;
  abstract repos(service?: string): RepoSync[];
  abstract chunks(o?: { service?: string; repo?: string; path?: string; limit?: number; offset?: number; internal?: boolean }): DocChunk[];
  abstract getChunk(id: number, o?: { internal?: boolean }): DocChunk | undefined;
  /** Counts per node: facts by status, chunks. */
  abstract counts(): Record<string, { confirmed: number; proposed: number; chunks: number }>;
  abstract getLearned(id: number): LearnedItem | undefined;
  abstract learnedByKey(key: string): LearnedItem | undefined;
  abstract listLearned(o?: { status?: LearnedStatus[]; kind?: 'node' | 'edge'; since?: number; limit?: number }): LearnedItem[];
  /**
   * Record a learned node or edge. New: a row with its status. Seen again: the source is added and the confidence is
   * the higher one; a row a person rejected stays rejected, and an accepted one stays accepted (no new version).
   */
  abstract upsertLearned(i: LearnedInput): { item: LearnedItem; created: boolean };
  /** A person accepts, rejects or changes a learned item (its title, or where it hangs); each is a new version. */
  abstract decideLearned(id: number, by: string, a: { to?: LearnedStatus; title?: string; parent?: string | null }): LearnedItem;
  abstract learnedHistory(id: number): LearnedHistory[];
  /** The draft dop made for a review item (`F12`, `L5`), or undefined. */
  abstract getDraft<T = unknown>(item: string): { draft: T; at: number } | undefined;
  abstract drafts<T = unknown>(): Map<string, { draft: T; at: number }>;
  abstract setDraft(item: string, draft: unknown): void;
  abstract dropDraft(item: string): void;
  /** A person said these two are not the same: they are never offered as duplicates again. */
  abstract markDistinct(a: string, b: string, by: string): void;
  abstract unmarkDistinct(a: string, b: string): void;
  /** `a|b` (sorted) of every pair said to be distinct. */
  abstract distinctPairs(): Set<string>;
  /**
   * Combine review items, in one transaction, kept with the state before and after (undo restores it):
   * - `merge`: `keep` stays (its text becomes `text` when given; a proposal is confirmed) and carries the provenance of the
   *   others, which are retired (facts) or rejected (learned items). `keep` may be a node of the tree that is not learned
   *   (`service:x`): the learned items that are the same are rejected. The facts on a merged learned node move with it
   *   to `keep`'s node (one with the same text there already is retired), so a node found by an import keeps its facts.
   * - `keep`: `keep` stays as it is (a proposal is confirmed), the others are set aside.
   * - `archive`: every item is set aside (`note` says why).
   * Facts and learned items are not mixed. A person's merge confirms; a vacuum run (`run`) never confirms a proposal.
   */
  abstract combine(o: { action: 'merge' | 'keep' | 'archive'; keep?: string; items: string[]; text?: string; by: string; run?: string; note?: string }): Combine;
  abstract getCombine(id: number): Combine | undefined;
  abstract listCombines(o?: { run?: string; since?: number; limit?: number }): Combine[];
  /** Undo a combine: every item it touched goes back to how it was, unless one was changed since (then nothing is). */
  abstract undoCombine(id: number, by: string): Combine;
  /**
   * The state of review items now (SPEC §5.6.9), for a decision that is not a combine (accept, reject) and its undo. A
   * learned item keeps its title and parent too (a draft may change them on accept). Missing refs are left out.
   */
  abstract snapshots(refs: string[]): ItemSnap[];
  /**
   * Put review items back as they were `before`, in one transaction, unless one of them is not as it was `after` (then
   * nothing is): the undo of an accept or a reject (SPEC §5.6.9). History says `why`.
   */
  abstract restore(before: ItemSnap[], after: ItemSnap[], by: string, why: string): void;
  abstract search(q: KnowledgeQuery): KnowledgeHit[];
}

/** A node id of the knowledge tree. */
export const NODE = /^(org:[a-z0-9-]{1,63}|(?:host|cluster|runner):[a-z0-9-]{1,63}|service:[a-z0-9-]{1,63}(\/(repo:(gitea|github|bitbucket):[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|env:[a-z0-9-]{1,63}|cloud:(aws|gcp|azure):[A-Za-z0-9_.:-]{1,100}))?|task:[^\s]{1,200})$/;
