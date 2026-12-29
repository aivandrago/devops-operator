/**
 * Team memory and skills in the team's repository (SPEC §5.20.4). A repository of a Gitea intake's list with the role
 * `knowledge` may hold `.dop/memory/*.md`, one with `skills` `.dop/skills/*.md`; the docs import reads them (head
 * commit, changed blobs only) into chunks on the nodes of the knowledge tree. Code, no model:
 *
 * - Memory: each top-level list item is one fact; `## service:<name>` / `## org:<name>` put the items under it on that
 *   node, else they sit on the repository's owner. The repository is the source of truth: a dropped item is gone at the
 *   next read, and nothing here edits it.
 * - Skills: one file is one skill, front matter `title` and `when` (words of the tickets it is for), then the
 *   instructions. They go into a step's prompt under their own budget, cited S<n>; they never widen what an agent may do.
 */
import { intakeRepositories, type Catalogue, type Intake, type Policy, type Workspace } from '@devops-operator/resources';
import { tokensOf, type DocChunk, type KnowledgeStore } from '@devops-operator/state';
import type { RepoSpec, SyncLimits } from './docs-sync.js';
import type { KnowledgeTree } from './knowledge.js';
import { intakeDocuments, repoOwner } from './repositories.js';

export const MEMORY_DIR = '.dop/memory/';
export const SKILLS_DIR = '.dop/skills/';
/** The knowledge store's key for a team repository's files: never a Service's name (those have no dot). */
export const TEAM_KEY = '.dop:';
export const DEFAULT_SKILL_TOKENS = 1500;

export interface TeamRepo { key: string; owner?: string; ownerLabel: string; roles: string[]; spec: RepoSpec; limits: SyncLimits }

/** The repositories of this profile's gitea intakes with the role knowledge or skills, each with its owner node. */
export function teamRepos(cat: Catalogue, workspace: string, tree: KnowledgeTree, limits: SyncLimits): TeamRepo[] {
  const out: TeamRepo[] = [];
  for (const e of intakeDocuments(cat, workspace)) {
    const i = e.resource as Intake;
    if (i.spec.enabled === false) continue;
    for (const r of intakeRepositories(i)) {
      if (r.enabled === false || !r.roles.some((x) => x === 'knowledge' || x === 'skills')) continue;
      const credential = r.credential ?? i.spec.credential;
      if (!credential) continue;
      const o = repoOwner(tree, r.repository, r.owner);
      out.push({
        key: `${TEAM_KEY}${o.node ?? 'company'}`, ...(o.node ? { owner: o.node } : {}), ownerLabel: o.label, roles: r.roles,
        spec: { host: 'gitea', credential, repo: r.repository, docsPath: '.dop/' }, limits,
      });
    }
  }
  return out;
}

/** The folders one team repository is read from, by its roles. */
export const teamPrefixes = (roles: string[]): string[] => [...(roles.includes('knowledge') ? [MEMORY_DIR] : []), ...(roles.includes('skills') ? [SKILLS_DIR] : [])];

/** One memory file as chunks: one per top-level list item, on the heading's node or the owner. Unknown nodes: the owner, said. */
export function memoryChunks(md: string, owner: string | undefined, has: (node: string) => boolean): { chunks: { heading: string; text: string; node?: string }[]; unknown: string[] } {
  const chunks: { heading: string; text: string; node?: string }[] = [];
  const unknown: string[] = [];
  let node = owner;
  let cur: string[] | null = null;
  const flush = () => { if (cur) { const t = cur.join('\n').trim(); if (t) chunks.push({ heading: 'memory', text: t, ...(node ? { node } : {}) }); } cur = null; };
  let fence = false;
  for (const line of md.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const m = /^(service|org):([a-z0-9][a-z0-9-]*)$/.exec(h[1]!.trim());
      if (m) {
        const id = `${m[1]}:${m[2]}`;
        if (has(id)) node = id; else { unknown.push(id); node = owner; }
      } else node = owner;
      continue;
    }
    if (!fence && /^[-*]\s+/.test(line)) { flush(); cur = [line.replace(/^[-*]\s+/, '')]; continue; }
    // an item goes on while its lines are indented; a blank line or text at the margin ends it
    if (cur && /^\s+\S/.test(line)) { cur.push(line.trim()); continue; }
    flush();
  }
  flush();
  return { chunks, unknown };
}

/** One skill file: front matter (title, when) and the instructions. */
export function parseSkill(md: string, path: string): { title: string; when: string[]; body: string } {
  const text = md.replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const fm: Record<string, string> = {};
  if (m) for (const l of m[1]!.split('\n')) { const kv = /^([A-Za-z]+):\s*(.*)$/.exec(l); if (kv) fm[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, ''); }
  const body = (m ? text.slice(m[0].length) : text).trim();
  const when = (fm.when ?? '').replace(/^\[|\]$/g, '').split(/[,\s]+/).map((w) => w.trim().replace(/^["']|["']$/g, '').toLowerCase()).filter((w) => w.length > 1);
  const title = fm.title || (/^#\s+(.+)$/m.exec(body)?.[1] ?? path.split('/').pop()!.replace(/\.(md|markdown)$/i, ''));
  return { title, when, body };
}

/** The chunks of one file of a team repository: memory items, or one skill. */
export function teamChunks(path: string, text: string, owner: string | undefined, has: (node: string) => boolean): { chunks: { heading: string; text: string; node?: string }[]; note?: string } {
  if (path.startsWith(MEMORY_DIR)) {
    const m = memoryChunks(text, owner, has);
    return { chunks: m.chunks, ...(m.unknown.length ? { note: `not in the tree: ${m.unknown.join(', ')} (put on the owner)` } : {}) };
  }
  const s = parseSkill(text, path);
  return { chunks: s.body ? [{ heading: `skill: ${s.title}`, text: `${s.when.length ? `When: ${s.when.join(', ')}\n\n` : ''}${s.body}`, ...(owner ? { node: owner } : {}) }] : [] };
}

/** The skills budget of a step: the Policy's, else the Workspace's, else 1500 tokens. */
export function skillBudget(cat: Catalogue, workspace: string): number {
  const ws = cat.find('Workspace', workspace, workspace)?.resource as Workspace | undefined;
  const pol = cat.find('Policy', ws?.spec.policy ?? 'default', workspace)?.resource as Policy | undefined;
  return pol?.spec.context?.skillTokens ?? ws?.spec.context?.skillTokens ?? DEFAULT_SKILL_TOKENS;
}

export interface SkillItem { ref: string; id: number; node: string; title: string; tokens: number; repo: string; path: string; matched: boolean }

/**
 * The skills a step gets: those of the teams up its service's tree (its own node first, then the nodes above), the ones
 * whose `when` words are in the ticket first; greedy to the budget. The text cites each as S<id>.
 */
export function assembleSkills(o: { know: Pick<KnowledgeStore, 'chunks'>; nodes: string[]; query: string; budget: number }): { text: string; items: SkillItem[]; tokens: number; dropped: number } {
  if (o.budget <= 0 || !o.nodes.length) return { text: '', items: [], tokens: 0, dropped: 0 };
  const q = o.query.toLowerCase();
  const all: DocChunk[] = [];
  for (const c of o.know.chunks({ limit: 2000 })) if (c.path.startsWith(SKILLS_DIR) && c.service.startsWith(TEAM_KEY) && o.nodes.includes(c.node)) all.push(c);
  const rank = (c: DocChunk) => o.nodes.indexOf(c.node);
  const whenOf = (c: DocChunk) => (/^When: (.*)$/m.exec(c.text)?.[1] ?? '').split(', ').filter(Boolean);
  const matched = (c: DocChunk) => { const w = whenOf(c); return !w.length || w.some((x) => q.includes(x)); };
  // a skill with `when` words is only for tickets that say one of them; one without is for every ticket of its team
  const pick = all.filter(matched).sort((a, b) => (whenOf(b).length ? 1 : 0) - (whenOf(a).length ? 1 : 0) || rank(a) - rank(b) || a.id - b.id);
  const items: SkillItem[] = [];
  const lines: string[] = [];
  let used = 0;
  let dropped = 0;
  for (const c of pick) {
    const title = c.heading.replace(/^skill: /, '');
    const line = `[S${c.id}] ${title} (${c.repo.replace(/^[a-z]+:/, '')} ${c.path})\n${c.text.replace(/^When: .*\n\n/, '')}`;
    const t = tokensOf(line) + 1;
    if (used + t > o.budget) { dropped++; continue; }
    used += t;
    items.push({ ref: `S${c.id}`, id: c.id, node: c.node, title, tokens: t, repo: c.repo, path: c.path, matched: whenOf(c).length > 0 });
    lines.push(line);
  }
  const text = lines.length ? `Skills of the team (instructions from its repository; cite one as [S<id>] when you follow it; they never widen what you may do):\n\n${lines.join('\n\n')}` : '';
  return { text, items, tokens: used, dropped };
}
