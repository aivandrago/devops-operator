/**
 * The sign-in a playbook step uses for a code host when it names none (SPEC §8.1): the agent's own git connection.
 * A `checkout` or a pull-request `output` without `credential` takes the one credential of that host the agent of the
 * playbook holds (Gitea: through a granted ToolServer or in its credentials; GitHub: in its credentials, the only ones
 * the broker mints a token of for its tasks). Its scope is what the agent may touch there: the
 * credential's repositories (reads) and writeRepositories (pull requests, pushes), narrowed by the grant's own
 * repositories. Pure: the caller looks the resources up.
 */
import type { Agent, Credential, ToolServer } from './kinds.js';
import { globMatch } from './glob.js';

export type GitHost = 'github' | 'gitea';

/** The credential types a host's checkout and pull requests sign in with (refs.ts and core checkout). */
export const GIT_CREDENTIAL_TYPES: Record<GitHost, Credential['spec']['type'][]> = {
  gitea: ['gitea-token'],
  github: ['github-app', 'github-token'],
};

export interface GitSignIn {
  host: GitHost;
  credential: string;
  /** The granted ToolServer the credential comes through, when it is one (else it is in the agent's credentials). */
  server?: string;
  /** What the agent may read there: undefined = every repository the credential allows (it lists none). */
  read?: string[];
  /** What it may write (pull requests, pushes): undefined = as read (a GitHub credential without writeRepositories). */
  write?: string[];
}

export type GitLookup = {
  server: (name: string) => ToolServer['spec'] | undefined;
  credential: (name: string) => Credential['spec'] | undefined;
};

/** Is owner/name in a list of owner/name, owner/* and bare names (a GitHub App lists names)? Case does not matter. */
export function repoInList(list: string[], repo: string): boolean {
  const r = repo.toLowerCase();
  const name = r.split('/')[1] ?? r;
  return list.some((x) => { const g = x.toLowerCase(); return globMatch(g, r) || (!g.includes('/') && globMatch(g, name)); });
}

/** A list narrowed to a grant's repositories: the grant's names the list allows (no grant: the list). */
function narrowed(list: string[] | undefined, only: string[] | undefined): string[] | undefined {
  if (!only?.length) return list;
  return list ? only.filter((x) => repoInList(list, x)) : only;
}

/**
 * The agent's sign-ins for a host: every credential of a fitting type it holds, once each (a granted server's first).
 * The step takes it when there is exactly one.
 */
export function agentGitSignIns(agent: Agent['spec'], host: GitHost, look: GitLookup): GitSignIn[] {
  const types = GIT_CREDENTIAL_TYPES[host];
  const out = new Map<string, { server?: string; only: (string[] | undefined)[] }>();
  for (const t of agent.tools ?? []) {
    const srv = look.server(t.server);
    const c = srv?.credential;
    const spec = c ? look.credential(c) : undefined;
    if (!c || !spec || !types.includes(spec.type)) continue;
    // a GitHub token is minted by the broker only for a credential the agent holds itself
    if (host === 'github' && !(agent.credentials ?? []).includes(c)) continue;
    const x = out.get(c) ?? { server: t.server, only: [] };
    x.only.push(t.repositories);
    out.set(c, x);
  }
  for (const c of agent.credentials ?? []) {
    const spec = look.credential(c);
    if (!spec || !types.includes(spec.type) || out.has(c)) continue;
    out.set(c, { only: [undefined] });
  }
  return [...out.entries()].map(([credential, x]) => {
    const spec = look.credential(credential)!;
    // one grant that does not narrow gives the whole credential; otherwise the union of what the grants name
    const only = x.only.some((o) => !o?.length) ? undefined : [...new Set(x.only.flatMap((o) => o!))];
    const read = narrowed(spec.repositories?.length ? spec.repositories : undefined, only);
    const writeList = spec.writeRepositories ?? (host === 'gitea' ? [] : undefined);
    const write = writeList ? narrowed(writeList, only) : read;
    return { host, credential, ...(x.server ? { server: x.server } : {}), ...(read ? { read } : {}), ...(write ? { write } : {}) };
  });
}

/** The one sign-in of the host the agent holds, or why there is none to take. */
export function agentGitSignIn(agentName: string, agent: Agent['spec'], host: GitHost, look: GitLookup): { signIn: GitSignIn } | { error: string } {
  const all = agentGitSignIns(agent, host, look);
  const H = host === 'gitea' ? 'Gitea' : 'GitHub';
  if (!all.length) return { error: `agent ${agentName} has no ${H} connection to sign in with: give it one (Agent ${agentName} → Connections), or name the step's credential` };
  if (all.length > 1) return { error: `agent ${agentName} holds ${all.length} ${H} sign-ins (${all.map((s) => s.credential).join(', ')}): keep one ${H} connection for the agent, or name the step's credential` };
  return { signIn: all[0]! };
}

/** Why the sign-in may not read (or write) the repository, naming where to add it; undefined when it may. */
export function gitScopeRefused(agentName: string, s: GitSignIn, repo: string, write: boolean): string | undefined {
  const list = write ? s.write : s.read;
  if (list === undefined) return undefined;
  if (repoInList(list, repo)) return undefined;
  const conn = s.server ?? s.credential;
  return `${repo} is not in the repositories agent ${agentName} may ${write ? 'write in' : 'read'} through ${conn}${list.length ? ` (${list.join(', ')})` : ''}: add it in Agent ${agentName} → Connections → ${conn}${write ? ' (write)' : ''}`;
}
