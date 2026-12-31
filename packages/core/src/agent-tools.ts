/**
 * An agent's tools as switches (owner 2026-12-28): every
 * ToolServer of the profile, and the built-in ones it does not have yet (the GitHub CLI of the workers' toolbox, the
 * cluster dop runs in), is one row with a plain line of what it gives and a switch Off / Read / Read + write. Nothing is
 * typed: Read is the server's tools of tier R, Read + write adds its W0 and W1 tools (X never). Writes still go
 * through their tier when they run: W1 waits for a person. A switch is an ordinary Agent change through the normal
 * config save: giving more is a proposal that waits for Approve.
 *
 * Optional scope: "only these repositories" on a grant (`spec.tools[].repositories`), inside what the server's
 * credential allows. Core narrows the gitea tools and the GitHub App token of the agent's worker to them.
 */
import { globMatch, type Agent, type Credential, type ToolServer } from '@devops-operator/resources';

export type ToolLevel = 'off' | 'read' | 'write' | 'custom';
export type SignInKind = 'github' | 'gitea' | 'kubernetes' | 'aws' | 'gcloud';

export interface AgentToolRow {
  /** The ToolServer's name (a built-in one: the name it gets when it is added). */
  server: string;
  type: ToolServer['spec']['type'];
  title: string;
  /** One plain line: what it gives. */
  line: string;
  level: ToolLevel;
  /** The current allow list of the agent for it ([] when off). */
  allow: string[];
  /** The presets: the tools Read gives, and what Read + write adds. */
  read: string[];
  write: { name: string; tier: string }[];
  /** Not in the profile yet: switching it on adds the ToolServer first (from dop's own template). */
  builtin?: boolean;
  /** The sign-in it uses, and whether it is there. */
  signIn?: { kind: SignInKind; label: string; credential?: string; state: 'ok' | 'missing' | 'failing'; reason?: string; cli?: string; connect: string };
  /** Only these repositories (the grant's), and what can be picked: inside what the credential allows. */
  scope?: { credential: string; allows: string[]; only: string[] | null; choices: string[] };
  /** A proposal of this agent (or of the server to add) waits: its id and the level it gives. */
  pending?: { id: number; level: ToolLevel; allow?: string[]; repositories?: string[]; from?: ToolLevel; mayApprove?: boolean; stale?: boolean };
  /** No write tools on this server, but other servers of the same system have some: their names (owner 2026-12-29). */
  writeIn?: string[];
}

const SIGN_IN: Record<SignInKind, { label: string; cli?: string; connect: string }> = {
  github: { label: 'GitHub', cli: 'gh', connect: '#connect/github' },
  gitea: { label: 'Gitea', connect: '#connect/gitea' },
  kubernetes: { label: 'cluster', cli: 'kubectl', connect: '#connect/kubernetes' },
  aws: { label: 'AWS', cli: 'aws', connect: '#connect/aws' },
  gcloud: { label: 'Google Cloud', cli: 'gcloud', connect: '#connections/sign-ins/cloud' },
};
/** Credential types an agent's worker may hold (refs.ts CORE_ONLY are held by core only). */
const CORE_ONLY = new Set(['atlassian-token', 'slack-bot', 'anthropic-api', 'linear-token', 'gitea-token', 'alertmanager-auth', 'db-login', 'monitoring-auth', 'model-api', 'datadog-auth']);
/** Server types whose tools run in the agent's worker: the worker needs the server's credential among the agent's. */
const IN_WORKER = new Set<ToolServer['spec']['type']>(['cli', 'mcp-stdio']);
/** Credential types whose `repositories` core narrows for a grant (the GitHub App token, the gitea tools). */
const NARROWS = new Set(['github-app', 'gitea-token']);

/** Read: the tools of tier R; write: those of W0 and W1 (X is never given by a switch). */
export function presetOf(spec: ToolServer['spec']): { read: string[]; write: { name: string; tier: string }[] } {
  return {
    read: spec.tools.filter((t) => t.tier === 'R').map((t) => t.name),
    write: spec.tools.filter((t) => t.tier === 'W0' || t.tier === 'W1').map((t) => ({ name: t.name, tier: t.tier })),
  };
}

/** Which switch an allow list is: off, read, read + write, or custom (anything else: the Advanced form). */
export function levelOf(allow: string[] | undefined, spec: ToolServer['spec']): ToolLevel {
  if (!allow || !allow.length) return 'off';
  const p = presetOf(spec);
  // a tool is given whole only when an allow entry covers it (get_pull_request does not give all of get_*)
  const picked = new Set(spec.tools.filter((t) => allow.some((a) => a === t.name || globMatch(a, t.name))).map((t) => t.name));
  if (allow.some((a) => !spec.tools.some((t) => a === t.name || globMatch(a, t.name)))) return 'custom';
  const same = (xs: string[]) => xs.length === picked.size && xs.every((x) => picked.has(x));
  if (p.read.length && same(p.read)) return 'read';
  if (p.write.length && same([...p.read, ...p.write.map((w) => w.name)])) return 'write';
  return 'custom';
}

/** The allow list of a level (null: off). */
export function allowOf(level: 'off' | 'read' | 'write', spec: ToolServer['spec']): string[] | null {
  if (level === 'off') return null;
  const p = presetOf(spec);
  return level === 'read' ? p.read : [...p.read, ...p.write.map((w) => w.name)];
}

/** Is owner/name in a list of owner/name and owner/* (case does not matter)? */
const inRepos = (list: string[], x: string) => list.some((a) => globMatch(a.toLowerCase(), x.toLowerCase()));
const programs = (spec: ToolServer['spec']) => new Set(spec.tools.flatMap((t) => String(t.match ?? '').split('|').map((m) => m.trim().split(/\s+/)[0] ?? '')).filter(Boolean));
const hostIn = (spec: ToolServer['spec'], re: RegExp) => (spec.egress ?? []).some((h) => re.test(h)) || re.test(spec.url ?? '');

/** The sign-in a server needs, by its credential's type or, without one, by what it runs. */
export function signInKind(spec: ToolServer['spec'], cred?: Credential['spec']): SignInKind | undefined {
  const t = cred?.type;
  if (t === 'github-app' || t === 'github-token' || (t === 'host-config' && cred?.fromHostConfig?.tool === 'gh')) return 'github';
  if (t === 'gitea-token' || spec.type === 'gitea') return 'gitea';
  if (t === 'kubeconfig' || (t === 'host-config' && cred?.fromHostConfig?.tool === 'kubectl')) return 'kubernetes';
  if (t === 'aws-sts' || (t === 'host-config' && cred?.fromHostConfig?.tool === 'aws')) return 'aws';
  if (t === 'gcp-impersonation' || (t === 'host-config' && cred?.fromHostConfig?.tool === 'gcloud')) return 'gcloud';
  if (spec.type !== 'cli' && spec.type !== 'mcp-stdio' && spec.type !== 'mcp-http') return undefined;
  const p = programs(spec);
  if (p.has('gh') || hostIn(spec, /(^|\.)github\.com$|githubcopilot\.com|api\.github\.com/i)) return 'github';
  if (p.has('kubectl') || p.has('helm')) return 'kubernetes';
  if (p.has('aws')) return 'aws';
  if (p.has('gcloud')) return 'gcloud';
  return undefined;
}

/** Name → title, and one plain line of what it gives. */
export function describeServer(name: string, spec: ToolServer['spec']): { title: string; line: string } {
  const p = programs(spec);
  const reads = presetOf(spec).read;
  const generic = reads.length ? `reads with ${reads.slice(0, 5).join(', ')}${reads.length > 5 ? '…' : ''}` : 'no read-only tools';
  switch (spec.type) {
    case 'kubernetes': return { title: 'Kubernetes', line: `Kubernetes: list and read objects, logs and events of ${spec.cluster ? `the cluster ${spec.cluster}` : 'the cluster dop runs in'}` };
    case 'gitea': return { title: 'Gitea', line: 'Gitea: read repositories, pull requests, issues and CI runs and their logs' };
    case 'monitoring': return { title: 'Monitoring', line: 'Monitoring: PromQL, LogQL and Grafana reads' };
    case 'ssh': return { title: 'SSH', line: `SSH: commands on ${spec.ssh?.hosts.length ?? 0} ${spec.ssh?.hosts.length === 1 ? 'server' : 'servers'}, each with its tier` };
    case 'postgres': case 'mysql': return { title: 'Database', line: `Database (${spec.type}): SQL reads; changes after approval` };
    case 'a2a': return { title: 'Another agent', line: 'Another agent (A2A): ask it questions' };
    case 'mcp-http': case 'mcp-stdio': {
      if (signInKind(spec) === 'github') return { title: 'GitHub (MCP)', line: 'GitHub MCP: read pull requests, issues and CI runs' };
      return { title: `MCP: ${name}`, line: `MCP server: ${generic}` };
    }
    default: {
      if (p.has('gh')) return { title: 'GitHub CLI', line: 'GitHub CLI: read pull requests, issues, CI runs and logs' };
      if (p.has('kubectl')) return { title: 'kubectl', line: 'kubectl: read cluster objects and logs' };
      if (p.has('terraform')) return { title: 'Terraform', line: 'Terraform: plan and read the state' };
      if (p.has('aws')) return { title: 'AWS CLI', line: 'AWS CLI: read the account\'s resources' };
      if (p.has('git')) return { title: 'git', line: 'git: clone and read repositories' };
      return { title: name, line: `${[...p].slice(0, 3).join(', ') || 'CLI'}: ${generic}` };
    }
  }
}

const GH_DENY = ['git push --force', 'git push --force-with-lease', 'git push -f', 'git push +*', 'git push --delete', 'git push --mirror',
  'git -c', 'git --config*', 'git --config-env*', 'git --upload-pack*', 'git --receive-pack*', 'git clone -u', 'git ls-remote -u', 'git --template*', 'git --ext-diff', 'git --output*', 'git --exec*',
  'gh api', 'gh auth', 'gh secret', 'gh repo delete', 'gh workflow'];

/**
 * dop's own tool servers, offered as rows while the profile has none of their kind: the GitHub CLI (gh and git in the
 * workers' toolbox image) and the cluster dop runs in (read-only). Switching one on adds it with this spec.
 */
export function builtinServers(credential?: string): { name: string; spec: ToolServer['spec'] }[] {
  return [
    {
      name: 'github-cli',
      spec: {
        type: 'cli', image: 'dop-toolbox', ...(credential ? { credential } : {}),
        egress: ['github.com', 'api.github.com', 'codeload.github.com', 'objects.githubusercontent.com'],
        tools: [
          { name: 'read', match: 'gh run view * | gh run list * | gh pr view * | gh pr list * | gh pr checks * | gh pr diff * | gh repo view * | gh issue view * | gh issue list *', tier: 'R' },
          { name: 'clone', match: 'git clone https://github.com/* * | gh repo clone *', tier: 'R' },
          { name: 'inspect', match: 'git status * | git diff * | git log * | git show * | git branch * | git rev-parse * | git ls-files *', tier: 'R' },
          { name: 'branch', match: 'git checkout -b * | git switch -c * | git checkout * | git switch *', tier: 'W0' },
          { name: 'commit', match: 'git add * | git commit -m * | git restore * | git config user.* *', tier: 'W0' },
          { name: 'push', match: 'git push -u origin * | git push origin *', tier: 'W0' },
          { name: 'pr', match: 'gh pr create * | gh pr comment *', tier: 'W0' },
          { name: 'merge', match: 'gh pr merge *', tier: 'W1' },
        ],
        deny: GH_DENY,
      },
    },
    { name: 'cluster', spec: { type: 'kubernetes', tools: ['list', 'get', 'describe', 'logs', 'events'].map((name) => ({ name, tier: 'R' as const })) } },
  ];
}

export interface RowsInput {
  agent: Agent['spec'];
  servers: Map<string, ToolServer['spec']>;
  creds: Map<string, Credential['spec']>;
  /** The state of a credential (Settings → Access), from the services view. */
  credState: (name: string) => { state: string; reason?: string } | undefined;
  /** Repositories the profile works with (Connections → Repositories), by host kind. */
  repos?: { repo: string; host: string }[];
  /** A pending proposal of this agent: its tool grants. */
  pending?: { id: number; tools: Agent['spec']['tools'] };
  /** Pending proposals of new ToolServers (a built-in being added), by name. */
  pendingServers?: Map<string, number>;
}

/** The credential a built-in server would use: the one sign-in of its kind the profile has (ok first). */
function builtinCredential(i: RowsInput, kind: SignInKind): string | undefined {
  const fit = [...i.creds.entries()].filter(([, c]) => !CORE_ONLY.has(c.type) && signInKind({ type: 'cli', tools: [{ name: 'x', tier: 'R' }] }, c) === kind);
  const ok = fit.filter(([n]) => i.credState(n)?.state === 'ok');
  return (ok[0] ?? fit[0])?.[0];
}

/** Every row of an agent's Tools: its profile's servers (granted first), then the built-in ones it lacks. */
export function agentToolRows(i: RowsInput): AgentToolRow[] {
  const grants = new Map((i.agent.tools ?? []).map((t) => [t.server, t]));
  const rows: AgentToolRow[] = [];
  const row = (name: string, spec: ToolServer['spec'], builtin: boolean): AgentToolRow => {
    const g = grants.get(name);
    const p = presetOf(spec);
    const d = describeServer(name, spec);
    const cred = spec.credential ? i.creds.get(spec.credential) : undefined;
    const kind = signInKind(spec, cred);
    const r: AgentToolRow = { server: name, type: spec.type, title: d.title, line: d.line, level: levelOf(g?.allow, spec), allow: g?.allow ?? [], read: p.read, write: p.write, ...(builtin ? { builtin: true } : {}) };
    if (kind) {
      const s = SIGN_IN[kind];
      const st = spec.credential ? (cred ? i.credState(spec.credential) : undefined) : undefined;
      const state: 'ok' | 'missing' | 'failing' = !spec.credential || !cred ? 'missing' : st?.state === 'unset' ? 'missing' : st?.state === 'failing' ? 'failing' : 'ok';
      r.signIn = { kind, label: s.label, ...(spec.credential ? { credential: spec.credential } : {}), state, ...(state !== 'ok' && st?.reason ? { reason: st.reason } : !cred && spec.credential ? { reason: `there is no Credential ${spec.credential}` } : {}), ...(s.cli ? { cli: s.cli } : {}), connect: s.connect };
      // kubernetes reads with the pod's service account, or through the DOP Cluster Agent: no sign-in
      if (spec.type === 'kubernetes') delete r.signIn;
    }
    if (cred && spec.credential && NARROWS.has(cred.type) && cred.repositories?.length) {
      const allows = cred.repositories;
      const host = cred.type === 'gitea-token' ? 'gitea' : 'github';
      const inside = (x: string) => inRepos(allows, x);
      const choices = [...new Set([...allows.filter((a) => !a.includes('*')), ...(i.repos ?? []).filter((x) => x.host === host && inside(x.repo)).map((x) => x.repo)])].sort();
      r.scope = { credential: spec.credential, allows, only: g?.repositories?.length ? g.repositories : null, choices };
    }
    if (i.pending) {
      const pg = (i.pending.tools ?? []).find((t) => t.server === name);
      const lv = levelOf(pg?.allow, spec);
      if (lv !== r.level || JSON.stringify(pg?.repositories ?? null) !== JSON.stringify(g?.repositories ?? null)) r.pending = { id: i.pending.id, level: lv, allow: pg?.allow ?? [], ...(pg?.repositories ? { repositories: pg.repositories } : {}) };
    }
    if (builtin && i.pendingServers?.has(name)) r.pending = { id: i.pendingServers.get(name)!, level: 'off' };
    return r;
  };
  for (const [name, spec] of i.servers) rows.push(row(name, spec, false));
  // a server without write tools says where the write tools of the same system are (gitea-dop reads, gitea comments)
  const sysOf = (r: AgentToolRow) => r.signIn?.kind ?? r.type;
  for (const r of rows) {
    if (r.write.length) continue;
    const w = rows.filter((x) => x !== r && x.write.length && sysOf(x) === sysOf(r)).map((x) => x.server);
    if (w.length) r.writeIn = w;
  }
  rows.sort((a, b) => Number(b.level !== 'off') - Number(a.level !== 'off') || a.title.localeCompare(b.title));
  const has = (f: (s: ToolServer['spec']) => boolean) => [...i.servers.values()].some(f);
  for (const b of builtinServers()) {
    if (i.servers.has(b.name)) continue;
    if (b.name === 'github-cli' && has((s) => s.type === 'cli' && programs(s).has('gh'))) continue;
    if (b.name === 'cluster' && has((s) => s.type === 'kubernetes' && !s.cluster)) continue;
    const cred = b.name === 'github-cli' ? builtinCredential(i, 'github') : undefined;
    const spec = builtinServers(cred).find((x) => x.name === b.name)!.spec;
    rows.push(row(b.name, spec, true));
  }
  return rows;
}

/** The spec a built-in row adds, with the sign-in the profile has (none: the row asks for one). */
export function builtinSpec(name: string, i: Pick<RowsInput, 'creds' | 'credState'>): ToolServer['spec'] | undefined {
  const b = builtinServers().find((x) => x.name === name);
  if (!b) return undefined;
  const cred = name === 'github-cli' ? builtinCredential({ ...i, agent: { role: 'task', model: 'x', instructions: 'x' }, servers: new Map() }, 'github') : undefined;
  return builtinServers(cred).find((x) => x.name === name)!.spec;
}

/**
 * The Agent document with one server at a level (and its scope): Read and Read + write replace its allow list, Off
 * takes the grant away. A worker-run server's credential joins the agent's credentials (gh needs its token in the
 * worker); Off takes it away again when no other granted server uses it.
 */
/** Server types core runs itself: an agent has one server of each (refs.ts), switching on another one swaps them. */
export const ONE_PER_AGENT = new Set<ToolServer['spec']['type']>(['kubernetes', 'gitea', 'monitoring']);

/** The agent's other server of the same core-run type as `spec` (one per agent), which switching it on replaces. */
export function swappedBy(agent: Agent['spec'], server: string, spec: ToolServer['spec'], servers: Map<string, ToolServer['spec']>): string | undefined {
  if (!ONE_PER_AGENT.has(spec.type)) return undefined;
  return (agent.tools ?? []).find((t) => t.server !== server && servers.get(t.server)?.type === spec.type)?.server;
}

export function withLevel(doc: { spec: Agent['spec'] }, server: string, level: 'off' | 'read' | 'write', spec: ToolServer['spec'], creds: Map<string, Credential['spec']>, servers: Map<string, ToolServer['spec']>, repositories?: string[] | null): void {
  const s = doc.spec;
  // one gitea (kubernetes, monitoring) server per agent: switching this one on takes the other one's place
  const other = level === 'off' ? undefined : swappedBy(s, server, spec, servers);
  const tools = (s.tools ?? []).filter((t) => t.server !== server && t.server !== other);
  const cur = (s.tools ?? []).find((t) => t.server === server);
  const allow = allowOf(level, spec);
  if (allow && !allow.length) throw new Error(`${server} has no ${level === 'read' ? 'read-only' : ''} tools to give`);
  const scope = repositories === undefined ? cur?.repositories : repositories && repositories.length ? repositories : undefined;
  if (allow) {
    const g: NonNullable<Agent['spec']['tools']>[number] = { server, allow, ...(scope?.length ? { repositories: scope } : {}) };
    const at = (s.tools ?? []).filter((t) => t.server !== other).findIndex((t) => t.server === server);
    if (at >= 0) tools.splice(at, 0, g); else tools.push(g);
  }
  if (tools.length) s.tools = tools; else delete s.tools;
  const c = spec.credential;
  if (c && IN_WORKER.has(spec.type) && creds.has(c) && !CORE_ONLY.has(creds.get(c)!.type)) {
    const held = new Set(s.credentials ?? []);
    if (allow) held.add(c);
    else if (!(s.tools ?? []).some((t) => servers.get(t.server)?.credential === c)) held.delete(c);
    if (held.size) s.credentials = [...held]; else delete s.credentials;
  }
}

/** The repositories a grant narrows a credential to, or undefined when no grant of the agent narrows it. */
export function grantRepositories(agent: Agent['spec'], servers: Record<string, ToolServer['spec'] | undefined>, credential: string): string[] | undefined {
  const using = (agent.tools ?? []).filter((t) => servers[t.server]?.credential === credential);
  if (!using.length || using.some((t) => !t.repositories?.length)) return undefined;
  return [...new Set(using.flatMap((t) => t.repositories!))];
}

/** A list of repositories (owner/name, owner/*) narrowed to the grant's: the names of `only` that the list allows. */
export function narrowRepositories(list: string[] | undefined, only: string[] | undefined): string[] | undefined {
  if (!only) return list;
  const ok = (x: string) => inRepos(list ?? [], x);
  return only.filter(ok);
}

// ---------------------------------------------------------------- the chat: "give <agent> GitHub access"
const KIND_WORDS: [SignInKind | 'cluster', RegExp][] = [
  ['github', /\b(github|gh)\b|гитхаб/i],
  ['gitea', /\bgitea\b|гит[еэ]а/i],
  ['cluster', /\b(kubernetes|kubectl|k8s|cluster)\b|кубер|кластер/i],
  ['aws', /\baws\b/i],
];

/**
 * "give ci-fixer GitHub access", «дай агенту ci-fixer доступ к github на запись»: the agent and the row it means, at
 * Read unless write is asked for. Undefined when the words do not name an agent of the profile and a tool kind.
 */
export function toolsAsk(text: string, agents: { name: string; title: string }[], rows: (agent: string) => AgentToolRow[]): { agent: string; row: AgentToolRow; level: 'read' | 'write' } | undefined {
  const t = text.trim();
  if (!/(^|[^\p{L}])(give|grant|add|allow|connect|дай|дайте|выдай|выдайте|подключи|открой)(?![\p{L}])/iu.test(t)) return undefined;
  if (!/\baccess\b|доступ|\btools?\b|инструмент/i.test(t)) return undefined;
  const lc = t.toLowerCase();
  const agent = agents.find((a) => new RegExp(`(^|[^a-z0-9-])${a.name.replace(/[-]/g, '\\-')}($|[^a-z0-9-])`, 'i').test(lc) || (a.title.length > 3 && lc.includes(a.title.toLowerCase())));
  if (!agent) return undefined;
  const kind = KIND_WORDS.find(([, re]) => re.test(t))?.[0];
  const all = rows(agent.name);
  const row = all.find((r) => r.server.toLowerCase() !== agent.name && new RegExp(`(^|[^a-z0-9-])${r.server}($|[^a-z0-9-])`, 'i').test(lc))
    ?? (kind === 'cluster' ? all.find((r) => r.type === 'kubernetes') : kind ? all.filter((r) => r.signIn?.kind === kind).sort((a, b) => Number(a.type !== 'cli') - Number(b.type !== 'cli'))[0] : undefined);
  if (!row) return undefined;
  const write = /\b(write|push|merge|read\s*\+\s*write|read and write)\b|запис|пуш/i.test(t);
  return { agent: agent.name, row, level: write && row.write.length ? 'write' : 'read' };
}
