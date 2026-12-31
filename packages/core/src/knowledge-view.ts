/**
 * The Knowledge page (SPEC §5.6): the tree with counts, a service's page (repositories and their docs import, facts,
 * chunks, the tasks that used them), the review queue of proposed facts, and "what would this task get". People write
 * facts here (confirmed at once); agents only propose. Everything is of this profile only.
 */
import { TO_FILL, type Agent, type Catalogue, type Intake, type Playbook, type Policy, type Workspace } from '@devops-operator/resources';
import { FACT_TOPICS, KnowledgeError, isDay, tokensOf, type Fact, type FactTopic, type ItemSnap, type KnowledgeStore, type LearnedOrigin, type StateStore } from '@devops-operator/state';
import { KnowledgeTree, assembleKnowledge, defaultNode, knowledgeBudget, knownNode, narrowAgent, recordTaskService, scopesOf, serviceNamedIn, serviceOf, serviceNode, signalsOf, suggestService, taskNode, taskService, taskText, type ServiceVia } from './knowledge.js';
import { answerClaim, claimNote, newClaim } from './knowledge-claim.js';
import { agentReadsInternal } from './knowledge-repos.js';
import { findingService } from './finding-actions.js';
import type { DocsSync } from './docs-sync.js';
import { makeRedactor } from './redact.js';
import type { StepContext } from './operator.js';
import { nodeView, type NodeQuery } from './knowledge-node.js';
import { KnowledgeTransfer } from './knowledge-transfer.js';
import { NodeArchiver, type ConfigPort } from './knowledge-node-archive.js';
import type { ModelPort } from './model.js';
import type { DocsDeps } from './knowledge-doc-import.js';

/** Every `[to fill: …]` part of a starter fact, in order. */
const BLANKS = new RegExp(TO_FILL.source, 'gi');
/** The hints of a starter fact's blanks ("who approves them, e.g. the platform lead"). */
export function blanksOf(text: string): string[] {
  return [...text.matchAll(BLANKS)].map((m) => m[0].replace(/^\[to fill\b:?\s*/i, '').replace(/\]$/, '').trim());
}

/** What dop already knows that may fill a blank: names from its own resources only, never a guess. */
export interface FillSuggestions { approvers: string[]; channels: string[]; trackers: string[]; tools: string[] }

/** The dashboard page of the work a learned item came from. */
export function originLink(o: LearnedOrigin): string {
  return o.kind === 'task' ? `#task/${encodeURIComponent(o.ref)}` : o.kind === 'chat' ? `#chat/${encodeURIComponent(o.ref)}` : o.kind === 'cluster' ? `#knowledge/node/cluster/${encodeURIComponent(o.ref)}?tab=status` : o.kind === 'import' ? '#knowledge/transfer' : '#inbox/work';
}

const ZERO = () => ({ calls: 0, instructions: 0, ticket: 0, knowledge: 0, tools: 0, history: 0, total: 0, over: 0 });

export class KnowledgeView {
  private readonly redact = makeRedactor();
  constructor(private readonly o: { store: StateStore; know: KnowledgeStore; catalogue: () => Catalogue; workspace: string; docs?: DocsSync; now?: () => number;
    /** A person's own documents are read with the learn step's model, inside its budget (knowledge-doc-import.ts). */
    model?: ModelPort; learn?: () => { blocked(): string | undefined; settings(): { model: string; usdPerItem: number; usdPerDay: number }; spentToday?(): number } | undefined;
    /** Whether Claude can sign in in this profile: the document import says so before it offers to read. */
    claude?: DocsDeps['claude'] }) {}

  tree(): KnowledgeTree { return new KnowledgeTree(this.o.catalogue(), this.o.workspace, this.o.know); }
  /** The docs import's record of each repository (Connections → Repositories: last read). */
  repoStates(): ReturnType<KnowledgeStore['repos']> { return this.o.know.repos(); }
  private xfer?: KnowledgeTransfer;
  /** Knowledge export and import of this profile (knowledge-transfer.ts). */
  transfer(): KnowledgeTransfer { return this.xfer ??= new KnowledgeTransfer({ store: this.o.store, know: this.o.know, workspace: this.o.workspace, tree: () => this.tree(), ...(this.o.now ? { now: this.o.now } : {}), ...(this.o.model ? { model: this.o.model } : {}), ...(this.o.learn ? { learn: this.o.learn } : {}), ...(this.o.claude ? { claude: this.o.claude } : {}) }); }
  private get now(): number { return (this.o.now ?? Date.now)(); }
  /** Archive and restore of a node of the tree (knowledge-node-archive.ts); `config`: Settings, for the config Delete. */
  nodeArchiver(config?: () => ConfigPort): NodeArchiver { return new NodeArchiver({ store: this.o.store, know: this.o.know, tree: () => this.tree(), catalogue: this.o.catalogue, workspace: this.o.workspace, ...(config ? { config } : {}) }); }

  private factView(f: Fact, tree: KnowledgeTree) {
    return { ...f, where: tree.labelOf(f.node), ...(this.now > (f.expires ?? Infinity) ? { expired: true } : {}) };
  }

  /** A search over every node of the tree (MCP knowledge_search): facts and doc chunks, redacted, each cut at 1200 characters. */
  search(text: string, limit: number): { ref: string; kind: 'fact' | 'chunk'; where: string; text: string; heading?: string; repo?: string; path?: string }[] {
    const tree = this.tree();
    const hits = this.o.know.search({ text, nodes: [...tree.nodes.keys()], limit });
    return hits.map((h) => ({
      ref: `${h.kind === 'fact' ? 'F' : 'D'}${h.id}`, kind: h.kind, where: tree.labelOf(h.node), text: this.redact(h.text.slice(0, 1200)), ...(h.kind === 'fact' ? this.claimField(h.id) : {}),
      ...(h.heading ? { heading: h.heading } : {}), ...(h.repo ? { repo: h.repo.replace(/^[a-z]+:/, '') } : {}), ...(h.path ? { path: h.path } : {}),
    }));
  }

  private claimField(id: number): { claim?: string } {
    const claim = this.redact(claimNote(this.o.know.getFact(id), true).trim());
    return claim ? { claim } : {};
  }

  /** The facts held true on a day (SPEC §5.6.22): what was over since, too. */
  asOf(day: string, text: string, limit = 20) {
    if (!isDay(day)) throw new KnowledgeError(400, 'day: as 2026-12-31');
    if (!text.trim()) throw new KnowledgeError(400, 'q: words to look for');
    const tree = this.tree();
    const hits = this.o.know.search({ text, nodes: [...tree.nodes.keys()], limit, kinds: ['fact'], asOf: day });
    return { day, facts: hits.map((h) => this.factView(this.o.know.getFact(h.id)!, tree)) };
  }

  /** The tree with counts, the review queue, and the budget. */
  view() {
    const tree = this.tree();
    const counts = this.o.know.counts();
    const sum = (ids: string[]) => ids.reduce((a, id) => { const c = counts[id]; return c ? { confirmed: a.confirmed + c.confirmed, proposed: a.proposed + c.proposed, chunks: a.chunks + c.chunks } : a; }, { confirmed: 0, proposed: 0, chunks: 0 });
    // the marks of the Tree's rows: learned facts, expired ones, starter facts with a blank, per node (not retired)
    const now = this.now;
    const marks = new Map<string, { learned: number; expired: number; blanks: number }>();
    for (const f of this.o.know.listFacts({ status: ['confirmed', 'proposed'], limit: 20_000 })) {
      const m = marks.get(f.node) ?? { learned: 0, expired: 0, blanks: 0 };
      if (f.source.kind === 'learned' || f.source.kind === 'agent') m.learned++;
      if (f.expires && now > f.expires) m.expired++;
      if (f.status === 'proposed' && TO_FILL.test(f.text)) m.blanks++;
      marks.set(f.node, m);
    }
    const markOf = (ids: string[]) => ids.reduce((a, id) => { const m = marks.get(id); return m ? { learned: a.learned + m.learned, expired: a.expired + m.expired, blanks: a.blanks + m.blanks } : a; }, { learned: 0, expired: 0, blanks: 0 });
    const repos = this.o.know.repos();
    const nodes = [...tree.nodes.values()].map((n) => {
      const sub = tree.subtree(n.id);
      // a service's marks are of its subtree (its repositories and environments), as its counts on the Tree are
      const m = markOf(n.kind === 'service' ? sub : [n.id]);
      const failed = n.kind === 'service' ? repos.filter((r) => r.service === n.name && !r.ok).length : 0;
      return { id: n.id, kind: n.kind, name: n.name, title: n.title, parent: n.parent ?? null, children: n.children, own: counts[n.id] ?? { confirmed: 0, proposed: 0, chunks: 0 }, total: sum(sub), marks: { ...m, failed } };
    });
    const services = [...tree.services.entries()].map(([name, s]) => ({
      name, title: s.title, team: s.team ?? null, dependsOn: s.dependsOn ?? [], toolServers: s.toolServers ?? [],
      repos: (s.repos ?? []).map((r) => ({ host: r.host, repo: r.repo, docsPath: r.docsPath, sync: r.sync !== false, state: repos.find((x) => x.service === name && x.repo === `${r.host}:${r.repo}`) ?? null })),
    }));
    return {
      nodes, services, budget: knowledgeBudget(this.o.catalogue(), this.o.workspace),
      proposed: this.proposals(tree),
      scratch: Object.entries(counts).filter(([k]) => k.startsWith('task:')).map(([k, c]) => ({ node: k, ...c })),
    };
  }

  /**
   * The Map of the Knowledge page: every node of the tree with its counts and its three best facts, the tree's parent
   * links and the services' dependsOn as edges, and per service its docs import and how often steps of this profile's
   * tasks used its knowledge (step.context, last 7 and 30 days). Read-only; nothing is counted as read.
   */
  map() {
    const tree = this.tree();
    const counts = this.o.know.counts();
    const now = this.now;
    const DAY = 86_400_000;
    const zero = { confirmed: 0, proposed: 0, chunks: 0 };
    const sum = (ids: string[]) => ids.reduce((a, id) => { const c = counts[id]; return c ? { confirmed: a.confirmed + c.confirmed, proposed: a.proposed + c.proposed, chunks: a.chunks + c.chunks } : a; }, { ...zero });
    // the best facts of a node: always-given first, then the most read, then the newest; expired ones are left out
    const byNode = new Map<string, Fact[]>();
    for (const f of this.o.know.listFacts({ status: ['confirmed'], limit: 5000 })) {
      if (now > (f.expires ?? Infinity)) continue;
      const l = byNode.get(f.node) ?? [];
      l.push(f);
      byNode.set(f.node, l);
    }
    const top = (ids: string[]) => ids.flatMap((id) => byNode.get(id) ?? []).sort((a, b) => Number(b.always) - Number(a.always) || b.reads - a.reads || b.id - a.id)
      .slice(0, 3).map((f) => ({ id: f.id, text: f.text, always: f.always }));
    // the use of each service's knowledge: step.context rows of this profile's tasks in the last 30 days
    const ours = new Map<string, { title: string } | null>();
    const taskOf = (key: string) => {
      if (!ours.has(key)) { const t = this.o.store.getTask(key); ours.set(key, t && t.workspace === this.o.workspace ? { title: t.title } : null); }
      return ours.get(key)!;
    };
    const use = new Map<string, { calls7: number; calls30: number; last: number; tasks: Map<string, { task: string; title: string; steps: number; at: number; seq: number }> }>();
    for (const r of this.o.store.auditOf(['step.context'], { sinceMs: now - 30 * DAY })) {
      const d = r.data as StepContext;
      if (!d.service || !r.task || !tree.nodes.has(serviceNode(d.service))) continue;
      const t = taskOf(r.task);
      if (!t) continue;
      const u = use.get(d.service) ?? { calls7: 0, calls30: 0, last: 0, tasks: new Map() };
      u.calls30++;
      if (r.at >= now - 7 * DAY) u.calls7++;
      u.last = Math.max(u.last, r.at);
      const x = u.tasks.get(r.task) ?? { task: r.task, title: t.title, steps: 0, at: 0, seq: 0 };
      x.steps++; x.at = Math.max(x.at, r.at); x.seq = Math.max(x.seq, r.seq);
      u.tasks.set(r.task, x);
      use.set(d.service, u);
    }
    const repos = this.o.know.repos();
    const neededBy = new Map<string, string[]>();
    for (const [name, s] of tree.services) for (const d of s.dependsOn ?? []) neededBy.set(d, [...(neededBy.get(d) ?? []), name]);
    const nodes = [...tree.nodes.values()].map((n) => {
      const sub = tree.subtree(n.id);
      const base = {
        id: n.id, kind: n.kind, name: n.name, title: n.title, parent: n.parent ?? null, children: n.children.length,
        own: counts[n.id] ?? { ...zero }, total: sum(sub), top: top(n.kind === 'service' ? sub : [n.id]), ...(n.owners ? { owners: n.owners } : {}),
        // learned by the learn step (SPEC §5.6.5): where from, and whether it is new (the map rings it for a day)
        ...(n.learned ? { learned: { id: n.learned.id, at: n.learned.at, confidence: n.learned.confidence, sources: n.learned.sources.slice(0, 3).map((x) => ({ ...x, link: originLink(x) })), fresh: now - n.learned.at < DAY } } : {}),
      };
      if (n.kind === 'repo') {
        const st = repos.find((r) => r.service === n.service && `${n.parent}/repo:${r.repo}` === n.id);
        return { ...base, service: n.service, docs: st ? { at: st.at, ok: st.ok, files: st.files, chunks: st.chunks } : null };
      }
      if (n.kind !== 'service') return { ...base, ...(n.service ? { service: n.service } : {}) };
      const s = tree.services.get(n.name) ?? { title: n.title, repos: [] } as unknown as NonNullable<ReturnType<typeof tree.services.get>>;
      const own = (s.repos ?? []).map((r) => repos.find((x) => x.service === n.name && x.repo === `${r.host}:${r.repo}`));
      const synced = own.filter((x): x is NonNullable<typeof x> => !!x);
      const u = use.get(n.name);
      return {
        ...base, team: s.team ?? null, description: s.description ?? null,
        dependsOn: (s.dependsOn ?? []).map((d) => ({ name: d, known: tree.services.has(d) })), neededBy: neededBy.get(n.name) ?? [],
        docs: { repos: own.length, synced: synced.length, failed: synced.filter((x) => !x.ok).length, oldest: synced.length === own.length && own.length ? Math.min(...synced.map((x) => x.at)) : null, newest: synced.length ? Math.max(...synced.map((x) => x.at)) : null },
        used: { calls7: u?.calls7 ?? 0, calls30: u?.calls30 ?? 0, tasks30: u?.tasks.size ?? 0, last: u?.last || null },
        // the newest first; rows of the same millisecond by the order the audit wrote them
        tasks: u ? [...u.tasks.values()].sort((a, b) => b.at - a.at || b.seq - a.seq).slice(0, 5).map(({ seq: _, ...x }) => x) : [],
      };
    });
    const edges: { from: string; to: string; kind: 'parent' | 'depends' | 'learned' }[] = [];
    for (const n of tree.nodes.values()) if (n.parent && tree.nodes.has(n.parent)) edges.push({ from: n.parent, to: n.id, kind: 'parent' });
    for (const [name, s] of tree.services) for (const d of s.dependsOn ?? []) if (tree.services.has(d) && d !== name) edges.push({ from: serviceNode(name), to: serviceNode(d), kind: 'depends' });
    // learned edges: "calls", "runs-on", "cert-on", … with their source and whether they are new
    const learned = tree.learnedEdges.map((e) => ({ from: e.from, to: e.to, kind: 'learned' as const, rel: e.rel, id: e.id, fresh: now - e.at < DAY, sources: e.sources.slice(0, 3).map((x) => ({ ...x, link: originLink(x) })) }));
    return { nodes, edges: [...edges, ...learned], waiting: this.waiting(), at: now };
  }

  /** How many proposed facts wait (the menu badge). */
  waiting(): number { return this.o.know.listFacts({ status: ['proposed'], limit: 1000 }).length + this.o.know.listLearned({ status: ['review'], limit: 1000 }).length; }

  /** Proposed facts, each with the confirmed facts it may duplicate (side by side) and the one it replaces. */
  proposals(tree = this.tree()) {
    return this.o.know.listFacts({ status: ['proposed'] }).map((f) => ({
      ...this.factView(f, tree),
      similar: this.o.know.similar(f.node, f.text, 3).map((x) => ({ id: x.fact.id, text: x.fact.text, score: Math.round(x.score * 100) / 100 })),
      ...(f.replaces ? { replacing: this.o.know.getFact(f.replaces)?.text ?? null } : {}),
    }));
  }

  /** One service: its node, its repositories with the docs import, its facts (subtree), the files of its docs, and the tasks that used it. */
  service(name: string) {
    const tree = this.tree();
    const s = tree.services.get(name);
    if (!s) throw new KnowledgeError(404, `no service ${name} in this profile`);
    const id = serviceNode(name);
    const sub = tree.subtree(id);
    const repos = this.o.know.repos(name);
    const files = new Map<string, { repo: string; path: string; chunks: number; tokens: number }>();
    for (const c of this.o.know.chunks({ service: name, limit: 5000 })) {
      const k = `${c.repo}\n${c.path}`;
      const f = files.get(k) ?? { repo: c.repo, path: c.path, chunks: 0, tokens: 0 };
      f.chunks++; f.tokens += c.tokens;
      files.set(k, f);
    }
    // the tasks that used this service's knowledge: step.context rows with its items
    const used = new Map<string, { task: string; steps: number; refs: Set<string>; at: number; seq: number }>();
    for (const r of this.o.store.auditOf(['step.context'])) {
      const d = r.data as StepContext;
      if (d.service !== name || !r.task) continue;
      const u = used.get(r.task) ?? { task: r.task, steps: 0, refs: new Set<string>(), at: 0, seq: 0 };
      u.steps++; u.at = Math.max(u.at, r.at); u.seq = Math.max(u.seq, r.seq);
      for (const i of d.items) u.refs.add(i.ref);
      used.set(r.task, u);
    }
    return {
      name, title: s.title, team: s.team ?? null, ancestors: tree.ancestors(id).map((a) => ({ id: a, label: tree.labelOf(a) })), description: s.description ?? null,
      dependsOn: s.dependsOn ?? [], toolServers: s.toolServers ?? [], environments: s.environments ?? [], cloudAccounts: s.cloudAccounts ?? [], match: s.match ?? {},
      nodes: sub.map((n) => ({ id: n, label: tree.labelOf(n) })),
      repos: (s.repos ?? []).map((r) => ({ host: r.host, repo: r.repo, docsPath: r.docsPath, ref: r.ref ?? null, sync: r.sync !== false, state: repos.find((x) => x.repo === `${r.host}:${r.repo}`) ?? null })),
      facts: this.o.know.listFacts({ nodes: sub, status: ['confirmed', 'proposed'] }).map((f) => this.factView(f, tree)),
      retired: this.o.know.listFacts({ nodes: sub, status: ['retired'], limit: 50 }).map((f) => this.factView(f, tree)),
      files: [...files.values()],
      // the newest first; rows of the same millisecond by the order the audit wrote them
      tasks: [...used.values()].sort((a, b) => b.at - a.at || b.seq - a.seq).slice(0, 30).map((u) => ({ task: u.task, steps: u.steps, refs: [...u.refs].slice(0, 20), at: u.at })),
    };
  }

  /** One entity of the tree on its own page (SPEC §5.6.11): read-only, nothing counted as read. */
  node(kind: string, id: string, q: NodeQuery = {}) {
    return nodeView({ store: this.o.store, know: this.o.know, tree: this.tree(), workspace: this.o.workspace, now: this.now }, kind, id, q);
  }

  chunks(o: { service: string; repo?: string; path?: string; offset?: number; internal?: boolean }) {
    return this.o.know.chunks({ service: o.service, ...(o.repo ? { repo: o.repo } : {}), ...(o.path ? { path: o.path } : {}), limit: 50, offset: o.offset ?? 0, ...(o.internal ? { internal: true } : {}) });
  }

  history(id: number) { return this.o.know.history(id); }

  /**
   * A person states a fact: confirmed at once (a person wrote it; agents only propose). One that looks like it holds a
   * secret is refused, and so is one with a `[to fill: …]` part (that is a placeholder, not a fact). `topic` is what it is
   * about (rule, where things live, contact, how-to), optional.
   */
  add(by: string, i: { node?: string; text?: string; always?: boolean; expires?: number; task?: string; topic?: string; origin?: LearnedOrigin; said?: unknown; from?: unknown; to?: unknown; basis?: unknown }): Fact {
    const tree = this.tree();
    const svc = i.task ? taskService(this.o.store, i.task)?.service : undefined;
    const node = i.node || defaultNode(tree, { ...(i.task ? { task: i.task } : {}), ...(svc ? { service: svc } : {}) });
    if (!node || !knownNode(tree, node)) throw new KnowledgeError(400, node ? `${node} is not a node of this profile's knowledge tree` : 'say where the fact goes (node)');
    if (i.topic !== undefined && !FACT_TOPICS.includes(i.topic as FactTopic)) throw new KnowledgeError(400, `topic is one of ${FACT_TOPICS.join(', ')}`);
    const text = String(i.text ?? '').trim();
    if (this.redact(text) !== text) throw new KnowledgeError(400, 'it looks like it holds a secret: facts never hold secrets');
    if (TO_FILL.test(text)) throw new KnowledgeError(400, 'a fact a person adds has no [to fill: …] part: write the real answer');
    const { claim, expires } = newClaim(this.o.know, i, this.now);
    if (expires !== undefined) i = { ...i, expires };
    const f = this.o.know.addFact({ node, text, status: 'confirmed', source: { kind: 'person', by, ...(claim ? { claim } : {}), ...(i.topic ? { topic: i.topic as FactTopic } : {}), ...(i.origin ? { origin: i.origin } : {}) }, ...(i.always ? { always: true } : {}), ...(i.expires ? { expires: i.expires } : {}) });
    this.o.store.audit({ ...(i.task ? { task: i.task } : {}), actor: by, kind: 'knowledge.added', data: { id: f.id, node: f.node, ...(i.topic ? { topic: i.topic } : {}), ...(i.origin ? { from: `${i.origin.kind}:${i.origin.ref}` } : {}) } });
    return f;
  }

  /**
   * Fill in the blanks of a starter fact and confirm it, in one action by one person: the edit and the confirmation are
   * both in the fact's history and the audit under their name, as if they had pressed Edit, Save and Confirm. `answers`
   * replace the `[to fill: …]` parts in order; `text` is the whole new text instead. Nothing is saved when a blank stays.
   */
  fill(by: string, id: number, i: { answers?: unknown; text?: unknown }): Fact {
    const cur = this.o.know.getFact(id);
    if (!cur) throw new KnowledgeError(404, `no fact #${id}`);
    if (cur.status !== 'proposed') throw new KnowledgeError(409, `F${id} is ${cur.status}: only a fact that waits for review is filled in`);
    let text: string;
    if (Array.isArray(i.answers)) {
      const blanks = blanksOf(cur.text);
      if (!blanks.length) throw new KnowledgeError(409, `F${id} has no [to fill: …] part: confirm it as it is`);
      const answers = i.answers.map((a) => (typeof a === 'string' ? a.replace(/\s+/g, ' ').trim() : ''));
      if (answers.length !== blanks.length) throw new KnowledgeError(400, `F${id} has ${blanks.length} ${blanks.length === 1 ? 'blank' : 'blanks'}: give ${blanks.length} ${blanks.length === 1 ? 'answer' : 'answers'}`);
      const empty = answers.findIndex((a) => !a);
      if (empty >= 0) throw new KnowledgeError(400, `fill in "${blanks[empty]}" first`);
      let n = 0;
      text = cur.text.replace(BLANKS, () => answers[n++]!);
    } else if (typeof i.text === 'string') text = i.text;
    else throw new KnowledgeError(400, 'answers (one per blank) or text is needed');
    text = text.trim();
    if (TO_FILL.test(text)) throw new KnowledgeError(400, `F${id} still has a [to fill: …] part`);
    if (this.redact(text) !== text) throw new KnowledgeError(400, 'it looks like it holds a secret: facts never hold secrets');
    this.o.know.updateFact(id, { text }, by);
    this.o.store.audit({ actor: by, kind: 'knowledge.edit', data: { id, node: cur.node, filled: true } });
    const f = this.o.know.decideFact(id, 'confirmed', by);
    this.o.store.audit({ actor: by, kind: 'knowledge.confirm', data: { id, node: f.node, filled: true } });
    return f;
  }

  /** "Fill all": each filled fact is saved and confirmed; one left empty or refused is skipped with why, the others still go. */
  fillMany(by: string, items: unknown): { confirmed: number[]; skipped: { id: number; why: string }[] } {
    if (!Array.isArray(items) || !items.length) throw new KnowledgeError(400, 'items: [{ id, answers }] is needed');
    if (items.length > 500) throw new KnowledgeError(400, 'at most 500 facts at once');
    const out = { confirmed: [] as number[], skipped: [] as { id: number; why: string }[] };
    for (const x of items as { id?: unknown; answers?: unknown; text?: unknown }[]) {
      const id = Number(x?.id);
      if (!Number.isInteger(id) || id <= 0) throw new KnowledgeError(400, 'each item has the id of a fact');
      const answers = Array.isArray(x.answers) ? x.answers : undefined;
      if (answers && answers.every((a) => typeof a !== 'string' || !a.trim())) { out.skipped.push({ id, why: 'not filled in' }); continue; }
      try { this.fill(by, id, { answers, text: x.text }); out.confirmed.push(id); } catch (e) {
        if (!(e instanceof KnowledgeError)) throw e;
        out.skipped.push({ id, why: e.message });
      }
    }
    return out;
  }

  /**
   * Chips for blanks, from this profile's own resources: the Policy's approvers, the Slack channels and user groups of
   * its Slack intakes, the projects and teams of its trackers, and the names of its tool servers. Nothing is guessed.
   */
  suggestions(): FillSuggestions {
    const cat = this.o.catalogue();
    const ws = this.o.workspace;
    const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))].slice(0, 12);
    const wsSpec = (cat.find('Workspace', ws)?.resource as Workspace | undefined)?.spec;
    const pol = (cat.find('Policy', wsSpec?.policy ?? 'default', ws)?.resource as Policy | undefined)?.spec;
    // the intakes of this profile: those its Workspace lists, when it lists them
    const listed = wsSpec?.intake;
    const intakes = cat.operatorsOf(ws).filter((e) => e.kind === 'Intake' && !cat.isOff(e) && (!listed || listed.includes(e.name) || (!!e.via && listed.includes(e.via)))).map((e) => (e.resource as Intake).spec);
    const channels: string[] = [];
    const trackers: string[] = [];
    for (const i of intakes) {
      if (i.type === 'slack') {
        if (Array.isArray(i.channels)) channels.push(...i.channels.map((c) => (c.startsWith('#') ? c : `#${c}`)));
        channels.push(...Object.keys(i.replyChannels ?? {}), ...(i.mentions ?? []));
      }
      if (i.type === 'jira') trackers.push(...(i.project ? [`Jira ${i.project}`] : []), ...[...(i.jql ?? '').matchAll(/project\s*(?:=|in)\s*\(?\s*"?([A-Z][A-Z0-9_]+)/gi)].map((m) => `Jira ${m[1]!.toUpperCase()}`));
      if (i.type === 'linear') trackers.push(...(i.teams ?? []).map((t) => `Linear ${t}`));
      if (i.type === 'gitea' && i.repository) trackers.push(`${i.repository} issues`);
    }
    const off = cat.toolServersOff(ws);
    const tools = cat.ofKind('ToolServer').filter((e) => e.resource && !off.has(e.name) && (!e.workspace || e.workspace === ws)).map((e) => e.name);
    return {
      approvers: uniq([...(pol?.approvers?.W1 ?? []), ...(pol?.approvers?.W0 ?? [])]),
      channels: uniq(channels), trackers: uniq(trackers), tools: uniq(tools),
    };
  }

  /**
   * A starter fact of a knowledge template: a proposal (to review), never given to a step before a person fills in its
   * `[to fill: …]` parts and confirms it.
   */
  draft(by: string, i: { node: string; text: string; always?: boolean }, template: string): Fact {
    const tree = this.tree();
    if (!knownNode(tree, i.node)) throw new KnowledgeError(400, `${i.node} is not a node of this profile's knowledge tree`);
    const text = i.text.trim();
    if (this.redact(text) !== text) throw new KnowledgeError(400, 'it looks like it holds a secret: facts never hold secrets');
    const f = this.o.know.addFact({ node: i.node, text, status: 'proposed', source: { kind: 'import', by: `${by} (template ${template})` }, ...(i.always ? { always: true } : {}) });
    this.o.store.audit({ actor: by, kind: 'knowledge.drafted', data: { id: f.id, node: f.node, template } });
    return f;
  }

  /** "remember: …" in the chat: on the task's service (or its scratchpad), else the one company. */
  remember(by: string, text: string, context: string): string {
    const task = /^task:(.+)$/.exec(context)?.[1];
    const f = this.add(by, { text, ...(task ? { task } : {}) });
    return `Remembered as F${f.id} on ${this.tree().labelOf(f.node)}. It is confirmed: the next steps there get it.`;
  }

  /**
   * Archive a fact (retire a confirmed one, reject a proposed one): its state before and after is kept in the audit row
   * (`knowledge.retire` / `knowledge.reject`), so Undo and a restore later put it back as it was. The row's seq is the
   * archive's id.
   */
  archiveFact(by: string, id: number, action: 'retire' | 'reject' = 'retire'): { fact: Fact; archive: number } {
    const before = this.o.know.snapshots([`F${id}`]);
    const fact = this.o.know.decideFact(id, 'retired', by);
    const after = this.o.know.snapshots([`F${id}`]);
    const row = this.o.store.audit({ actor: by, kind: `knowledge.${action}`, data: { workspace: this.o.workspace, id, node: fact.node, before, after } });
    return { fact, archive: row.seq };
  }

  /**
   * Undo of an archive, or a restore later from the fact's history: the fact goes back to the status it had (with its
   * text and node), unless it was changed since. `archive`: the archive's id (the audit seq); else its latest archive.
   * An archive from before snapshots were kept goes back to the status its history had before. Audited as
   * `knowledge.fact.restored`, linked to the archive row.
   */
  restoreFact(by: string, id: number, archive?: number): { fact: Fact; archive: number | null; status: string } {
    const cur = this.o.know.getFact(id);
    if (!cur) throw new KnowledgeError(404, `no fact F${id}`);
    if (cur.status !== 'retired') throw new KnowledgeError(409, `F${id} is ${cur.status}: only an archived fact is restored`);
    const rows = this.o.store.auditOf(['knowledge.retire', 'knowledge.reject']).filter((r) => { const d = r.data as { workspace?: string; id?: number }; return d.id === id && d.workspace === this.o.workspace; });
    const row = archive !== undefined ? rows.find((r) => r.seq === archive) : rows[rows.length - 1];
    if (archive !== undefined && !row) throw new KnowledgeError(404, `no archive ${archive} of F${id}`);
    if (row && this.o.store.auditOf(['knowledge.fact.restored']).some((r) => (r.data as { archive?: number }).archive === row.seq)) throw new KnowledgeError(409, `F${id} was restored from this archive already`);
    const d = row?.data as { before?: ItemSnap[]; after?: ItemSnap[] } | undefined;
    if (d?.before?.length && d.after?.length) this.o.know.restore(d.before, d.after, by, 'restored');
    else {
      // an older archive: the status before the last retire in the fact's history
      const hist = this.o.know.history(id);
      const at = hist.map((x) => x.status).lastIndexOf('retired');
      const prev = at > 0 ? hist[at - 1]!.status : 'confirmed';
      const now = this.o.know.snapshots([`F${id}`]);
      this.o.know.restore(now.map((x) => ({ ...x, status: prev === 'retired' ? 'confirmed' : prev })), now, by, 'restored');
    }
    const fact = this.o.know.getFact(id)!;
    this.o.store.audit({ actor: by, kind: 'knowledge.fact.restored', data: { workspace: this.o.workspace, id, node: fact.node, archive: row?.seq ?? null, status: fact.status } });
    return { fact, archive: row?.seq ?? null, status: fact.status };
  }

  /** Edit, confirm, reject or retire a fact. */
  act(by: string, id: number, b: { action?: string; text?: string; node?: string; always?: boolean; expires?: number | null; service?: string; task?: string; day?: string }): Fact {
    const tree = this.tree();
    let f: Fact;
    if (b.action === 'confirm') {
      const cur = this.o.know.getFact(id);
      if (cur && TO_FILL.test(cur.text)) throw new KnowledgeError(409, `F${id} still has a [to fill: …] part: edit it with the real answer first`);
      f = this.o.know.decideFact(id, 'confirmed', by);
    }
    else if (b.action === 'reject' || b.action === 'retire') return this.archiveFact(by, id, b.action).fact;
    else if (b.action === 'still' || b.action === 'ended' || b.action === 'never') f = answerClaim(this.o.know, by, id, b.action, b.day, this.now);
    else if (b.action === 'edit') {
      if (b.node && !knownNode(tree, b.node)) throw new KnowledgeError(400, `${b.node} is not a node of this profile's knowledge tree`);
      if (b.text !== undefined && this.redact(b.text.trim()) !== b.text.trim()) throw new KnowledgeError(400, 'it looks like it holds a secret: facts never hold secrets');
      f = this.o.know.updateFact(id, { ...(b.text !== undefined ? { text: b.text } : {}), ...(b.node ? { node: b.node } : {}), ...(b.always !== undefined ? { always: b.always } : {}), ...(b.expires !== undefined ? { expires: b.expires } : {}) }, by);
    } else if (b.action === 'wrong') {
      // a person says it is wrong: a correction waits in To review (it replaces the fact once confirmed); the fact stays
      const cur = this.o.know.getFact(id);
      if (!cur) throw new KnowledgeError(404, `no fact F${id}`);
      const said = (b.text ?? '').trim();
      if (said && this.redact(said) !== said) throw new KnowledgeError(400, 'it looks like it holds a secret: facts never hold secrets');
      const text = said || `${cur.text} [to fill: what is true instead]`;
      const c = this.o.know.addFact({ node: cur.node, text, status: 'proposed', replaces: id, source: { kind: 'person', by, note: `correction of F${id}`, why: `F${id} was marked wrong by ${by}${b.task ? ` (task ${b.task})` : ''}`, ...(b.task ? { task: b.task } : {}) } });
      this.o.store.audit({ ...(b.task ? { task: b.task } : {}), actor: by, kind: 'knowledge.wrong', data: { id, node: cur.node, correction: c.id } });
      return c;
    } else if (b.action === 'pin') {
      // always given to the steps of this service: on its own node the fact itself; from elsewhere a copy on the service
      const cur = this.o.know.getFact(id);
      if (!cur) throw new KnowledgeError(404, `no fact F${id}`);
      if (cur.status !== 'confirmed') throw new KnowledgeError(409, `F${id} is not confirmed: only a confirmed fact is pinned`);
      if (!b.service || !tree.allServices().includes(b.service)) throw new KnowledgeError(400, 'say which service it is pinned for');
      const node = serviceNode(b.service);
      if (cur.node === node) f = this.o.know.updateFact(id, { always: true }, by);
      else {
        f = this.o.know.addFact({ node, text: cur.text, status: 'confirmed', always: true, source: { kind: 'person', by, note: `pinned from F${id} (${tree.labelOf(cur.node)})`, ...(b.task ? { task: b.task } : {}) } });
      }
      this.o.store.audit({ ...(b.task ? { task: b.task } : {}), actor: by, kind: 'knowledge.pin', data: { id, node, ...(f.id !== id ? { copy: f.id } : {}) } });
      return f;
    } else throw new KnowledgeError(400, 'action: edit, confirm, reject, retire, still, ended, never, wrong or pin');
    this.o.store.audit({ actor: by, kind: `knowledge.${b.action}`, data: { id, node: f.node } });
    return f;
  }

  /**
   * A person sets (or clears) the service of a task, or an explicit caller field does (MCP, the API, the chat's create):
   * recorded with who, when and how; later steps use it, core never overwrites it. `preset`: the task does not exist yet
   * (an issue dop takes once it is filed).
   */
  setTaskService(by: string, task: string, service: string | null, o: { via?: ServiceVia; why?: string; preset?: boolean } = {}): { service: string | null; by: string; via: ServiceVia } {
    const svc = service === null || service === undefined || service === '' ? null : String(service);
    if (svc) this.checkService(svc);
    if (!o.preset && !this.o.store.getTask(task)) throw new KnowledgeError(404, `no task ${task}`);
    const via = o.via ?? 'dashboard';
    const from = taskService(this.o.store, task)?.service ?? null;
    recordTaskService(this.o.store, { task, by, service: svc, via, ...(o.why ? { why: o.why } : {}), from });
    return { service: svc, by, via };
  }

  /** A service name of this profile, or a 400 that lists them. */
  checkService(service: string): string {
    const all = this.tree().allServices();
    if (!all.includes(service)) throw new KnowledgeError(400, `no service ${service} in this profile${all.length ? `: one of ${all.slice(0, 30).join(', ')}` : ' (it has no services)'}`);
    return service;
  }

  /** The services to pick from, grouped by their team (the OrgUnit above), as the task page's picker lists them. */
  serviceChoices(tree = this.tree()): { service: string; title: string; team: string | null; teamTitle: string | null }[] {
    return tree.allServices().map((name) => {
      const n = tree.nodes.get(serviceNode(name));
      const up = n?.parent ? tree.nodes.get(n.parent) : undefined;
      return { service: name, title: n?.title ?? name, team: up?.name ?? null, teamTitle: up?.title ?? null };
    }).sort((a, b) => (a.teamTitle ?? '\uffff').localeCompare(b.teamTitle ?? '\uffff') || a.service.localeCompare(b.service));
  }

  /**
   * The service a conversation is about, from the page it was opened from: a task's service, a finding's, a node of the
   * tree (a service or anything under it). A plain question has none.
   */
  serviceOfContext(context: string): { service: string; why: string } | undefined {
    const tree = this.tree();
    const task = /^task:(.+)$/.exec(context)?.[1];
    if (task) { const s = taskService(this.o.store, task)?.service; return s && tree.allServices().includes(s) ? { service: s, why: `the conversation is about ${task}` } : undefined; }
    const node = /^node:(\S{3,300})$/.exec(context)?.[1];
    if (node) { const s = tree.nodes.get(node)?.service; return s ? { service: s, why: `the conversation was opened from ${tree.labelOf(node)}` } : undefined; }
    const fid = /^finding:(\d{1,12})$/.exec(context)?.[1];
    if (fid) {
      const f = this.o.store.getFinding(Number(fid));
      if (!f || f.workspace !== this.o.workspace) return undefined;
      const s = findingService(tree, f).service;
      return s ? { service: s, why: `the conversation is about finding ${fid}` } : undefined;
    }
    return undefined;
  }

  /** Does a person's own text name this service (its name, an alias, a repository, its title)? */
  namedIn(service: string, text: string): boolean { return serviceNamedIn(this.tree(), service, text); }

  /**
   * The service of a task with why, who set it and when, the other candidates, the services to pick from (by team) and,
   * when no rule matched and no person chose, dop's suggestion from the task's words (never applied by itself).
   */
  taskService(task: string) {
    const tree = this.tree();
    const have = taskService(this.o.store, task);
    const m = serviceOf(tree, signalsOf(this.o.store, this.o.catalogue(), this.o.workspace, task, tree));
    const person = !!have && have.by !== 'core';
    // a person's choice stands (none too); core's own row, else what the rules find now (the tree may have grown)
    const service = person ? have!.service ?? null : have?.service ?? m.service ?? null;
    const suggestion = !service && !person ? suggestService(tree, taskText(this.o.store, task), this.o.know) ?? null : null;
    return { service, by: have?.by ?? null, at: have?.at ?? null, via: have?.via ?? null, why: (person || have?.service ? have!.why : '') || m.why, candidates: m.candidates.slice(0, 5), services: tree.allServices(), choices: this.serviceChoices(tree), suggestion };
  }

  /**
   * "What would this task get": per call (triage, plan, each agent step of its playbook) the knowledge that would go in
   * now and the tools its agent keeps, in tokens. Nothing is counted as read and nothing is recorded.
   */
  preview(task: string, o: { internal?: boolean } = {}) {
    const cat = this.o.catalogue();
    const t = this.o.store.getTask(task);
    if (!t) throw new KnowledgeError(404, `no task ${task}`);
    const tree = new KnowledgeTree(cat, this.o.workspace, this.o.know);
    const svc = taskService(this.o.store, task)?.service ?? serviceOf(tree, signalsOf(this.o.store, cat, this.o.workspace, task, tree)).service;
    const ticket = (this.o.store.auditOf(['ticket'], { task }).at(0)?.data ?? { title: t.title }) as { title?: string; body?: string };
    const budget = knowledgeBudget(cat, this.o.workspace);
    const agentOf = (n: string) => cat.find('Agent', n, this.o.workspace)?.resource as Agent | undefined;
    const one = (label: string, query: string, agent: Agent | undefined, step = false) => {
      // internal files only when the agent may be given them and the person looking may read them
      const scopes = { ...scopesOf(tree, task, svc, agent?.spec.memory?.read), internal: !!o.internal && agentReadsInternal(cat, this.o.workspace, agent?.metadata.name) };
      const a = assembleKnowledge({ tree, know: this.o.know, scopes, query, budget, count: false, keepDropped: true });
      // only agent steps call tools; triage and the plan answer in a fixed form
      const n = agent && step ? narrowAgent(agent.spec, svc ? tree.services.get(svc) : undefined) : undefined;
      return { call: label, agent: agent?.metadata.name ?? null, knowledge: { tokens: a.tokens, budget: a.budget, over: a.over, dropped: a.dropped, items: a.items.map(more), excluded: (a.excluded ?? []).map(more), text: a.text },
        tools: n ? { kept: (n.agent.tools ?? []).map((x) => ({ server: x.server, allow: x.allow })), dropped: n.dropped } : null, ticketTokens: tokensOf(query) };
    };
    // where each item comes from (the node and the path to it, root first) and what people need to judge it
    const nodes: Record<string, { id: string; kind: string; name: string; title: string; path: { id: string; kind: string; name: string; title: string }[] }> = {};
    const nodeOf = (id: string) => {
      if (nodes[id]) return;
      const path: { id: string; kind: string; name: string; title: string }[] = [];
      for (let n = tree.nodes.get(id), i = 0; n && i < 20; n = n.parent ? tree.nodes.get(n.parent) : undefined, i++) path.unshift({ id: n.id, kind: n.kind, name: n.name, title: n.title });
      const own = path.at(-1);
      nodes[id] = own && own.id === id ? { ...own, path } : { id, kind: id.startsWith('task:') ? 'task' : id.split(':')[0]!, name: id.replace(/^[a-z]+:/, ''), title: tree.labelOf(id), path };
    };
    const more = (i: ReturnType<typeof assembleKnowledge>['items'][number]) => {
      nodeOf(i.node);
      if (i.kind === 'fact') {
        const f = this.o.know.getFact(i.id);
        return { ...i, ...(f ? { text: f.text, status: f.status, always: f.always, updated: f.updated, source: f.source.kind, confidence: f.source.confidence ?? null, reads: f.reads } : {}) };
      }
      const c = this.o.know.getChunk(i.id, { internal: !!o.internal });
      return { ...i, ...(c ? { service: c.service, repo: c.repo, path: c.path, heading: c.heading } : {}) };
    };
    const base = `${ticket.title ?? t.title}\n${ticket.body ?? ''}`;
    const coord = agentOf('coordinator');
    const calls = [one('triage', base, coord)];
    const pb = t.playbook ? cat.find('Playbook', t.playbook, this.o.workspace)?.resource as Playbook | undefined : undefined;
    if (pb) {
      calls.push(one('plan', `${base}\n${pb.spec.steps.map((s) => s.do).join('\n')}`, coord));
      for (const s of pb.spec.steps) if (s.runBy !== 'core' && !s.change) calls.push(one(`step ${s.id}`, `${base}\n${s.do}`, agentOf(pb.spec.agent), true));
    }
    const recorded = this.o.store.auditOf(['step.context'], { task }).map((r) => ({ at: r.at, ...(r.data as StepContext) }));
    return { task, title: t.title, service: svc ?? null, ...(svc ? { serviceTitle: tree.nodes.get(serviceNode(svc))?.title ?? svc } : {}), scratch: taskNode(task), calls, recorded, nodes };
  }

  /** The Tokens tab: what the recorded calls were given, by part, in the last days. */
  breakdown(days: number) {
    const sum = ZERO();
    const byRole = new Map<string, ReturnType<typeof ZERO>>();
    for (const r of this.o.store.auditOf(['step.context'], { sinceMs: this.now - days * 86_400_000 })) {
      const d = r.data as StepContext;
      if (!byRole.has(d.role)) byRole.set(d.role, ZERO());
      for (const x of [sum, byRole.get(d.role)!]) {
        x.calls++; x.over += d.over ? 1 : 0;
        for (const k of ['instructions', 'ticket', 'knowledge', 'tools', 'history', 'total'] as const) x[k] += d.tokens[k];
      }
    }
    return { days, ...sum, roles: [...byRole.entries()].map(([role, x]) => ({ role, ...x })), budget: knowledgeBudget(this.o.catalogue(), this.o.workspace) };
  }

  async sync(service?: string) {
    if (!this.o.docs) throw new KnowledgeError(409, 'the docs import does not run in this process');
    if (service && !this.tree().services.has(service)) throw new KnowledgeError(404, `no service ${service} in this profile`);
    return this.o.docs.tick({ ...(service ? { service } : {}), force: true });
  }
}
