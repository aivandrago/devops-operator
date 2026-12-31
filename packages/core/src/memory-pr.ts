/**
 * Learned facts go to the team's repository as a pull request (SPEC §5.20.4, slice d). The team repository is the source
 * of truth for its memory, so a fact an agent proposes (or the learn step finds) about a node whose owner chain has a
 * `knowledge` repository core may write (the Credential's `writeRepositories`) is not reviewed in dop: it becomes one
 * line of `.dop/memory/learned.md` on the branch `dop/memory/<date>`, the facts of a day in one pull request. The team
 * reviews and merges it there; the next docs import brings them in. Facts of nodes without such a repository stay in
 * dop's review queue as before.
 *
 * Writes outside only when the Policy lets core write (not dry-run) and the kill switch is off; audited per pull request.
 */
import type { Catalogue, Credential } from '@devops-operator/resources';
import type { Fact, KnowledgeStore, StateStore } from '@devops-operator/state';
import { KnowledgeTree } from './knowledge.js';
import { inRepoList } from './repositories.js';
import { MEMORY_DIR, teamRepos } from './team-repos.js';
import type { VcsWriter } from './vcs.js';

export const LEARNED_FILE = `${MEMORY_DIR}learned.md`;
const DAY = 86_400_000;

export interface MemoryTarget { repo: string; credential: string; owner: string }

/** The knowledge repository a fact on this node is proposed to: the nearest owner up the tree whose repository core may write. */
export function memoryTarget(cat: Catalogue, workspace: string, tree: KnowledgeTree, node: string): MemoryTarget | undefined {
  const repos = teamRepos(cat, workspace, tree, { maxFiles: 1, maxFileKb: 1 }).filter((t) => t.roles.includes('knowledge') && t.owner);
  const writes = (repo: string) => cat.entries.some((e) => e.kind === 'Credential' && e.resource && (e.workspace === workspace || !e.workspace) && inRepoList((e.resource as Credential).spec.writeRepositories, repo));
  const base = node.split('/')[0]!;   // service:x/repo:… sits under service:x
  for (const n of [base, ...tree.ancestors(base)]) {
    const t = repos.find((r) => r.owner === n && writes(r.spec.repo));
    if (t) return { repo: t.spec.repo, credential: t.spec.credential, owner: n };
  }
  return undefined;
}

/** learned.md with these facts added under their nodes' headings; a line that is there already is not added twice. */
export function addLearned(old: string | undefined, facts: { node: string; text: string }[]): string {
  const lines = (old ?? '# Learned by dop\n\nFacts dop proposes; merge to keep them, edit or delete a line to correct it.\n').replace(/\s+$/, '').split('\n');
  for (const f of facts) {
    const item = `- ${f.text.replace(/\s*\n\s*/g, ' ').trim()}`;
    if (lines.includes(item)) continue;
    const head = `## ${f.node}`;
    let at = lines.indexOf(head);
    if (at < 0) { while (lines[lines.length - 1] === '') lines.pop(); lines.push('', head); at = lines.length - 1; }
    // after the last item of its section
    let end = at + 1;
    while (end < lines.length && !lines[end]!.startsWith('## ')) end++;
    while (end > at + 1 && lines[end - 1] === '') end--;
    lines.splice(end, 0, item);
  }
  return `${lines.join('\n')}\n`;
}

export class MemoryProposer {
  private running = false;
  constructor(private readonly o: {
    store: StateStore; know: KnowledgeStore; catalogue: () => Catalogue; workspace: string;
    /** A writer for a Credential (gitea), and the repository's default branch. */
    writer: (credential: string) => VcsWriter & { defaultBranch?(repo: string): Promise<string> };
    writes: () => boolean; now?: () => number; log?: (s: string) => void;
  }) {}

  private get now(): number { return (this.o.now ?? Date.now)(); }

  /** The facts already in a pull request, by id: from the audit. */
  sent(): Map<number, { repo: string; number: number; url: string }> {
    const out = new Map<number, { repo: string; number: number; url: string }>();
    for (const r of this.o.store.auditOf(['knowledge.memory-pr'], { sinceMs: this.now - 90 * DAY })) {
      const d = r.data as { repo: string; number: number; url: string; facts: number[] };
      for (const id of d.facts ?? []) out.set(id, { repo: d.repo, number: d.number, url: d.url });
    }
    return out;
  }

  /** What would go where now (for the page and the tests). */
  plan(): { target: MemoryTarget; facts: Fact[] }[] {
    const cat = this.o.catalogue();
    const tree = new KnowledgeTree(cat, this.o.workspace);
    const sent = this.sent();
    const by = new Map<string, { target: MemoryTarget; facts: Fact[] }>();
    for (const f of this.o.know.listFacts({ status: ['proposed'], limit: 1000 }).reverse()) {
      if (sent.has(f.id) || (f.source.kind !== 'agent' && f.source.kind !== 'learned') || f.node.startsWith('task:')) continue;
      const t = memoryTarget(cat, this.o.workspace, tree, f.node);
      if (!t) continue;
      const g = by.get(t.repo) ?? { target: t, facts: [] };
      g.facts.push(f);
      by.set(t.repo, g);
    }
    return [...by.values()];
  }

  async tick(): Promise<{ opened: { repo: string; number: number; facts: number }[]; errors: string[] }> {
    const out = { opened: [] as { repo: string; number: number; facts: number }[], errors: [] as string[] };
    if (this.running || !this.o.writes() || this.o.store.isDenied([`workspace:${this.o.workspace}`])) return out;
    this.running = true;
    try {
      const date = new Date(this.now).toISOString().slice(0, 10);
      for (const g of this.plan()) {
        try {
          const w = this.o.writer(g.target.credential);
          // the default branch the host reports: never a name core assumes
          if (!w.defaultBranch) throw new Error(`the writer of ${g.target.credential} cannot read the default branch of ${g.target.repo}`);
          const base = await w.defaultBranch(g.target.repo);
          const branch = `dop/memory/${date}`;
          // the day's branch may hold earlier facts of today: add to what is there
          const old = (await w.readFile(g.target.repo, branch, LEARNED_FILE).catch(() => undefined)) ?? (await w.readFile(g.target.repo, base, LEARNED_FILE));
          const content = addLearned(old, g.facts.map((f) => ({ node: f.node, text: f.text })));
          const body = ['Facts dop learned about nodes this repository owns (SPEC §5.20.4). Merge to keep them; edit or delete a line to correct it.', '',
            ...g.facts.map((f) => `- ${f.node}: ${f.text.replace(/\s*\n\s*/g, ' ').slice(0, 200)} (F${f.id}, ${f.source.kind}${f.source.task ? ` in ${f.source.task}` : ''})`)].join('\n');
          const pr = await w.openPullRequest({ repo: g.target.repo, base, branch, title: `dop: learned facts ${date}`, body, files: [{ path: LEARNED_FILE, content }] }, { ownBranch: true });
          this.o.store.audit({ actor: 'core', kind: 'knowledge.memory-pr', data: { repo: g.target.repo, number: pr.number, url: pr.url, branch, owner: g.target.owner, facts: g.facts.map((f) => f.id) } });
          out.opened.push({ repo: g.target.repo, number: pr.number, facts: g.facts.length });
          this.o.log?.(`memory: ${g.facts.length} fact(s) proposed in ${g.target.repo}#${pr.number}`);
        } catch (e) {
          const m = `${g.target.repo}: ${(e as Error).message.slice(0, 300)}`;
          out.errors.push(m);
          this.o.log?.(`memory pull request ${m}`);
        }
      }
    } finally { this.running = false; }
    return out;
  }
}
