/**
 * The knowledge worker's read-only checks (SPEC §5.22.8): what core plans to look at for an item (`planChecks`), how a
 * look is made (`runChecks`, in core or in the worker's own process), and the code host's read (`giteaLook`, GET only).
 * Nothing here writes anywhere. A look that cannot be made (no access, no answer) is `ok: null`, never "fine".
 *
 * The order of the one-button check: the code host (pull requests, commits, tags, files), the live build (is a "not
 * deployed" merge in the build that runs now), then core's own settings; a server is only ever looked at through the
 * read-only Run check a person starts (a unit is left unchecked here, with that said).
 */
import { repoAllowed } from './gitea.js';
import { NOT_LIVE, SETTING_CLAIM, anchorLabel, prStateIn, type Anchor, type CheckResult } from './knowledge-score.js';

/** One look core asks for. `repo` is `owner/name` on the profile's code host. */
export type CheckJob =
  | { id: string; kind: 'pr'; repo: string; n: number; said?: 'merged' | 'open'; notLive?: boolean; shas?: string[]; live?: string }
  | { id: string; kind: 'commit'; repo: string; sha: string }
  | { id: string; kind: 'tag'; repo: string; tag: string }
  | { id: string; kind: 'file'; repo: string; path: string; absence?: boolean }
  | { id: string; kind: 'unit'; unit: string };
export const CHECK_KINDS = ['pr', 'commit', 'tag', 'file', 'unit'] as const;
/** At most this many looks for one item, and this many per run. */
export const CHECKS_PER_ITEM = 8;

/** The code host, read only. Each answer: what is there, or null (not there); a throw: it could not be read. */
export interface RepoLook {
  pull(repo: string, n: number): Promise<{ merged: boolean; state: string; sha?: string; title?: string } | null>;
  commit(repo: string, sha: string): Promise<boolean>;
  tag(repo: string, tag: string): Promise<boolean>;
  file(repo: string, path: string): Promise<boolean>;
  /** Is `sha` in the history of `live` (the build that runs)? undefined: the host cannot say (another repository). */
  inBuild(repo: string, live: string, sha: string): Promise<boolean | undefined>;
}
export type LookFor = (repo: string) => RepoLook | undefined;
export type LookFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The looks for one item, by its anchors; `live`: the commit of the build that runs now, when known. */
export function planChecks(text: string, anchors: Anchor[], live?: string): CheckJob[] {
  const out: CheckJob[] = [];
  const shas = [...text.matchAll(/\b([0-9a-f]{7,40})\b/g)].map((m) => m[1]!.toLowerCase()).filter((s) => /[a-f]/.test(s));
  for (const a of anchors) {
    const id = `${a.kind}:${anchorLabel(a)}`;
    if (a.kind === 'pr') {
      const said = prStateIn(text, a.n);
      out.push({ id, kind: 'pr', repo: a.repo, n: a.n, ...(said ? { said } : {}), ...(NOT_LIVE.test(text) ? { notLive: true, ...(live ? { live } : {}) } : {}), ...(shas.length ? { shas } : {}) });
    } else if (a.kind === 'sha') out.push({ id, kind: 'commit', repo: a.repo, sha: a.sha });
    else if (a.kind === 'tag') out.push({ id, kind: 'tag', repo: a.repo, tag: a.tag });
    else if (a.kind === 'path') out.push({ id, kind: 'file', repo: a.repo, path: a.path, ...(/no definition|missing|does not exist|disappeared|is gone|removed/i.test(text) ? { absence: true } : {}) });
    else out.push({ id, kind: 'unit', unit: a.unit });
  }
  return out.slice(0, CHECKS_PER_ITEM);
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Run the looks; every error is a "could not check" with its reason (redacted by the caller). */
export async function runChecks(jobs: CheckJob[], lookFor: LookFor, redact: (s: string) => string = (s) => s): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const j of jobs.slice(0, CHECKS_PER_ITEM)) {
    const label = j.kind === 'pr' ? `${j.repo}#${j.n}` : j.kind === 'commit' ? `commit ${j.sha.slice(0, 10)} in ${j.repo}` : j.kind === 'tag' ? `tag ${j.tag} in ${j.repo}` : j.kind === 'file' ? `${j.repo}:${j.path}` : j.unit;
    if (j.kind === 'unit') { out.push({ id: j.id, label, ok: null, note: 'a unit on a server: only a person\'s read-only Run check looks there' }); continue; }
    const look = lookFor(j.repo);
    if (!look) { out.push({ id: j.id, label, ok: null, note: 'no read access to this repository in this profile' }); continue; }
    try {
      if (j.kind === 'pr') {
        const p = await look.pull(j.repo, j.n);
        if (!p) { out.push({ id: j.id, label, ok: false, note: 'no such pull request' }); continue; }
        const state = p.merged ? 'merged' : p.state;
        if (j.said === 'merged' && !p.merged) { out.push({ id: j.id, label, ok: false, note: `the text says merged; it is ${state}`, settles: true }); continue; }
        if (j.said === 'open' && p.merged) { out.push({ id: j.id, label, ok: false, note: 'the text says open; it is merged now', stale: true, settles: true }); continue; }
        if (j.said === 'merged' && p.sha && j.shas?.length === 1 && !p.sha.startsWith(j.shas[0]!)) { out.push({ id: j.id, label, ok: false, note: `merged as ${p.sha.slice(0, 8)}, not ${j.shas[0]}`, settles: true }); continue; }
        out.push({ id: j.id, label, ok: true, note: `${state}${p.title ? ` (“${clip(p.title, 60)}”)` : ''}`, ...(j.said ? { settles: true } : {}) });
        if (j.notLive && p.merged && p.sha && j.live) {
          const inside = await look.inBuild(j.repo, j.live, p.sha).catch(() => undefined);
          if (inside === true) out.push({ id: `live:${label}`, label: `the live build ${j.live.slice(0, 8)}`, ok: false, note: `the text says not deployed; ${label} is in the build that runs now`, stale: true, settles: true });
          else if (inside === false) out.push({ id: `live:${label}`, label: `the live build ${j.live.slice(0, 8)}`, ok: true, note: `${label} is not in it yet (the text holds)`, settles: true });
          else out.push({ id: `live:${label}`, label: 'the live build', ok: null, note: 'the code host cannot compare it with the build that runs' });
        }
      } else if (j.kind === 'commit') {
        const ok = await look.commit(j.repo, j.sha);
        out.push({ id: j.id, label, ok, note: ok ? 'there' : 'not there' });
      } else if (j.kind === 'tag') {
        const ok = await look.tag(j.repo, j.tag);
        out.push({ id: j.id, label, ok, note: ok ? 'there' : 'not there' });
      } else {
        const there = await look.file(j.repo, j.path);
        if (j.absence) out.push({ id: j.id, label, ok: null, note: `the text is about it missing; it is ${there ? 'there' : 'not there'}` });
        else out.push({ id: j.id, label, ok: there, note: there ? 'the file is there' : 'no such file on the default branch' });
      }
    } catch (e) {
      out.push({ id: j.id, label, ok: null, note: clip(redact(`could not read: ${(e as Error).message}`), 200) });
    }
  }
  return out;
}

/**
 * A claim about one of core's own settings ("DOP_X is off by default", "auto mode is on"), checked against what core
 * runs with. `settings`: the names core may say the state of (never a secret's value), each on or off. Core only.
 */
export function settingCheck(text: string, settings: Record<string, boolean | undefined>): CheckResult | undefined {
  const m = SETTING_CLAIM.exec(text);
  if (!m) return undefined;
  const says = /\b(on|enabled)\b/i.test(m[0]) && !/\boff\b|disabled/i.test(m[0]);
  for (const [name, on] of Object.entries(settings)) {
    if (on === undefined || !new RegExp(`(^|[^\\w])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w]|$)`, 'i').test(text)) continue;
    return { id: `setting:${name}`, label: `the setting ${name}`, ok: on === says, note: `it is ${on ? 'on' : 'off'} now`, settles: true, ...(on !== says ? { stale: true } : {}) };
  }
  return undefined;
}

/** The answer of one GET; a redirect is refused (it would carry the token elsewhere). */
async function get(f: LookFetch, url: string, token: string): Promise<{ status: number; body: unknown }> {
  let r: Response;
  try { r = await f(url, { method: 'GET', redirect: 'manual', headers: { Authorization: `token ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) }); }
  catch { throw new Error('the code host does not answer'); }
  if (r.status >= 300 && r.status < 400) throw new Error('the code host answered with a redirect');
  if (r.status === 401 || r.status === 403) throw new Error(`the code host refused the read (${r.status})`);
  const text = await r.text();
  let body: unknown;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
  if (r.status >= 500) throw new Error(`the code host answered ${r.status}`);
  return { status: r.status, body };
}

/** Gitea, read only: pulls, git commits, tags, contents, compare. `repositories`: the credential's list (empty: any). */
export function giteaLook(l: { url: string; token: string; repositories?: string[] }, f: LookFetch = (u, i) => fetch(u, i)): RepoLook {
  const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
  const at = (repo: string) => {
    if (l.repositories && l.repositories.length && !repoAllowed(l.repositories, repo)) throw new Error(`${repo} is not in the repositories of the credential`);
    return `${l.url.replace(/\/+$/, '')}/api/v1/repos/${enc(repo)}`;
  };
  return {
    async pull(repo, n) {
      const r = await get(f, `${at(repo)}/pulls/${n}`, l.token);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new Error(`pull request ${n}: ${r.status}`);
      const b = r.body as { merged?: boolean; state?: string; merge_commit_sha?: string; title?: string };
      return { merged: !!b.merged, state: String(b.state ?? ''), ...(b.merge_commit_sha ? { sha: b.merge_commit_sha } : {}), ...(b.title ? { title: String(b.title) } : {}) };
    },
    async commit(repo, sha) {
      const r = await get(f, `${at(repo)}/git/commits/${encodeURIComponent(sha)}?stat=false&files=false&verification=false`, l.token);
      if (r.status === 200) return true;
      if (r.status === 404 || r.status === 422) return false;
      throw new Error(`commit: ${r.status}`);
    },
    async tag(repo, tag) {
      const r = await get(f, `${at(repo)}/tags/${encodeURIComponent(tag)}`, l.token);
      if (r.status === 200) return true;
      if (r.status === 404) return false;
      throw new Error(`tag: ${r.status}`);
    },
    async file(repo, path) {
      const r = await get(f, `${at(repo)}/contents/${enc(path)}`, l.token);
      if (r.status === 200) return true;
      if (r.status === 404) return false;
      throw new Error(`file: ${r.status}`);
    },
    async inBuild(repo, live, sha) {
      const r = await get(f, `${at(repo)}/compare/${encodeURIComponent(live)}...${encodeURIComponent(sha)}`, l.token);
      if (r.status !== 200) return undefined;
      const n = (r.body as { total_commits?: number } | undefined)?.total_commits;
      return typeof n === 'number' ? n === 0 : undefined;
    },
  };
}
