/**
 * Connections → Repositories (SPEC §5.20.5): every repository the profile knows, from the gitea Intakes (each repository
 * they list or read) and the Services (their docs), with its roles, owner, access and last read. Plain code over the
 * resources and what the pollers and the docs import recorded; nothing is asked outside.
 */
import { intakeRepositories, type Catalogue, type Credential, type Entry, type Intake, type Service, type Workspace } from '@devops-operator/resources';
import type { KnowledgeTree } from './knowledge.js';

export type RepoRole = 'tickets' | 'knowledge' | 'skills' | 'knowledge-base';

export interface RepoOwner {
  /** A node of the knowledge tree (`org:<name>`, `service:<name>`), or none when the tree has no company. */
  node?: string;
  /** Its words: "team platform", "service billing", "company acme". */
  label: string;
  /** set (the repository names it), service (a Service lists the repository), company (the default). */
  how: 'set' | 'service' | 'company' | 'none';
}

/**
 * Where one role of a repository comes from: its own entry in the Intake the row edits (`entry`: what Edit changes),
 * another Intake that lists it too (`intake`) or a Service that reads its docs (`service`). The last two are changed there.
 */
export interface RoleFrom {
  kind: 'entry' | 'intake' | 'service';
  /** The Intake or Service document. */
  name: string;
  /** In words: "set on its entry in Intake gitea", "from Intake ops", "its Service billing lists it". */
  text: string;
  /** Where it is changed. */
  href: string;
}

export interface RepoRow {
  /** `owner/name` */
  repo: string;
  host: 'gitea' | 'github' | 'bitbucket';
  /** The roles it has, whatever gives them (the chips). */
  roles: RepoRole[];
  /** Each role's sources: an `entry` one is the row's own (Edit), the rest come from elsewhere and are changed there. */
  from: Partial<Record<RepoRole, RoleFrom[]>>;
  owner: RepoOwner;
  access: 'read' | 'read/write';
  /** Why the access is what it is, in words. */
  accessWhy: string;
  /** The Intake document that lists it, and the name it is read as (its tickets' source). */
  intake?: { doc: string; as: string; shared: boolean; listed: boolean; index: number; enabled: boolean; labels: string[] };
  /** The Services whose docs come from it. */
  services: string[];
  /** The last read: of its issues (the intake's poller) or of its docs (the import), whichever is newer. */
  last?: { what: 'issues' | 'docs'; at: number; ok: boolean; commit?: string; error?: string };
  /** Where it is changed in the dashboard. */
  settings: string;
  /** The Credential that gives the access: the intake's, else the one its Service reads it with. */
  credential?: string;
}

export interface RepoConnection {
  /** The Intake document. */
  name: string;
  /** gitea, or github (knowledge bases only). */
  host: 'gitea' | 'github';
  shared: boolean;
  credential?: string;
  /** Repositories it reads. */
  repos: number;
  /** The old one-repository form (`repository`): converting it to a list keeps its name as `as`. */
  single: boolean;
}

const lc = (s: string) => s.toLowerCase();

/**
 * The gitea (and github) Intake documents this workspace takes: its own, and the shared ones it lists (by name or a
 * repository's). A github Intake lists knowledge bases only.
 */
export function intakeDocuments(cat: Catalogue, workspace: string): Entry[] {
  const listed = (cat.find('Workspace', workspace)?.resource as Workspace | undefined)?.spec.intake ?? [];
  return cat.entries.filter((e) => {
    const t = e.kind === 'Intake' && e.resource ? (e.resource as Intake).spec.type : undefined;
    if (t !== 'gitea' && t !== 'github') return false;
    if (e.workspace === workspace) return true;
    if (e.workspace) return false;
    return listed.includes(e.name) || intakeRepositories(e.resource as Intake).some((r) => listed.includes(r.name));
  });
}

/** The company of the tree: the one node of level company, if there is exactly one. */
export function companyOf(tree: KnowledgeTree): string | undefined {
  const c = [...tree.nodes.values()].filter((n) => n.kind === 'company');
  return c.length === 1 ? c[0]!.id : undefined;
}

/** Whose a repository is (SPEC §5.20.2): what it names, else the Service that lists it, else the company. */
export function repoOwner(tree: KnowledgeTree, repo: string, set?: string): RepoOwner {
  const label = (id: string) => tree.labelOf(id);
  if (set) return { node: set, label: tree.has(set) ? label(set) : `${set} (not in the tree)`, how: 'set' };
  const svc = [...tree.services.entries()].find(([, s]) => (s.repos ?? []).some((r) => lc(r.repo) === lc(repo)));
  if (svc) return { node: `service:${svc[0]}`, label: label(`service:${svc[0]}`), how: 'service' };
  const co = companyOf(tree);
  return co ? { node: co, label: label(co), how: 'company' } : { label: 'the company (no company in the tree yet)', how: 'none' };
}

/** Is the repository in a list of `owner/name` and `owner/*`? */
export function inRepoList(list: string[] | undefined, repo: string): boolean {
  const r = lc(repo);
  return (list ?? []).some((x) => { const a = lc(x); return a.endsWith('/*') ? r.startsWith(a.slice(0, -1)) : a === r; });
}

/** One more source of a role: the role is on (once), the source listed (once per document). */
function addFrom(row: RepoRow, role: RepoRole, f: RoleFrom): void {
  if (!row.roles.includes(role)) row.roles.push(role);
  const xs = (row.from[role] ??= []);
  if (!xs.some((x) => x.kind === f.kind && x.name === f.name)) xs.push(f);
}

export function repositoriesView(o: {
  catalogue: Catalogue;
  workspace: string;
  tree: KnowledgeTree;
  /** The docs import's record per repository (`<host>:<owner/name>`). */
  docs?: { service: string; repo: string; at: number; ok: boolean; commit?: string; errors?: string[] }[];
  /** The pollers' last runs by id (`intake:gitea:<name>`). */
  polls?: { id: string; last: { at: number; ok: boolean; error: string | null } | null }[];
}): { repos: RepoRow[]; connections: RepoConnection[]; owners: { node: string; label: string }[] } {
  const { catalogue: cat, workspace: ws, tree } = o;
  const creds = cat.entries.filter((e) => e.kind === 'Credential' && e.resource && (e.workspace === ws || !e.workspace) && (e.resource as Credential).spec.type === 'gitea-token');
  const writes = (repo: string) => creds.find((c) => inRepoList((c.resource as Credential).spec.writeRepositories, repo));
  const rows = new Map<string, RepoRow>();
  const connections: RepoConnection[] = [];
  const docs = intakeDocuments(cat, ws);
  const listed = (cat.find('Workspace', ws)?.resource as Workspace | undefined)?.spec.intake ?? [];
  for (const e of docs) {
    const i = e.resource as Intake;
    const list = intakeRepositories(i);
    const host = i.spec.type === 'github' ? 'github' as const : 'gitea' as const;
    connections.push({ name: e.name, host, shared: !e.workspace, ...(i.spec.credential ? { credential: i.spec.credential } : {}), repos: list.length, single: !i.spec.repositories });
    const href = `#config/Intake/${encodeURIComponent(e.name)}${e.workspace ? '' : '/shared'}`;
    for (const r of list) {
      const key = `${host}:${lc(r.repository)}`;
      const have = rows.get(key);
      if (have) {
        // a second Intake that lists it too: its roles count (its tickets are read too), changed in that Intake
        for (const role of r.roles) addFrom(have, role, { kind: 'intake', name: e.name, text: `from Intake ${e.name}`, href });
        continue;
      }
      const w = host === 'gitea' ? writes(r.repository) : undefined;
      const tickets = host === 'gitea' && r.roles.includes('tickets');
      const poll = o.polls?.find((p) => p.id === `intake:gitea:${r.name}`)?.last;
      rows.set(key, {
        repo: r.repository, host, roles: [...r.roles], owner: repoOwner(tree, r.repository, r.owner),
        access: tickets || w ? 'read/write' : 'read',
        accessWhy: tickets ? `the intake's token writes its issues (comments, closing)${w ? `; Credential ${w.name} also writes there` : ''}` : w ? `Credential ${w.name} lists it in writeRepositories` : host === 'github' ? 'read only (contents: read)' : 'read only',
        intake: { doc: e.name, as: r.name, shared: !e.workspace, listed: !e.workspace ? listed.includes(e.name) || listed.includes(r.name) : true, index: r.index, enabled: r.enabled, labels: r.labels },
        services: [],
        ...(i.spec.credential ? { credential: i.spec.credential } : {}),
        ...(poll ? { last: { what: 'issues' as const, at: poll.at, ok: poll.ok, ...(poll.error ? { error: poll.error } : {}) } } : {}),
        settings: href,
        from: Object.fromEntries(r.roles.map((role) => [role, [{ kind: 'entry' as const, name: e.name, text: i.spec.repositories?.[r.index]?.roles ? `set on its entry in Intake ${e.name}` : `Intake ${e.name} reads its tickets (the default role)`, href }]])),
      });
    }
  }
  for (const [name, s] of tree.services as Map<string, Service['spec']>) {
    for (const r of s.repos ?? []) {
      const key = `${r.host}:${lc(r.repo)}`;
      const doc = o.docs?.find((d) => d.repo === `${r.host}:${r.repo}` || lc(d.repo) === key);
      const docLast = doc ? { what: 'docs' as const, at: doc.at, ok: doc.ok, ...(doc.commit ? { commit: doc.commit } : {}), ...(doc.errors?.length ? { error: doc.errors[0]! } : {}) } : undefined;
      const have = rows.get(key);
      if (have) {
        if (r.sync !== false) addFrom(have, 'knowledge', { kind: 'service', name, text: `its Service ${name} lists it`, href: `#config/Service/${encodeURIComponent(name)}` });
        have.services.push(name);
        if (docLast && (!have.last || docLast.at > have.last.at)) have.last = docLast;
        continue;
      }
      const w = r.host === 'gitea' ? writes(r.repo) : undefined;
      rows.set(key, {
        repo: r.repo, host: r.host, roles: r.sync === false ? [] : ['knowledge'], owner: repoOwner(tree, r.repo),
        from: r.sync === false ? {} : { knowledge: [{ kind: 'service', name, text: `its Service ${name} lists it`, href: `#config/Service/${encodeURIComponent(name)}` }] },
        access: w ? 'read/write' : 'read', accessWhy: w ? `Credential ${w.name} lists it in writeRepositories` : `read with Credential ${r.credential}`,
        services: [name], ...(docLast ? { last: docLast } : {}), settings: `#config/Service/${encodeURIComponent(name)}`, ...(r.credential ? { credential: r.credential } : {}),
      });
    }
  }
  const order: Record<string, number> = { tickets: 0, knowledge: 1, skills: 2, 'knowledge-base': 3 };
  for (const r of rows.values()) r.roles.sort((a, b) => order[a]! - order[b]!);
  // the nodes a repository may be owned by: the org units and services of the tree, top first
  const rank: Record<string, number> = { company: 0, department: 1, team: 2, service: 3 };
  const owners = [...tree.nodes.values()].filter((n) => n.kind in rank && !n.learned).sort((a, b) => rank[a.kind]! - rank[b.kind]! || a.name.localeCompare(b.name)).map((n) => ({ node: n.id, label: tree.labelOf(n.id) }));
  return { repos: [...rows.values()].sort((a, b) => a.repo.localeCompare(b.repo)), connections, owners };
}
