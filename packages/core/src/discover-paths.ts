/**
 * The paths discover reads and the read-only mounts of `dop local up --discover` (docs/discover.md), apart from the
 * scanner: no dependency but Node's own modules, so the small `dop` client binary (`dop discover --print`) carries it
 * without the rest of core.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface HostLayout {
  /** Where the person's file system is seen from here: '' on the host itself, /host/root in the container. */
  root: string;
  /** The person's home folder as an absolute path of their machine, e.g. /Users/anna. */
  home: string;
}

export const CONTAINER_ROOT = '/host/root';

export interface KnownPath {
  id: string;
  tool: string;
  /** Relative to the home folder. */
  path: string;
  dir: boolean;
  why: string;
  /** macOS keeps it elsewhere (Application Support). */
  mac?: string;
}

/** Everything the scanner may read; nothing else is mounted. Never: ~/.ssh keys, ~/.claude/.credentials.json, transcripts. */
export const KNOWN_PATHS: KnownPath[] = [
  { id: 'gh', tool: 'gh', path: '.config/gh', dir: true, why: 'GitHub CLI: hosts and user (its token stays where gh keeps it)' },
  { id: 'gcloud', tool: 'gcloud', path: '.config/gcloud', dir: true, why: 'Google Cloud CLI: configurations, accounts, application default credentials (present or not)' },
  { id: 'aws', tool: 'aws', path: '.aws', dir: true, why: 'AWS CLI: profiles, SSO sessions, roles, regions' },
  { id: 'kube', tool: 'kubectl', path: '.kube/config', dir: false, why: 'kubectl: contexts, clusters and the kind of each user' },
  { id: 'bkt', tool: 'bkt', path: '.config/bkt', dir: true, why: 'Bitbucket CLI: hosts and workspaces' },
  { id: 'jira', tool: 'jira-cli', path: '.config/.jira', dir: true, why: 'jira-cli: server, login, project' },
  { id: 'glab', tool: 'glab', path: '.config/glab-cli', dir: true, why: 'GitLab CLI: hosts and users', mac: 'Library/Application Support/glab-cli' },
  { id: 'az', tool: 'az', path: '.azure/azureProfile.json', dir: false, why: 'Azure CLI: subscriptions and users (never the token cache)' },
  { id: 'doctl', tool: 'doctl', path: '.config/doctl', dir: true, why: 'DigitalOcean CLI: contexts', mac: 'Library/Application Support/doctl' },
  { id: 'ssh', tool: 'ssh', path: '.ssh/config', dir: false, why: 'SSH: host names only, never a key' },
  { id: 'docker', tool: 'docker', path: '.docker/config.json', dir: false, why: 'Docker: registries and the name of the credential store' },
  { id: 'git', tool: 'git', path: '.gitconfig', dir: false, why: 'git: your name, e-mail and credential helper' },
  { id: 'git-credentials', tool: 'git', path: '.git-credentials', dir: false, why: 'git\'s store helper: a sign-in is read only when a credential that names it is used' },
  { id: 'netrc', tool: 'netrc', path: '.netrc', dir: false, why: '~/.netrc: machine names and logins (a password is read only when a credential that names it is used)' },
  { id: 'claude-json', tool: 'claude', path: '.claude.json', dir: false, why: 'Claude Code: MCP servers (global and per project) and the projects' },
  { id: 'claude-settings', tool: 'claude', path: '.claude/settings.json', dir: false, why: 'Claude Code: permissions allow / ask / deny' },
  { id: 'claude-md', tool: 'claude', path: '.claude/CLAUDE.md', dir: false, why: 'Claude Code: your own instructions' },
];

export const tilde = (l: HostLayout, abs: string) => (abs === l.home ? '~' : abs.startsWith(`${l.home}/`) ? `~${abs.slice(l.home.length)}` : abs);
/** The host path as this process sees it. */
export const seen = (l: HostLayout, abs: string) => (l.root ? join(l.root, abs) : abs);
export const homePath = (l: HostLayout, rel: string) => join(l.home, rel);

export function readText(l: HostLayout, abs: string, max = 2_000_000): string | undefined {
  try {
    const p = seen(l, abs);
    const st = statSync(p);
    if (!st.isFile() || st.size > max) return undefined;
    return readFileSync(p, 'utf8');
  } catch { return undefined; }
}
export const isDir = (l: HostLayout, abs: string) => { try { return statSync(seen(l, abs)).isDirectory(); } catch { return false; } };
export const isFile = (l: HostLayout, abs: string) => { try { return statSync(seen(l, abs)).isFile(); } catch { return false; } };
export const list = (l: HostLayout, abs: string) => { try { return readdirSync(seen(l, abs)).sort(); } catch { return [] as string[]; } };

/** The projects Claude Code knows (the keys of ~/.claude.json projects): absolute paths of the person's machine. */
export function claudeProjects(l: HostLayout): string[] {
  const t = readText(l, homePath(l, '.claude.json'), 50_000_000);
  if (t === undefined) return [];
  try { const j = JSON.parse(t) as { projects?: Record<string, unknown> }; return Object.keys(j.projects ?? {}).filter((p) => p.startsWith('/')).sort(); } catch { return []; }
}

export interface Mount { host: string; container: string; why: string; dir: boolean }

/**
 * What `up --discover` mounts, read-only: each known path that exists, the project files Claude Code knows (.mcp.json,
 * CLAUDE.md, .claude/settings.json) and each Claude memory folder; never the home folder itself. `only` picks known
 * path ids (and claude-memory, claude-projects); `extra` adds paths the person names.
 */
export function mountPlan(l: HostLayout, o: { only?: string[]; extra?: string[]; platform?: NodeJS.Platform } = {}): Mount[] {
  const want = (id: string) => !o.only || o.only.includes(id) || (id.startsWith('claude-') && o.only.includes('claude'));
  const out: Mount[] = [];
  const add = (abs: string, why: string) => {
    if (!existsSync(seen(l, abs)) || out.some((m) => m.host === abs)) return;
    let dir = false;
    try { dir = statSync(seen(l, abs)).isDirectory(); } catch { /* gone */ }
    out.push({ host: abs, container: join(CONTAINER_ROOT, abs), why, dir });
  };
  for (const k of KNOWN_PATHS) {
    if (!want(k.id)) continue;
    add(homePath(l, k.path), k.why);
    if (k.mac && (o.platform ?? process.platform) === 'darwin') add(homePath(l, k.mac), k.why);
  }
  if (want('claude-projects')) for (const p of claudeProjects(l)) for (const f of ['.mcp.json', 'CLAUDE.md', '.claude/settings.json']) add(join(p, f), `Claude Code project ${tilde(l, p)}: ${f}`);
  if (want('git-remotes') || !!o.only?.includes('git')) for (const f of gitRepoConfigs(l)) add(f, `the remotes of ${tilde(l, f.replace(/\/\.git\/config$/, ''))} (host names, for git's credential helper)`);
  if (want('claude-memory')) for (const d of list(l, homePath(l, '.claude/projects'))) add(homePath(l, `.claude/projects/${d}/memory`), 'Claude Code memory notes (the memory folder only, never a transcript)');
  for (const x of o.extra ?? []) {
    const abs = x.startsWith('~/') ? homePath(l, x.slice(2)) : x;
    if (!abs.startsWith('/')) continue;
    if (/(^|\/)\.ssh(\/|$)(?!config$)/.test(abs) && !abs.endsWith('/.ssh/config')) continue; // never a key folder
    add(abs, 'added by you (--add-path)');
  }
  return out;
}

/** Folders where people keep their checkouts; read two levels deep for .git/config, nothing else. */
export const CHECKOUT_FOLDERS = ['src', 'code', 'work', 'projects', 'git', 'dev', 'repos', 'Developer', 'workspace', 'Projects', 'Code'];
const MAX_REPOS = 300;

/** The .git/config files of the person's checkouts: the projects Claude Code knows and the usual folders, two deep. */
export function gitRepoConfigs(l: HostLayout): string[] {
  const out = new Set<string>();
  const add = (dir: string) => { const f = join(dir, '.git/config'); if (out.size < MAX_REPOS && readText(l, f, 200_000) !== undefined) out.add(f); };
  for (const p of claudeProjects(l)) add(p);
  for (const f of CHECKOUT_FOLDERS) {
    const base = homePath(l, f);
    if (!isDir(l, base)) continue;
    for (const a of list(l, base)) {
      if (a.startsWith('.') || out.size >= MAX_REPOS) continue;
      const d = join(base, a);
      if (!isDir(l, d)) continue;
      if (isDir(l, join(d, '.git'))) { add(d); continue; }
      for (const b of list(l, d).slice(0, 200)) if (!b.startsWith('.') && isDir(l, join(d, b, '.git'))) add(join(d, b));
    }
  }
  return [...out];
}
