/**
 * What core writes to a Git host from a step's draft (SPEC §8, step outputs): a pull request from a new branch, a
 * repository from a template, branch protection. Core holds the token; the agent only drafts. GitHub and Gitea, over
 * their REST APIs. Nothing here merges, force-pushes, deletes or writes to an existing branch other than the one it made.
 */

import { isDefaultBranchName } from './checkout.js';

export type VcsFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface PullRequestDraft {
  repo: string;
  base: string;
  branch: string;
  title: string;
  body: string;
  files: { path: string; content: string }[];
}
export interface RepositoryDraft { repo: string; template: string; team?: string; private: boolean; description?: string }
export interface ProtectionDraft { repo: string; branch: string; checks: string[]; approvals: number }

export interface VcsWriter {
  readonly host: 'github' | 'gitea';
  /**
   * `ownBranch`: the branch was made by an earlier try of this same step, so finding it is not an error. `check`: why a
   * file may not be written, given its text on base (undefined: a new file); asked for every file before anything is
   * written, and one refusal stops the whole pull request.
   */
  openPullRequest(d: PullRequestDraft, o: { ownBranch: boolean; onBranch?: () => void; signal?: AbortSignal; check?: FileCheck }): Promise<{ url: string; number: number; branchCreated: boolean }>;
  /** A text file of `repo` at `ref` as the host has it; undefined when there is no such file. */
  readFile(repo: string, ref: string, path: string, signal?: AbortSignal): Promise<string | undefined>;
  /** The default branch of `repo` as the host reports it (never a name core assumes). */
  defaultBranch?(repo: string, signal?: AbortSignal): Promise<string>;
  /** Whether `repo` has the branch `branch` now. */
  hasBranch?(repo: string, branch: string, signal?: AbortSignal): Promise<boolean>;
  createRepository(d: RepositoryDraft, signal?: AbortSignal): Promise<{ url: string }>;
  protectBranch(d: ProtectionDraft, signal?: AbortSignal): Promise<{ url: string }>;
}

export type FileCheck = (path: string, content: string, base: string | undefined) => string | undefined;

export class VcsError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = 'VcsError'; }
}

type J = Record<string, any>;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const enc = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const ownerOf = (repo: string) => repo.split('/')[0]!;
const nameOf = (repo: string) => repo.split('/')[1]!;

/** One JSON request; a redirect is refused (it would carry the token, or a renamed repository, somewhere else). */
function client(base: string, headers: Record<string, string>, f: VcsFetch, host: string) {
  return async (method: string, path: string, body?: unknown, signal?: AbortSignal, accept = 'application/json'): Promise<{ status: number; json: J | J[] | undefined; text: string }> => {
    let r: Response;
    try {
      r = await f(`${base}${path}`, {
        method, redirect: 'manual',
        headers: { ...headers, Accept: accept, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      });
    } catch { throw new VcsError(`${host} does not answer`); }
    if (r.status >= 300 && r.status < 400) throw new VcsError(`${host} answered with a redirect: the repository was renamed, or the address is wrong`, r.status);
    const text = await r.text();
    let json: J | J[] | undefined;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: r.status, json, text };
  };
}

/**
 * The branch a pull request goes into, as the host has it now: "main" or "master" (or none) is the repository's default
 * branch as the host reports it at this moment (renamed or not), also when an old branch of that name is still there;
 * any other branch must exist. One that is not found is asked for once more (pushed a moment ago), then refused with
 * the default branch named. A writer that cannot ask keeps the draft's base.
 */
export async function resolveBase(w: Pick<VcsWriter, 'defaultBranch' | 'hasBranch'>, repo: string, base: string, signal?: AbortSignal): Promise<{ base: string; was?: string }> {
  if (!w.defaultBranch || !w.hasBranch) return { base };
  if (!base || isDefaultBranchName(base)) {
    const d = await w.defaultBranch(repo, signal);
    return d === base ? { base: d } : { base: d, ...(base ? { was: base } : {}) };
  }
  for (let n = 0; n < 2; n++) if (await w.hasBranch(repo, base, signal)) return { base };
  const d = await w.defaultBranch(repo, signal).catch(() => '');
  throw new VcsError(`${repo} has no branch ${base} (read twice)${d && d !== base ? `; its default branch is ${d}` : ''}: the pull request needs an existing base branch`, 404);
}

/** Every file checked against its text on base before the first write: a refusal leaves the host untouched. */
async function checkFiles(d: PullRequestDraft, check: FileCheck | undefined, read: (path: string) => Promise<string | undefined>): Promise<void> {
  if (!check) return;
  const why: string[] = [];
  for (const f of d.files) {
    const no = check(f.path, f.content, await read(f.path));
    if (no) why.push(no);
  }
  if (why.length) throw new VcsError(`core did not write the pull request: ${why.join('. ')}`);
}

function fail(host: string, what: string, status: number, json: unknown): never {
  const msg = String((json as J | undefined)?.message ?? '').slice(0, 300);
  if (status === 401) throw new VcsError(`${host} refused the token (${what})`, status);
  if (status === 403) throw new VcsError(`${host} does not allow this (${what}): the token has no write right for it${msg ? `: ${msg}` : ''}`, status);
  if (status === 404) throw new VcsError(`${what}: not found (or the token may not see it)`, status);
  throw new VcsError(`${what}: ${host} answered ${status}${msg ? `: ${msg}` : ''}`, status);
}

export function githubWriter(o: { token: string; api?: string; fetch?: VcsFetch }): VcsWriter {
  const api = (o.api ?? 'https://api.github.com').replace(/\/+$/, '');
  const req = client(api, { Authorization: `Bearer ${o.token}`, 'X-GitHub-Api-Version': '2022-11-28' }, o.fetch ?? ((u, i) => fetch(u, i)), 'GitHub');
  return {
    host: 'github',
    async readFile(repo, ref, path, signal) {
      const r = await req('GET', `/repos/${repo}/contents/${enc(path)}?ref=${encodeURIComponent(ref)}`, undefined, signal, 'application/vnd.github.raw+json');
      if (r.status === 404) return undefined;
      if (r.status !== 200) fail('GitHub', `file ${path} on ${ref}`, r.status, r.json);
      return r.text;
    },
    async defaultBranch(repo, signal) {
      const r = await req('GET', `/repos/${repo}`, undefined, signal);
      if (r.status !== 200) fail('GitHub', `repository ${repo}`, r.status, r.json);
      const d = String((r.json as J | undefined)?.default_branch ?? '');
      if (!d) throw new VcsError(`${repo} has no default branch (an empty repository?)`);
      return d;
    },
    async hasBranch(repo, branch, signal) {
      const r = await req('GET', `/repos/${repo}/branches/${enc(branch)}`, undefined, signal);
      if (r.status === 404) return false;
      if (r.status !== 200) fail('GitHub', `branch ${branch} of ${repo}`, r.status, r.json);
      return true;
    },
    async openPullRequest(d, { ownBranch, onBranch, signal, check }) {
      const at = `/repos/${d.repo}`;
      await checkFiles(d, check, (p) => this.readFile(d.repo, d.base, p, signal));
      const base = await req('GET', `${at}/git/ref/heads/${enc(d.base)}`, undefined, signal);
      if (base.status !== 200) fail('GitHub', `branch ${d.base} of ${d.repo}`, base.status, base.json);
      const sha = String((base.json as J).object?.sha ?? '');
      const made = await req('POST', `${at}/git/refs`, { ref: `refs/heads/${d.branch}`, sha }, signal);
      const branchCreated = made.status === 201;
      if (branchCreated) onBranch?.();
      if (!branchCreated) {
        if (made.status !== 422 || !ownBranch) {
          if (made.status === 422) throw new VcsError(`the branch ${d.branch} already exists in ${d.repo}: core writes only to a branch it made`, 422);
          fail('GitHub', `new branch ${d.branch}`, made.status, made.json);
        }
      }
      for (const f of d.files) {
        const old = await req('GET', `${at}/contents/${enc(f.path)}?ref=${encodeURIComponent(d.branch)}`, undefined, signal);
        if (old.status !== 200 && old.status !== 404) fail('GitHub', `file ${f.path}`, old.status, old.json);
        const prev = old.status === 200 ? (old.json as J) : undefined;
        if (prev && Array.isArray(prev)) throw new VcsError(`${f.path} is a folder in ${d.repo}`);
        if (prev && prev.content !== undefined && Buffer.from(String(prev.content), 'base64').toString('utf8') === f.content) continue;
        const put = await req('PUT', `${at}/contents/${enc(f.path)}`, { message: `${d.title}\n\n${f.path}`, content: b64(f.content), branch: d.branch, ...(prev?.sha ? { sha: prev.sha } : {}) }, signal);
        if (put.status !== 200 && put.status !== 201) fail('GitHub', `writing ${f.path}`, put.status, put.json);
      }
      const open = await req('GET', `${at}/pulls?state=open&head=${encodeURIComponent(`${ownerOf(d.repo)}:${d.branch}`)}`, undefined, signal);
      const had = Array.isArray(open.json) ? open.json[0] : undefined;
      if (had) return { url: String(had.html_url), number: Number(had.number), branchCreated };
      const pr = await req('POST', `${at}/pulls`, { title: d.title, head: d.branch, base: d.base, body: d.body }, signal);
      if (pr.status !== 201) fail('GitHub', `pull request ${d.branch} → ${d.base}`, pr.status, pr.json);
      return { url: String((pr.json as J).html_url), number: Number((pr.json as J).number), branchCreated };
    },
    async createRepository(d, signal) {
      const r = await req('POST', `/repos/${d.template}/generate`, { owner: ownerOf(d.repo), name: nameOf(d.repo), private: d.private, include_all_branches: false, ...(d.description ? { description: d.description } : {}) }, signal);
      if (r.status === 422) throw new VcsError(`${d.repo} could not be made: the name is taken, or ${d.template} is not a template repository`, 422);
      if (r.status !== 201) fail('GitHub', `repository ${d.repo} from ${d.template}`, r.status, r.json);
      if (d.team) {
        const t = await req('PUT', `/orgs/${ownerOf(d.repo)}/teams/${encodeURIComponent(d.team)}/repos/${d.repo}`, { permission: 'maintain' }, signal);
        if (t.status !== 204 && t.status !== 200) fail('GitHub', `team ${d.team} on ${d.repo}`, t.status, t.json);
      }
      return { url: String((r.json as J).html_url) };
    },
    async protectBranch(d, signal) {
      const r = await req('PUT', `/repos/${d.repo}/branches/${enc(d.branch)}/protection`, {
        required_status_checks: d.checks.length ? { strict: true, contexts: d.checks } : null,
        enforce_admins: true,
        required_pull_request_reviews: { required_approving_review_count: d.approvals, dismiss_stale_reviews: true },
        restrictions: null,
        allow_force_pushes: false,
        allow_deletions: false,
      }, signal);
      if (r.status !== 200) fail('GitHub', `protection of ${d.branch} in ${d.repo}`, r.status, r.json);
      return { url: String((r.json as J).url ?? `${api}/repos/${d.repo}/branches/${d.branch}/protection`) };
    },
  };
}

export function giteaWriter(o: { url: string; token: string; fetch?: VcsFetch }): VcsWriter {
  const site = o.url.replace(/\/+$/, '');
  const req = client(`${site}/api/v1`, { Authorization: `token ${o.token}` }, o.fetch ?? ((u, i) => fetch(u, i)), 'Gitea');
  return {
    host: 'gitea',
    async readFile(repo, ref, path, signal) {
      const r = await req('GET', `/repos/${repo}/raw/${enc(path)}?ref=${encodeURIComponent(ref)}`, undefined, signal, '*/*');
      if (r.status === 404) return undefined;
      if (r.status !== 200) fail('Gitea', `file ${path} on ${ref}`, r.status, r.json);
      return r.text;
    },
    async defaultBranch(repo, signal) {
      const r = await req('GET', `/repos/${repo}`, undefined, signal);
      if (r.status !== 200) fail('Gitea', `repository ${repo}`, r.status, r.json);
      const d = String((r.json as J | undefined)?.default_branch ?? '');
      if (!d) throw new VcsError(`${repo} has no default branch (an empty repository?)`);
      return d;
    },
    async hasBranch(repo, branch, signal) {
      const r = await req('GET', `/repos/${repo}/branches/${enc(branch)}`, undefined, signal);
      if (r.status === 404) return false;
      if (r.status !== 200) fail('Gitea', `branch ${branch} of ${repo}`, r.status, r.json);
      return true;
    },
    async openPullRequest(d, { ownBranch, onBranch, signal, check }) {
      const at = `/repos/${d.repo}`;
      await checkFiles(d, check, (p) => this.readFile(d.repo, d.base, p, signal));
      const made = await req('POST', `${at}/branches`, { new_branch_name: d.branch, old_branch_name: d.base }, signal);
      const branchCreated = made.status === 201;
      if (branchCreated) onBranch?.();
      if (!branchCreated) {
        if (made.status === 409 && !ownBranch) throw new VcsError(`the branch ${d.branch} already exists in ${d.repo}: core writes only to a branch it made`, 409);
        if (made.status !== 409) fail('Gitea', `new branch ${d.branch} from ${d.base}`, made.status, made.json);
      }
      for (const f of d.files) {
        const old = await req('GET', `${at}/contents/${enc(f.path)}?ref=${encodeURIComponent(d.branch)}`, undefined, signal);
        if (old.status !== 200 && old.status !== 404) fail('Gitea', `file ${f.path}`, old.status, old.json);
        const prev = old.status === 200 ? (old.json as J) : undefined;
        if (prev && Array.isArray(prev)) throw new VcsError(`${f.path} is a folder in ${d.repo}`);
        if (prev && prev.content != null && Buffer.from(String(prev.content), 'base64').toString('utf8') === f.content) continue;
        const body = { message: `${d.title}\n\n${f.path}`, content: b64(f.content), branch: d.branch, ...(prev?.sha ? { sha: prev.sha } : {}) };
        const w = await req(prev ? 'PUT' : 'POST', `${at}/contents/${enc(f.path)}`, body, signal);
        if (w.status !== 200 && w.status !== 201) fail('Gitea', `writing ${f.path}`, w.status, w.json);
      }
      const open = await req('GET', `${at}/pulls?state=open&limit=50`, undefined, signal);
      const had = Array.isArray(open.json) ? open.json.find((p) => p.head?.ref === d.branch && p.base?.ref === d.base) : undefined;
      if (had) return { url: String(had.html_url), number: Number(had.number), branchCreated };
      const pr = await req('POST', `${at}/pulls`, { head: d.branch, base: d.base, title: d.title, body: d.body }, signal);
      if (pr.status !== 201) fail('Gitea', `pull request ${d.branch} → ${d.base}`, pr.status, pr.json);
      return { url: String((pr.json as J).html_url), number: Number((pr.json as J).number), branchCreated };
    },
    async createRepository(d, signal) {
      const r = await req('POST', `/repos/${d.template}/generate`, { owner: ownerOf(d.repo), name: nameOf(d.repo), private: d.private, git_content: true, labels: true, topics: true, git_hooks: false, webhooks: false, ...(d.description ? { description: d.description } : {}) }, signal);
      if (r.status === 409) throw new VcsError(`${d.repo} already exists`, 409);
      if (r.status !== 201) fail('Gitea', `repository ${d.repo} from ${d.template}`, r.status, r.json);
      if (d.team) {
        const s = await req('GET', `/orgs/${ownerOf(d.repo)}/teams/search?q=${encodeURIComponent(d.team)}`, undefined, signal);
        if (s.status !== 200) fail('Gitea', `team ${d.team}`, s.status, s.json);
        const team = ((s.json as J)?.data as J[] | undefined)?.find((t) => String(t.name).toLowerCase() === d.team!.toLowerCase());
        if (!team) throw new VcsError(`there is no team ${d.team} in ${ownerOf(d.repo)}`);
        const t = await req('PUT', `/teams/${team.id}/repos/${d.repo}`, undefined, signal);
        if (t.status !== 204 && t.status !== 200) fail('Gitea', `team ${d.team} on ${d.repo}`, t.status, t.json);
      }
      return { url: String((r.json as J).html_url) };
    },
    async protectBranch(d, signal) {
      const rule = { enable_push: false, enable_force_push: false, required_approvals: d.approvals, block_on_rejected_reviews: true, dismiss_stale_approvals: true, enable_status_check: d.checks.length > 0, status_check_contexts: d.checks };
      let r = await req('POST', `/repos/${d.repo}/branch_protections`, { rule_name: d.branch, branch_name: d.branch, ...rule }, signal);
      if (r.status === 403 || r.status === 409 || r.status === 422) {
        // a rule for this branch exists already: make it say the same
        const p = await req('PATCH', `/repos/${d.repo}/branch_protections/${enc(d.branch)}`, rule, signal);
        if (p.status === 200) r = p;
      }
      if (r.status !== 201 && r.status !== 200) fail('Gitea', `protection of ${d.branch} in ${d.repo}`, r.status, r.json);
      return { url: `${site}/${d.repo}/settings/branches` };
    },
  };
}
