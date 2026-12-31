/**
 * One entity of the knowledge tree on a page of its own (SPEC §5.6.11): a company, department, team, service, or the
 * repositories, environments, cloud accounts, hosts, clusters and runners under them. Everything known about it in one
 * answer: where it sits (ancestors, children), what it is linked to (depends on, needed by, learned links), its counts
 * for the tiles, and ALL its facts grouped, filtered and paged. Read-only: no model call, nothing counted as read.
 */
import { DOCS_SERVICE } from './knowledge-doc-import.js';
import { groundText, KnowledgeError, type Fact, type KnowledgeStore, type LearnedOrigin, type StateStore } from '@devops-operator/state';
import { type KnowledgeTree, type NodeKind, serviceNode } from './knowledge.js';
import type { StepContext } from './operator.js';

export const NODE_KINDS: readonly NodeKind[] = ['company', 'department', 'team', 'service', 'repo', 'env', 'cloud', 'host', 'cluster', 'runner'];
/** The kinds that belong to a service and are shown with it (its satellites). */
const SATELLITE: readonly NodeKind[] = ['repo', 'env', 'cloud'];

/** The groups of the fact list, in their order. */
export const FACT_GROUPS = [
  ['identity', 'Identity and ownership'],
  ['architecture', 'Architecture and dependencies'],
  ['runbook', 'Runbooks and how-to'],
  ['environments', 'Environments'],
  ['decisions', 'Decisions and rules'],
  ['learned', 'Learned from tasks'],
] as const;
export type FactGroup = (typeof FACT_GROUPS)[number][0];
export const FACT_FILTERS = ['all', 'confirmed', 'proposed', 'learned', 'stale', 'doubt', 'archived'] as const;
export type FactFilter = (typeof FACT_FILTERS)[number];
/** A fact neither changed nor found still true for this long is "not checked for a while" (the filter `stale`, a mark on its row). */
export const STALE_MS = 90 * 86_400_000;

const word = (re: string) => new RegExp(`\\b(?:${re})\\b`, 'i');
const IDENTITY = word('owners?|owns|owned|ownership|on-?call|contact|maintain(?:s|ed|er|ers)?|responsible|lead|team|slack channel|escalat\\w*|pager|who');
const RUNBOOK = word('restart|roll ?back|rollout|runbook|how to|kubectl|helm|scale|recover\\w*|re-?run|fix|steps?|command|redeploy|drain|failover|backup|restore');
const DECISION = word('decided|decision|must|never|always|only|policy|rule|we chose|agreed|forbidden|not allowed|requires?|approval');
const ARCH = word('depends?|calls?|runs? on|uses|database|postgres|mysql|redis|queue|kafka|talks to|api|architecture|cluster|host|node|deploy(?:s|ed)? (?:to|on|through|via)|behind|proxy|ingress|storage|bucket|stack|written in|built with');
const ENV_WORDS = ['prod', 'production', 'staging', 'stage', 'dev', 'development', 'qa', 'test', 'sandbox', 'preview'];

/** The group of a fact: what the person chose (its topic) first, then where it came from, then its words. */
export function groupOf(f: Pick<Fact, 'text' | 'source' | 'node'> & { status?: Fact['status'] }, nodeKind?: NodeKind): FactGroup {
  // learned from a task and still waiting for a person: "Learned from tasks"; once confirmed it goes where its content
  // belongs (the Learned filter still finds it), so a tree that grew mostly by learning is not one long group
  if ((f.source.kind === 'learned' || (f.source.kind === 'agent' && f.source.task)) && f.status !== 'confirmed') return 'learned';
  const t = f.source.topic;
  if (t === 'contact') return 'identity';
  if (t === 'howto') return 'runbook';
  if (t === 'rule') return 'decisions';
  if (t === 'where') return 'architecture';
  if (nodeKind === 'env') return 'environments';
  if (IDENTITY.test(f.text)) return 'identity';
  if (RUNBOOK.test(f.text)) return 'runbook';
  if (DECISION.test(f.text)) return 'decisions';
  if (ARCH.test(f.text)) return 'architecture';
  return 'architecture';
}

/** The environments a fact is about: the env node it sits on, and the environment names its text says. */
export function envsOf(text: string, node: string, known: string[]): string[] {
  const out = new Set<string>();
  const m = /\/env:([^/]+)$/.exec(node);
  if (m) out.add(m[1]!);
  for (const e of new Set([...known, ...ENV_WORDS])) if (new RegExp(`(^|[^a-z0-9-])${e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9-])`, 'i').test(text)) out.add(e === 'production' ? 'prod' : e === 'development' ? 'dev' : e);
  return [...out];
}

/** The dashboard page of the work a fact or a learned item came from. */
function originHref(o: LearnedOrigin): string {
  return o.kind === 'task' ? `#task/${encodeURIComponent(o.ref)}` : o.kind === 'chat' ? `#chat/${encodeURIComponent(o.ref)}` : o.kind === 'cluster' ? `#knowledge/node/cluster/${encodeURIComponent(o.ref)}?tab=status` : o.kind === 'import' ? '#knowledge/transfer' : '#inbox/work';
}

export interface NodeQuery {
  below?: boolean; q?: string; filter?: FactFilter; group?: FactGroup; env?: string; offset?: number; limit?: number;
  /** When each fact was last found still true (a check's stamp, SPEC §5.6.19/§5.6.21): it counts as checked then. */
  verified?: Map<number, number>;
  /** How long a fact may go neither changed nor found still true before it is "not checked for a while"; default 90 days. */
  staleMs?: number;
}

/** The answers of a claim for the page: grounds in words, each with whether it holds. */
function claimView(f: Fact) {
  const c = f.source.claim!;
  return {
    ...(c.said ? { said: c.said } : {}), ...(c.from ? { from: c.from } : {}), ...(c.doubt ? { doubt: c.doubt } : {}), ...(c.sure ? { sure: c.sure } : {}),
    basis: (c.basis ?? []).map((g) => ({ kind: g.kind, text: groundText(g), ...('ok' in g ? { ok: g.ok } : {}) })),
  };
}

export interface NodeRef { id: string; kind: NodeKind; name: string; title: string }

/** Finds a node by kind and its name (or its whole id): `service/billing`, `team/payments`, `env/service:billing/env:prod`. */
export function resolveNode(tree: KnowledgeTree, kind: string, id: string): string {
  if (!NODE_KINDS.includes(kind as NodeKind)) throw new KnowledgeError(400, `kind is one of ${NODE_KINDS.join(', ')}`);
  const exact = tree.nodes.get(id);
  if (exact && exact.kind === kind) return exact.id;
  const hits = [...tree.nodes.values()].filter((n) => n.kind === kind && (n.name === id || n.id === `org:${id}` || n.id === `${kind}:${id}` || (kind === 'service' && n.id === serviceNode(id))));
  if (!hits.length) throw new KnowledgeError(404, `no ${kind} ${id} in this profile's knowledge tree`);
  return hits[0]!.id;
}

export function nodeView(o: { store: StateStore; know: KnowledgeStore; tree: KnowledgeTree; workspace: string; now: number }, kind: string, rawId: string, q: NodeQuery = {}) {
  const { tree, know, store, now } = o;
  const id = resolveNode(tree, kind, rawId);
  const n = tree.nodes.get(id)!;
  const ref = (x: string): NodeRef => { const m = tree.nodes.get(x)!; return { id: m.id, kind: m.kind, name: m.name, title: m.title }; };
  const counts = know.counts();
  const zero = { confirmed: 0, proposed: 0, chunks: 0 };
  const sum = (ids: string[]) => ids.reduce((a, x) => { const c = counts[x]; return c ? { confirmed: a.confirmed + c.confirmed, proposed: a.proposed + c.proposed, chunks: a.chunks + c.chunks } : a; }, { ...zero });

  // the scope of the list: the node and what belongs to it (a service's repositories, environments, cloud accounts);
  // with `below`, every node under it (the teams and services of a department, …)
  const subtree = tree.subtree(id);
  const own = [id, ...n.children.filter((c) => SATELLITE.includes(tree.nodes.get(c)?.kind as NodeKind))];
  const scope = q.below ? subtree : own;
  const ancestors = tree.ancestors(id).reverse().map(ref);
  const children = n.children.map((c) => tree.nodes.get(c)!).filter(Boolean).map((c) => ({ ...ref(c.id), counts: sum(tree.subtree(c.id)) }));
  // one level further (a company's teams under its departments, a team's services' …): the sphere's outer ring
  const grandchildren = n.children.flatMap((c) => (tree.nodes.get(c)?.children ?? []).map((g) => tree.nodes.get(g)!).filter((g) => g && !SATELLITE.includes(g.kind)).map((g) => ({ ...ref(g.id), via: c, counts: sum(tree.subtree(g.id)) }))).slice(0, 40);

  // the related nodes: its parent, depends on / needed by (services), the learned links ("runs-on", "calls", …)
  const related: (NodeRef & { rel: string; dir: 'out' | 'in'; counts: typeof zero })[] = [];
  const add = (x: string, rel: string, dir: 'out' | 'in') => { if (tree.nodes.has(x) && x !== id && !related.some((r) => r.id === x && r.rel === rel)) related.push({ ...ref(x), rel, dir, counts: sum(tree.subtree(x)) }); };
  if (n.parent) add(n.parent, 'parent', 'out');
  if (n.kind === 'service') {
    const spec = tree.services.get(n.name);
    for (const d of spec?.dependsOn ?? []) add(serviceNode(d), 'depends-on', 'out');
    for (const [name, s] of tree.services) if ((s.dependsOn ?? []).includes(n.name)) add(serviceNode(name), 'needed-by', 'in');
  }
  for (const e of tree.learnedEdges) {
    if (e.from === id) add(e.to, e.rel, 'out');
    else if (e.to === id) add(e.from, e.rel, 'in');
  }

  // owners: its own, else those of the nearest node above that has them
  let owners = n.owners ?? [];
  let ownersFrom: NodeRef | null = null;
  if (!owners.length) for (const a of tree.ancestors(id)) { const m = tree.nodes.get(a)!; if (m.owners?.length) { owners = m.owners; ownersFrom = ref(a); break; } }

  // every fact of the scope that is not retired; the environment names come from the services in the subtree
  const envNames = [...new Set(subtree.concat(tree.ancestors(id)).flatMap((x) => { const m = tree.nodes.get(x)!; return m.kind === 'service' ? tree.services.get(m.name)?.environments ?? [] : m.kind === 'env' ? [m.name] : []; }))];
  // Archived: the retired facts instead, each with Restore (the fact goes back as it was)
  const all = know.listFacts({ nodes: scope, status: q.filter === 'archived' ? ['retired'] : ['confirmed', 'proposed'], limit: 5000 });
  const kindOf = (node: string) => tree.nodes.get(node)?.kind;
  // a learned fact proposed to its team's repository (SPEC §5.20.4): "proposed in acme/platform#12"
  const inPr = new Map<number, { repo: string; number: number; url: string }>();
  for (const r of store.auditOf(['knowledge.memory-pr'], { sinceMs: now - 90 * 86_400_000 })) {
    const d = r.data as { repo: string; number: number; url: string; facts?: number[] };
    for (const fid of d.facts ?? []) inPr.set(fid, { repo: d.repo, number: d.number, url: d.url });
  }
  const rows = all.map((f) => {
    const group = groupOf(f, kindOf(f.node));
    const learned = f.source.kind === 'learned' || f.source.kind === 'agent';
    const origin = f.source.origin ? { kind: f.source.origin.kind, ref: f.source.origin.ref, ...(f.source.origin.title ? { title: f.source.origin.title } : {}), href: originHref(f.source.origin) }
      : f.source.task ? { kind: 'task' as const, ref: f.source.task, href: `#task/${encodeURIComponent(f.source.task)}` } : null;
    return {
      id: f.id, text: f.text, status: f.status, always: f.always, node: f.node, where: tree.labelOf(f.node), group,
      envs: envsOf(f.text, f.node, envNames), topic: f.source.topic ?? null,
      source: { kind: f.source.kind, by: f.source.by, ...(f.source.task ? { task: f.source.task } : {}), ...(f.source.note?.startsWith('src:') ? { note: f.source.note, evidence: (f.source.evidence ?? []).slice(0, 1) } : {}) }, origin,
      // who stands behind it: the person who confirmed it, or the person who wrote it (a person's fact counts at once)
      confirmedBy: f.status === 'confirmed' ? (f.decidedBy ?? (learned ? null : f.by)) : null,
      learned, confidence: typeof f.source.confidence === 'number' ? f.source.confidence : null,
      created: f.created, updated: f.updated, reads: f.reads, stale: now - Math.max(f.updated, q.verified?.get(f.id) ?? 0, f.source.claim?.sure?.at ?? 0) > (q.staleMs ?? STALE_MS),
      ...(f.source.claim ? { claim: claimView(f) } : {}),
      ...(f.expires && now > f.expires ? { expired: true } : {}),
      ...(f.status === 'proposed' && inPr.has(f.id) ? { pr: inPr.get(f.id) } : {}),
    };
  });
  const filter = q.filter ?? 'all';
  const words = (q.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const kept = rows.filter((f) => (filter === 'all' || filter === 'archived' || (filter === 'confirmed' && f.status === 'confirmed') || (filter === 'proposed' && f.status === 'proposed') || (filter === 'learned' && f.learned) || (filter === 'stale' && f.stale) || (filter === 'doubt' && !!f.claim?.doubt))
    && (!q.env || f.envs.includes(q.env)) && words.every((w) => `${f.text} ${f.where} F${f.id}`.toLowerCase().includes(w)));
  const order = FACT_GROUPS.map((g) => g[0]) as FactGroup[];
  const groups = FACT_GROUPS.map(([key, label]) => ({ key, label, count: kept.filter((f) => f.group === key).length }));
  const listed = kept.filter((f) => !q.group || f.group === q.group)
    .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || Number(b.always) - Number(a.always) || Number(a.status === 'proposed') - Number(b.status === 'proposed') || b.reads - a.reads || b.id - a.id);
  const limit = Math.max(1, Math.min(200, q.limit ?? 50));
  const offset = Math.max(0, q.offset ?? 0);
  const page = listed.slice(offset, offset + limit);

  // docs, tasks and findings: of the services in its subtree (a team's services; a repository node: only its own files)
  const services = [...new Set(subtree.map((x) => tree.nodes.get(x)!).filter((m) => m.kind === 'service' || SATELLITE.includes(m.kind)).map((m) => m.service ?? m.name))].filter((s) => tree.services.has(s) || tree.learnedServices.has(s));
  const repoOnly = n.kind === 'repo' ? /\/repo:(.+)$/.exec(id)?.[1] : undefined;
  const files = new Map<string, { service: string; repo: string; path: string; chunks: number; tokens: number }>();
  for (const s of services) for (const c of know.chunks({ service: s, limit: 5000 })) {
    if (repoOnly && c.repo !== repoOnly) continue;
    const k = `${s}\n${c.repo}\n${c.path}`;
    const f = files.get(k) ?? { service: s, repo: c.repo, path: c.path, chunks: 0, tokens: 0 };
    f.chunks++; f.tokens += c.tokens;
    files.set(k, f);
  }
  // a team repository's memory and skills (SPEC §5.20.4): the files with an item on a node of this subtree
  const inTree = new Set(subtree);
  const teamKeys = new Set<string>();
  for (const r of know.repos()) {
    if (!r.service.startsWith('.dop:')) continue;
    for (const c of know.chunks({ service: r.service, limit: 5000 })) {
      if (!inTree.has(c.node) || (repoOnly && c.repo !== repoOnly)) continue;
      teamKeys.add(r.service);
      const k = `${r.service}\n${c.repo}\n${c.path}`;
      const f = files.get(k) ?? { service: r.service, repo: c.repo, path: c.path, chunks: 0, tokens: 0 };
      f.chunks++; f.tokens += c.tokens;
      files.set(k, f);
    }
  }
  // the documents a person imported (Knowledge → Import, knowledge-doc-import.ts) on a node of this subtree
  if (!repoOnly) for (const c of know.chunks({ service: DOCS_SERVICE, limit: 5000 })) {
    if (!inTree.has(c.node)) continue;
    const k = `${DOCS_SERVICE}\n${c.repo}\n${c.path}`;
    const f = files.get(k) ?? { service: DOCS_SERVICE, repo: c.repo, path: c.path, chunks: 0, tokens: 0 };
    f.chunks++; f.tokens += c.tokens;
    files.set(k, f);
  }
  const repoStates = [...services, ...teamKeys].flatMap((s) => know.repos(s)).filter((r) => !repoOnly || r.repo === repoOnly);

  // recent tasks: the steps that used the knowledge of a service in the scope (90 days), and the tasks facts came from
  const svcInScope = new Set(services);
  const tasks = new Map<string, { task: string; title: string; state: string | null; at: number; steps: number; why: string }>();
  const taskOf = (key: string) => { const t = store.getTask(key); return t && t.workspace === o.workspace ? t : null; };
  for (const r of store.auditOf(['step.context'], { sinceMs: now - 90 * 86_400_000 })) {
    const d = r.data as StepContext;
    if (!r.task || !d.service || !svcInScope.has(d.service)) continue;
    const t = taskOf(r.task);
    if (!t) continue;
    const x = tasks.get(r.task) ?? { task: r.task, title: t.title, state: t.state ?? null, at: 0, steps: 0, why: `used ${d.service}` };
    x.steps++; x.at = Math.max(x.at, r.at);
    tasks.set(r.task, x);
  }
  for (const f of q.below ? all : know.listFacts({ nodes: subtree, status: ['confirmed', 'proposed'], limit: 5000 })) {
    const key = f.source.origin?.kind === 'task' ? f.source.origin.ref : f.source.task;
    if (!key || tasks.has(key)) continue;
    const t = taskOf(key);
    if (t) tasks.set(key, { task: key, title: t.title, state: t.state ?? null, at: f.created, steps: 0, why: `F${f.id} came from it` });
  }

  // the tiles
  const people = new Set<string>();
  for (const f of all) { if (f.decidedBy) people.add(f.decidedBy); if (f.source.kind === 'person' || f.source.kind === 'chat') people.add(f.source.by); }
  const learnedAts = [...rows.filter((f) => f.learned).map((f) => f.created), ...(n.learned ? [n.learned.at] : []), ...tree.learnedEdges.filter((e) => e.from === id || e.to === id).map((e) => e.at)];
  const confirmed = rows.filter((f) => f.status === 'confirmed');
  const sources = [...new Map(rows.filter((f) => f.origin).map((f) => [`${f.origin!.kind}:${f.origin!.ref}`, f.origin!])).values()];
  const spec = n.kind === 'service' ? tree.services.get(n.name) : undefined;
  return {
    entity: {
      ...ref(id), ...(spec?.description ? { description: spec.description } : {}), ...(n.service ? { service: n.service } : {}),
      owners, ownersFrom, environments: spec?.environments ?? [],
      ...(n.learned ? { learned: { at: n.learned.at, confidence: n.learned.confidence, sources: n.learned.sources.slice(0, 5).map((s) => ({ ...s, href: originHref(s) })) } } : {}),
    },
    ancestors, children, grandchildren, related,
    counts: {
      facts: rows.length, confirmed: confirmed.length, proposed: rows.length - confirmed.length,
      byPeople: confirmed.filter((f) => !f.learned).length, learned: rows.filter((f) => f.learned).length, stale: rows.filter((f) => f.stale).length,
      below: sum(subtree), here: sum(own),
      docs: { files: files.size, chunks: [...files.values()].reduce((a, f) => a + f.chunks, 0), repos: repoStates.length, failed: repoStates.filter((r) => !r.ok).length, sources: sources.length },
      tasks: tasks.size, people: people.size, owners: owners.length,
    },
    lastLearned: learnedAts.length ? Math.max(...learnedAts) : null,
    people: [...people].slice(0, 20),
    envs: [...new Set(rows.flatMap((f) => f.envs))],
    groups,
    facts: { items: page, total: listed.length, offset, limit, next: offset + limit < listed.length ? offset + limit : null, all: rows.length },
    query: { below: !!q.below, q: q.q ?? '', filter, group: q.group ?? null, env: q.env ?? null },
    docs: [...files.values()].sort((a, b) => b.chunks - a.chunks).slice(0, 50),
    repos: repoStates.map((r) => ({ service: r.service, repo: r.repo, ok: r.ok, at: r.at, files: r.files, chunks: r.chunks })),
    sources: sources.slice(0, 20),
    tasks: [...tasks.values()].sort((a, b) => b.at - a.at).slice(0, 10),
    services: [...svcInScope],
    at: now,
  };
}
