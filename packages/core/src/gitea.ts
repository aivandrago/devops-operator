/**
 * A Gitea server (ToolServer `type: gitea`, SPEC §5.10.9). Reading: repositories, pull requests, issues, CI runs and
 * their logs, files: GET calls only, and only to the repositories its Credential lists. Writing, only where the
 * Credential's writeRepositories says (none when it is left out): a comment, closing or reopening an issue or pull
 * request, adding and removing labels that exist. A write goes through the policy like any tool of its tier; in the
 * chat it is an approval card. Core makes the calls and holds the token; an agent never gets it. The answers are data
 * written by others.
 */
import type { Decision } from '@devops-operator/policy';
import type { AgentTool, Gate } from './model.js';
import { SECRET_FILE } from './outputs.js';

export interface GiteaLogin {
  url: string; token: string;
  /** `owner/name` or `owner/*` */
  repositories: string[];
  /** The repositories it may write issues and comments in (a subset of repositories); none when left out. */
  writeRepositories?: string[];
}
export type GiteaFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The tools that only read. */
export const GITEA_TOOLS = ['repos', 'pulls', 'pull', 'issues', 'issue', 'ci', 'ci_log', 'file', 'commits'];
/** The tools that write (issues and pull requests of writeRepositories only), with their lowest tier. */
export const GITEA_WRITE_TOOLS = ['comment', 'issue_state', 'labels'];
export const GITEA_WRITE_TIERS: Record<string, 'W0' | 'W1'> = { comment: 'W0', labels: 'W0', issue_state: 'W1' };

const MAX = 20_000;
const MAX_BODY = 8 * 1024 * 1024;
const MAX_LOG = 64 * 1024 * 1024;

type J = Record<string, any>;
const cut = (s: string, n = MAX) => (s.length > n ? `${s.slice(0, n)}\n… [cut: ${s.length - n} more characters]` : s);
const day = (s: unknown) => String(s ?? '').slice(0, 16).replace('T', ' ');
const schema = (props: Record<string, string>, required: string[]): AgentTool['schema'] => ({ type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, description]) => [k, { type: 'string' as const, description }])), required, additionalProperties: false });

export function repoAllowed(list: string[], repo: string): boolean {
  const r = repo.toLowerCase();
  return list.some((x) => { const a = x.toLowerCase(); return a.endsWith('/*') ? r.startsWith(a.slice(0, -1)) : a === r; });
}

/** The body as text. `tail`: read it all, keep the end (a CI log says what failed in its last lines). */
async function bodyOf(r: Response, max: number, tail?: number): Promise<string> {
  const parts: Buffer[] = [];
  let kept = 0;
  let seen = 0;
  for await (const c of (r.body ?? []) as AsyncIterable<Uint8Array>) {
    seen += c.length;
    if (seen > max) throw new Error(`the answer is larger than ${max / 1024 / 1024} MiB`);
    parts.push(Buffer.from(c));
    kept += c.length;
    while (tail !== undefined && kept - parts[0]!.length >= tail) kept -= parts.shift()!.length;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** A write tool, before it is made: what it does, in words for an approval card, and the doing. */
interface Write { argv: string[]; run: () => Promise<string> }

export interface GiteaToolsOptions {
  server: string; login: () => GiteaLogin; redact: (s: string) => string; fetch?: GiteaFetch;
  /** The write tools to offer (those the ToolServer declares and the agent may use); none when left out. */
  writes?: string[];
  /**
   * Decides a write again inside the tool (the chat: the gate there lets the call through, so that the tool can make
   * the card). Without it, the gate of the caller already decided the call.
   */
  gate?: Gate;
  /** A write the gate asks a person about: make the approval card, return what the model is told. */
  ask?: (tool: string, d: Decision, argv: string[], input: Record<string, string>) => string;
}

export function giteaTools(o: GiteaToolsOptions): AgentTool[] {
  const f: GiteaFetch = o.fetch ?? ((u, i) => fetch(u, i));
  const request = async (l: GiteaLogin, path: string, signal: AbortSignal, accept: string, method = 'GET', body?: unknown): Promise<Response> => {
    let r: Response;
    const headers: Record<string, string> = { Authorization: `token ${l.token}`, Accept: accept, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
    // a redirect is refused: it would carry the token, or a renamed repository, past the list
    try { r = await f(`${l.url}/api/v1${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }); } catch { throw new Error('Gitea does not answer'); }
    if (r.ok) return r;
    await r.body?.cancel();
    if (r.status === 401) throw new Error('Gitea refused the token');
    if (r.status === 403) throw new Error(method === 'GET' ? 'Gitea refused this: the token has no read scope for it, or its user has no access' : 'Gitea refused this: the token has no write scope for issues (write:issue), or its user may not write in this repository');
    if (r.status === 404) throw new Error('not found (or the user of the token may not see it)');
    throw new Error(r.status >= 300 && r.status < 400 ? 'Gitea answered with a redirect: the repository was renamed, or the address is wrong' : `Gitea answered ${r.status}`);
  };
  type Ctx = { l: GiteaLogin; json: (p: string) => Promise<any>; text: (p: string, tail?: number) => Promise<string>; send: (method: 'POST' | 'PATCH' | 'DELETE', p: string, body?: unknown) => Promise<any>; repo: string; at: string };
  const ctx = (i: Record<string, string>, s: AgentTool['schema'], signal: AbortSignal, write: boolean): Ctx => {
    const l = o.login();
    const repo = i.repo?.trim() ?? '';
    if ('repo' in s.properties) {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some((x) => /^\.+$/.test(x))) throw new Error('repo is owner/name');
      if (!repoAllowed(l.repositories, repo)) throw new Error(`${repo} is not in the repositories this workspace may read (${l.repositories.join(', ')})`);
      if (write && !repoAllowed(l.writeRepositories ?? [], repo)) throw new Error(l.writeRepositories?.length ? `${repo} is not in the repositories this workspace may write in (${l.writeRepositories.join(', ')})` : `this workspace may not write in any repository (the credential has no writeRepositories)`);
    }
    const json = async (p: string) => { const t = await bodyOf(await request(l, p, signal, 'application/json'), MAX_BODY); try { return JSON.parse(t) as unknown; } catch { throw new Error('the answer of Gitea is not JSON'); } };
    const text = async (p: string, tail?: number) => bodyOf(await request(l, p, signal, 'text/plain'), tail ? MAX_LOG : MAX_BODY, tail);
    const send = async (method: 'POST' | 'PATCH' | 'DELETE', p: string, body?: unknown) => { const t = await bodyOf(await request(l, p, signal, 'application/json', method, body), MAX_BODY); try { return t.trim() ? JSON.parse(t) as unknown : {}; } catch { return {}; } };
    return { l, json, text, send, repo, at: `/repos/${repo}` };
  };
  const tool = (name: string, description: string, s: AgentTool['schema'], run: (i: Record<string, string>, c: Ctx) => Promise<string>): AgentTool => ({
    name: `gitea_${name}`, description, schema: s, toCall: () => ({ server: o.server, kind: 'mcp', tool: name }),
    run: async (i, signal) => {
      try { return { text: cut(o.redact(await run(i, ctx(i, s, signal, false)))) }; } catch (e) { return { text: o.redact((e as Error).message), isError: true }; }
    },
  });
  // a write: checked (repository, input, labels that exist) before the gate is asked and before anything is sent
  const writeTool = (name: string, description: string, s: AgentTool['schema'], prepare: (i: Record<string, string>, c: Ctx) => Promise<Write>): AgentTool => ({
    name: `gitea_${name}`, description, schema: s, toCall: () => ({ server: o.server, kind: 'mcp', tool: name }),
    // the step journal: a write that goes out now (not a card for a person)
    journal: () => {
      const d = o.gate?.({ server: o.server, kind: 'mcp', tool: name });
      return !d ? { tier: 'W0', target: o.server } : d.verdict === 'allow' && d.tier !== 'R' ? { tier: d.tier ?? 'W0', target: o.server } : undefined;
    },
    run: async (i, signal) => {
      try {
        const w = await prepare(i, ctx(i, s, signal, true));
        const argv = w.argv.map((x) => o.redact(x));
        if (o.gate) {
          const d = o.gate({ server: o.server, kind: 'mcp', tool: name });
          if (d.verdict === 'deny') throw new Error(`refused: ${d.reason}`);
          if (d.verdict === 'ask') {
            if (!o.ask) throw new Error(`needs a person's approval (${d.reason})`);
            return { text: o.ask(name, d, argv, i) };
          }
        }
        return { text: cut(o.redact(await w.run())) };
      } catch (e) { return { text: o.redact((e as Error).message), isError: true }; }
    },
  });
  // the contents API takes a branch, a tag or a FULL commit id; a short one (cd94cf2) is found through git/commits first
  const REF = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/;
  const fullRef = async (c: Ctx, ref: string | undefined): Promise<string | undefined> => {
    if (!ref) return undefined;
    if (!REF.test(ref) || ref.split('/').some((x) => /^\.+$/.test(x))) throw new Error('ref is a branch, a tag or a commit id');
    if (!/^[0-9a-f]{4,39}$/i.test(ref)) return ref;
    try { const x = (await c.json(`${c.at}/git/commits/${encodeURIComponent(ref)}`)) as J; return typeof x.sha === 'string' && x.sha.toLowerCase().startsWith(ref.toLowerCase()) ? x.sha : ref; } catch { return ref; }
  };
  const num = (v: string | undefined, what: string) => { if (!/^\d{1,18}$/.test(v ?? '')) throw new Error(`${what} is a number`); return v!; };
  const state = (v: string | undefined) => (v === 'closed' || v === 'all' ? v : 'open');
  // Gitea says "pending" also when no check ever ran
  const checks = async (c: Ctx, sha: string): Promise<J> => { const s = (await c.json(`${c.at}/commits/${encodeURIComponent(sha)}/status`)) as J; return (s.statuses ?? []).length ? s : { ...s, state: '' }; };
  const comments = async (c: Ctx, n: string) => {
    const all = (await c.json(`${c.at}/issues/${n}/comments`)) as J[];
    return all.length ? `\n\nComments (${all.length}${all.length > 20 ? ', the last 20' : ''}):\n${all.slice(-20).map((x) => `- ${x.user?.login}, ${day(x.created_at)}: ${cut(String(x.body ?? ''), 1500)}`).join('\n')}` : '';
  };
  const R = { repo: 'owner/name' };
  const words = (v: string | undefined, what: string) => {
    const t = (v ?? '').trim();
    if (!t) throw new Error(`${what} is empty`);
    if (t.length > MAX) throw new Error(`${what} is longer than ${MAX} characters`);
    return t;
  };

  const reads: AgentTool[] = [
    tool('repos', 'The repositories you may read on the Gitea server, with their open pull requests and issues.', schema({}, []), async (_i, c) => {
      const all: J[] = [];
      for (let p = 1; p <= 20; p++) {
        const b = (await c.json(`/repos/search?limit=50&page=${p}`)) as { data?: J[] };
        all.push(...(b.data ?? []));
        if ((b.data ?? []).length < 50) break;
      }
      const mine = all.filter((r) => repoAllowed(c.l.repositories, String(r.full_name)));
      return mine.map((r) => `${r.full_name}${r.archived ? ' (archived)' : ''}: ${r.open_pr_counter ?? 0} open pull requests, ${r.open_issues_count ?? 0} open issues, branch ${r.default_branch}, updated ${day(r.updated_at)}${r.description ? `: ${String(r.description).slice(0, 150)}` : ''}`).join('\n')
        || `nothing: the user of the token sees none of ${c.l.repositories.join(', ')}`;
    }),
    tool('pulls', 'Pull requests of a repository, the last changed first, each with the state of its checks.', schema({ ...R, state: 'open (default), closed or all' }, ['repo']), async (i, c) => {
      const all = (await c.json(`${c.at}/pulls?state=${state(i.state)}&sort=recentupdate&limit=30`)) as J[];
      const rows = await Promise.all(all.map(async (p) => {
        const ci = p.state === 'open' && p.head?.sha ? await checks(c, p.head.sha).then((s) => s.state || 'none', () => 'unknown') : undefined;
        return `#${p.number} ${p.title}: ${p.merged ? 'merged' : p.state}${p.draft ? ', draft' : ''}, by ${p.user?.login}, ${p.head?.ref} → ${p.base?.ref}${ci ? `, checks ${ci}` : ''}${p.state === 'open' && p.mergeable === false ? ', cannot be merged as it is' : ''}, updated ${day(p.updated_at)}`;
      }));
      return rows.join('\n') || 'none';
    }),
    tool('pull', 'One pull request: description, checks, reviews, changed files, comments; its diff on request.', schema({ ...R, number: 'its number', diff: '"true": the diff instead' }, ['repo', 'number']), async (i, c) => {
      const n = num(i.number, 'number');
      if (i.diff === 'true') return c.text(`${c.at}/pulls/${n}.diff`);
      const [p, files, reviews] = (await Promise.all([c.json(`${c.at}/pulls/${n}`), c.json(`${c.at}/pulls/${n}/files?limit=50`), c.json(`${c.at}/pulls/${n}/reviews?limit=50`)])) as [J, J[], J[]];
      const s = p.head?.sha ? await checks(c, p.head.sha).catch((): J => ({})) : {};
      return [
        `#${p.number} ${p.title}: ${p.merged ? `merged ${day(p.merged_at)} by ${p.merged_by?.login}` : p.state}${p.draft ? ', draft' : ''}, by ${p.user?.login}, ${p.head?.ref} → ${p.base?.ref}, head ${String(p.head?.sha ?? '').slice(0, 10)}`,
        `\n${cut(String(p.body || '(no description)'), 6000)}`,
        `\nChecks: ${s.state || 'none'}${((s.statuses ?? []) as J[]).map((x) => `\n- ${x.context}: ${x.status}${x.description ? ` (${String(x.description).slice(0, 200)})` : ''}`).join('')}`,
        `\nReviews: ${reviews.map((r) => `${r.user?.login ?? r.team?.name} ${String(r.state).toLowerCase()}${r.stale ? ' (stale)' : ''}`).join(', ') || 'none'}`,
        `\nFiles (${p.changed_files ?? files.length}):${files.map((x) => `\n- ${x.filename} ${x.status} +${x.additions} −${x.deletions}`).join('')}`,
      ].join('\n') + await comments(c, n);
    }),
    tool('issues', 'Issues of a repository, the last changed first.', schema({ ...R, state: 'open (default), closed or all', query: 'words to look for', labels: 'label names, separated by commas' }, ['repo']), async (i, c) => {
      const q = new URLSearchParams({ type: 'issues', state: state(i.state), limit: '50', ...(i.query ? { q: i.query } : {}), ...(i.labels ? { labels: i.labels } : {}) });
      const all = (await c.json(`${c.at}/issues?${q.toString()}`)) as J[];
      return all.map((x) => `#${x.number} ${x.title}: ${x.state}, by ${x.user?.login}${((x.labels ?? []) as J[]).length ? `, ${((x.labels ?? []) as J[]).map((l) => l.name).join(', ')}` : ''}, ${x.comments ?? 0} comments, updated ${day(x.updated_at)}`).join('\n') || 'none';
    }),
    tool('issue', 'One issue with its text and comments.', schema({ ...R, number: 'its number' }, ['repo', 'number']), async (i, c) => {
      const n = num(i.number, 'number');
      const x = (await c.json(`${c.at}/issues/${n}`)) as J;
      return `#${x.number} ${x.title}: ${x.state}, by ${x.user?.login}, ${day(x.created_at)}${((x.assignees ?? []) as J[] | null)?.length ? `, assigned to ${(x.assignees as J[]).map((a) => a.login).join(', ')}` : ''}${x.milestone ? `, milestone ${x.milestone.title}` : ''}\n\n${cut(String(x.body || '(no text)'), 10_000)}${await comments(c, n)}`;
    }),
    tool('ci', 'CI runs (Gitea Actions), the newest first; with run, its jobs and which step failed.', schema({ ...R, run: 'the id of a run, for its jobs', branch: 'only this branch', status: 'only: failure, success, in_progress, queued, cancelled' }, ['repo']), async (i, c) => {
      if (i.run) {
        const b = (await c.json(`${c.at}/actions/runs/${num(i.run, 'run')}/jobs?limit=50`)) as { jobs?: J[] };
        return (b.jobs ?? []).map((j) => `job ${j.id} ${j.name}: ${j.conclusion || j.status}${j.started_at ? `, ${day(j.started_at)}` : ''}${j.runner_name ? `, on ${j.runner_name}` : ''}${((j.steps ?? []) as J[]).filter((s) => s.conclusion === 'failure').map((s) => `\n  failed step: ${s.name}`).join('')}`).join('\n') || 'no jobs';
      }
      const q = new URLSearchParams({ limit: '20', ...(i.branch ? { branch: i.branch } : {}), ...(i.status ? { status: i.status } : {}) });
      const b = (await c.json(`${c.at}/actions/runs?${q.toString()}`)) as { workflow_runs?: J[] };
      return (b.workflow_runs ?? []).map((r) => `run ${r.id} ${String(r.path ?? '').split('@')[0]}: ${r.conclusion || r.status}, ${r.event}${r.head_branch ? ` on ${r.head_branch}` : ''}, ${String(r.head_sha ?? '').slice(0, 10)}, ${day(r.started_at)}: ${String(r.display_title ?? '').slice(0, 120)}`).join('\n') || 'no runs';
    }),
    tool('ci_log', 'The log of one CI job. Its last lines are often only cleanup: look for the failure with find (error, failed, not ok, exit code).', schema({ ...R, job: 'the id of the job, from gitea_ci with run', find: 'only the lines with this text, with the lines around them, the last ones first kept', lines: 'without find: how many lines from the end, 150 when left out, at most 500' }, ['repo', 'job']), async (i, c) => {
      const n = Math.min(500, Math.max(1, Number.parseInt(i.lines ?? '', 10) || 150));
      const all = (await c.text(`${c.at}/actions/jobs/${num(i.job, 'job')}/logs`, i.find ? MAX_BODY : 256 * 1024)).trimEnd().split('\n').map((x) => x.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
      let lines = all.slice(-n).join('\n');
      if (i.find) {
        const want = i.find.toLowerCase();
        const hits = all.flatMap((x, k) => (x.toLowerCase().includes(want) ? [k] : [])).slice(-20);
        if (!hits.length) return `"${i.find}" is not in the log`;
        const keep = new Set(hits.flatMap((k) => Array.from({ length: 12 }, (_, d) => k - 8 + d)));
        lines = all.flatMap((x, k) => (keep.has(k) ? [`${k > 0 && !keep.has(k - 1) ? '…\n' : ''}${x.slice(0, 500)}`] : [])).join('\n');
      }
      return lines.length > MAX - 50 ? `… [only the end]\n${lines.slice(-(MAX - 50))}` : lines || '(the log is empty)';
    }),
    tool('file', 'A file, or the list of a folder, at a branch, tag or commit.', schema({ ...R, path: 'the path; the top folder when left out', ref: 'a branch, tag or commit; the default branch when left out' }, ['repo']), async (i, c) => {
      const path = (i.path ?? '').replace(/^\/+|\/+$/g, '');
      if (path.split('/').some((x) => /^\.{1,2}$/.test(x))) throw new Error('the path has no . or .. in it');
      if (SECRET_FILE.test(path)) throw new Error(`${path} looks like a file with credentials: it is not read`);
      const ref = await fullRef(c, i.ref);
      const b = (await c.json(`${c.at}/contents${path ? `/${path.split('/').map(encodeURIComponent).join('/')}` : ''}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`)) as J | J[];
      if (Array.isArray(b)) return b.map((x) => `${x.name}${x.type === 'dir' ? '/' : ''}${x.type === 'file' ? ` (${x.size} bytes)` : ''}`).join('\n') || '(empty)';
      if (b.type !== 'file') return `${path} is a ${b.type}${b.target ? ` to ${b.target}` : ''}`;
      const raw = Buffer.from(String(b.content ?? ''), 'base64');
      return raw.subarray(0, 8000).includes(0) ? `${path} is a binary file of ${b.size} bytes` : raw.toString('utf8');
    }),
    tool('commits', 'The last commits of a branch, or those that changed one path; with diff "true" the diff of the commit ref, or with base the diff from base to ref (two commits, branches or tags).', schema({ ...R, ref: 'a branch, tag or commit', path: 'only commits that changed it', diff: '"true": the diff of ref (from its parent, or from base)', base: 'with diff: compare from this commit, branch or tag to ref' }, ['repo']), async (i, c) => {
      if (i.diff === 'true') {
        if (!i.ref) throw new Error('diff needs ref: the commit, or the newer side with base');
        const head = await fullRef(c, i.ref);
        let d: string;
        if (i.base) {
          // the compare API lists the commits between; the diff is theirs, one after the other, oldest first
          const cmp = (await c.json(`${c.at}/compare/${encodeURIComponent((await fullRef(c, i.base))!)}...${encodeURIComponent(head!)}`)) as J;
          const list = ((cmp.commits ?? []) as J[]).map((x) => String(x.sha));
          if (!list.length) return `no commits from ${i.base} to ${i.ref}`;
          if (list.length > 20) throw new Error(`${list.length} commits from ${i.base} to ${i.ref}: give a narrower range (at most 20)`);
          const parts: string[] = [];
          for (const sha of list) parts.push(`# commit ${sha.slice(0, 10)}\n${await c.text(`${c.at}/git/commits/${encodeURIComponent(sha)}.diff`)}`);
          d = parts.join('\n');
        } else d = await c.text(`${c.at}/git/commits/${encodeURIComponent(head!)}.diff`);
        if (!i.path) return d || '(no changes)';
        // only the files under path
        const want = i.path.replace(/^\/+|\/+$/g, '');
        const parts = d.split(/(?=^diff --git )/m).filter((x) => x.startsWith(`diff --git a/${want}`));
        return parts.join('') || `${want} did not change`;
      }
      const q = new URLSearchParams({ limit: '30', stat: 'false', files: 'false', verification: 'false', ...(i.ref ? { sha: i.ref } : {}), ...(i.path ? { path: i.path } : {}) });
      return ((await c.json(`${c.at}/commits?${q.toString()}`)) as J[]).map((x) => `${String(x.sha).slice(0, 10)} ${day(x.commit?.author?.date)} ${x.commit?.author?.name}: ${String(x.commit?.message ?? '').split('\n')[0]}`).join('\n') || 'none';
    }),
  ];
  const writes: AgentTool[] = [
    writeTool('comment', 'Write a comment on an issue or a pull request (only in the repositories this workspace may write in).', schema({ ...R, number: 'the number of the issue or pull request', body: 'the comment, Markdown, at most 20000 characters' }, ['repo', 'number', 'body']), async (i, c) => {
      const n = num(i.number, 'number');
      const body = words(i.body, 'body');
      return { argv: ['comment', `${c.repo}#${n}`, body], run: async () => { const x = (await c.send('POST', `${c.at}/issues/${n}/comments`, { body: o.redact(body) })) as J; return `commented on ${c.repo}#${n}${x.html_url ? `: ${x.html_url}` : ''}`; } };
    }),
    writeTool('issue_state', 'Close or reopen an issue or a pull request, with a comment first when given (e.g. "duplicate of #12").', schema({ ...R, number: 'the number of the issue or pull request', state: 'closed or open', comment: 'a comment written before, at most 20000 characters' }, ['repo', 'number', 'state']), async (i, c) => {
      const n = num(i.number, 'number');
      if (i.state !== 'closed' && i.state !== 'open') throw new Error('state is closed or open');
      const comment = i.comment?.trim() ? words(i.comment, 'comment') : undefined;
      return {
        argv: ['issue_state', `${c.repo}#${n}`, `state=${i.state}`, ...(comment ? [comment] : [])],
        run: async () => {
          if (comment) await c.send('POST', `${c.at}/issues/${n}/comments`, { body: o.redact(comment) });
          const x = (await c.send('PATCH', `${c.at}/issues/${n}`, { state: i.state })) as J;
          return `${c.repo}#${n} is ${x.state ?? i.state} now${comment ? ', with the comment' : ''}`;
        },
      };
    }),
    writeTool('labels', 'Add or remove labels of an issue or a pull request. Only labels the repository has: a label is never created.', schema({ ...R, number: 'the number of the issue or pull request', add: 'label names to add, separated by commas', remove: 'label names to remove, separated by commas' }, ['repo', 'number']), async (i, c) => {
      const n = num(i.number, 'number');
      const names = (v: string | undefined) => [...new Set((v ?? '').split(',').map((x) => x.trim()).filter(Boolean))];
      const add = names(i.add);
      const remove = names(i.remove);
      if (!add.length && !remove.length) throw new Error('give add or remove: label names, separated by commas');
      if (add.length + remove.length > 20) throw new Error('at most 20 labels at a time');
      const both = add.find((x) => remove.some((y) => y.toLowerCase() === x.toLowerCase()));
      if (both) throw new Error(`"${both}" is both added and removed`);
      const all: J[] = [];
      for (let p = 1; p <= 20; p++) {
        const b = (await c.json(`${c.at}/labels?limit=50&page=${p}`)) as J[];
        all.push(...b);
        if (b.length < 50) break;
      }
      const id = (name: string): number => {
        const hit = all.find((l) => String(l.name) === name) ?? all.find((l) => String(l.name).toLowerCase() === name.toLowerCase());
        if (!hit) throw new Error(`${c.repo} has no label "${name}" (it has ${all.map((l) => l.name).join(', ') || 'none'}); a label is never created here`);
        return Number(hit.id);
      };
      const addIds = add.map(id);
      const removeIds = remove.map(id);
      return {
        argv: ['labels', `${c.repo}#${n}`, ...(add.length ? [`add=${add.join(',')}`] : []), ...(remove.length ? [`remove=${remove.join(',')}`] : [])],
        run: async () => {
          if (addIds.length) await c.send('POST', `${c.at}/issues/${n}/labels`, { labels: addIds });
          for (const x of removeIds) await c.send('DELETE', `${c.at}/issues/${n}/labels/${x}`);
          return `${c.repo}#${n}: ${[add.length ? `added ${add.join(', ')}` : '', remove.length ? `removed ${remove.join(', ')}` : ''].filter(Boolean).join('; ')}`;
        },
      };
    }),
  ];
  return [...reads, ...writes.filter((t) => (o.writes ?? []).includes(t.name.slice('gitea_'.length)))];
}
