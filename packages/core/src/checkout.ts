/**
 * Step checkout (SPEC §8.1): before a step's agent runs, core downloads a repository at a ref with its own token and
 * puts the files into the task's worker. The token never enters the worker: core fetches the archive over the host's
 * API, keeps only plain files (no links, nothing under .git, no files that hold credentials by their name), checks the
 * limits, and writes a tar of its own making through the exec's stdin. There is no .git folder in the worker, so no
 * remote and no credential helper: whatever the agent changes leaves only through a step output core writes.
 */
import { gunzipSync } from 'node:zlib';
import { SECRET_FILE } from './outputs.js';

export type CheckoutFetch = (url: string, init?: RequestInit) => Promise<Response>;

export const CHECKOUT_MAX_BYTES = 50 * 1024 * 1024;
export const CHECKOUT_MAX_FILES = 5000;

const size = (n: number) => (n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MiB` : `${Math.max(1, Math.round(n / 1024))} KiB`);

export interface CheckoutLimits { maxBytes: number; maxFiles: number }
export interface TreeFile { path: string; mode: number; data: Buffer }
export interface Tree { files: TreeFile[]; bytes: number; skipped: { secret: string[]; links: number; git: number } }

const REF = /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*\/$)[A-Za-z0-9._/-]{1,200}$/;
export function checkRef(ref: string): string {
  const r = ref.trim();
  if (!REF.test(r)) throw new Error(`"${r.slice(0, 60)}" is not a branch, tag or commit`);
  return r;
}

/** The body, at most `max` bytes. */
async function bytesOf(r: Response, max: number, what: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of (r.body ?? []) as AsyncIterable<Uint8Array>) {
    n += c.length;
    if (n > max) { await r.body?.cancel().catch(() => undefined); throw new Error(`${what} is larger than ${size(max)}`); }
    parts.push(Buffer.from(c));
  }
  return Buffer.concat(parts);
}

export interface Download {
  commit: string;
  ref: string;
  gz: Buffer;
  /**
   * The ref asked for that core did not take (`orDefault`): `ref` is the default branch then. Either it does not exist,
   * or it is "main" or "master" while the repository's default branch is another one (an old branch of that name).
   */
  missing?: string;
  /** The repository's default branch as the host reports it, when core read it (no ref, or "main"/"master"). */
  defaultBranch?: string;
}

/**
 * Branch names a ticket gives for "the main branch" without knowing the repository's own: with `orDefault` they always
 * mean the repository's default branch as the host reports it, also when an old branch of that name still exists.
 */
export const DEFAULT_BRANCH_NAMES = ['main', 'master'];
export const isDefaultBranchName = (ref: string | undefined): boolean => !!ref && DEFAULT_BRANCH_NAMES.includes(ref);

interface HostApi {
  host: string;
  get(url: string, headers: Record<string, string>): Promise<Response>;
  failed(r: Response, what: string): Promise<never>;
  auth: Record<string, string>;
  base: string;
  at: string;
  defaultBranch(): Promise<string>;
  commitOf(ref: string): Promise<string>;
}

type HostOpts = { host: 'gitea' | 'github'; url?: string; token: string; repo: string; fetch?: CheckoutFetch; signal?: AbortSignal };

function hostApi(o: HostOpts): HostApi {
  const f = o.fetch ?? ((u, i) => fetch(u, i));
  const host = o.host === 'gitea' ? 'Gitea' : 'GitHub';
  const base = o.host === 'gitea' ? `${(o.url ?? '').replace(/\/+$/, '')}/api/v1` : (o.url ?? 'https://api.github.com').replace(/\/+$/, '');
  const auth: Record<string, string> = o.host === 'gitea' ? { Authorization: `token ${o.token}` } : { Authorization: `Bearer ${o.token}`, 'X-GitHub-Api-Version': '2022-11-28' };
  const signal = () => (o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000));
  const get = async (url: string, headers: Record<string, string>): Promise<Response> => {
    try { return await f(url, { headers, redirect: 'manual', signal: signal() }); } catch { throw new Error(`${host} does not answer`); }
  };
  const failed = async (r: Response, what: string): Promise<never> => {
    await r.body?.cancel().catch(() => undefined);
    if (r.status === 401) throw new Error(`${host} refused the token`);
    if (r.status === 403) throw new Error(`${host} refused this (${what}): the token has no read right for it`);
    if (r.status === 404) throw Object.assign(new Error(`${what}: not found (or the token may not see it)`), { notFound: true });
    if (r.status >= 300 && r.status < 400) throw new Error(`${host} answered with a redirect (${what}): the repository was renamed, or the address is wrong`);
    throw new Error(`${what}: ${host} answered ${r.status}`);
  };
  const json = async (path: string, what: string): Promise<any> => {
    const r = await get(`${base}${path}`, { ...auth, Accept: 'application/json' });
    if (!r.ok) return failed(r, what);
    try { return JSON.parse((await bytesOf(r, 4 * 1024 * 1024, 'the answer')).toString('utf8')); } catch { throw new Error(`the answer of ${host} is not JSON`); }
  };
  const at = `/repos/${o.repo}`;
  return {
    host, get, failed, auth, base, at,
    async defaultBranch() {
      const d = String((await json(at, o.repo)).default_branch ?? '');
      if (!d) throw new Error(`${o.repo} has no default branch (an empty repository?)`);
      return d;
    },
    async commitOf(ref: string): Promise<string> {
      let c: string;
      if (o.host === 'gitea') {
        const q = new URLSearchParams({ sha: ref, limit: '1', stat: 'false', files: 'false', verification: 'false' });
        const list = (await json(`${at}/commits?${q.toString()}`, `${ref} of ${o.repo}`)) as { sha?: string }[];
        c = String(list?.[0]?.sha ?? '');
      } else {
        c = String((await json(`${at}/commits/${encodeURIComponent(ref)}`, `${ref} of ${o.repo}`)).sha ?? '');
      }
      if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c)) throw new Error(`${ref} of ${o.repo} has no commit`);
      return c;
    },
  };
}

const notFound = (e: unknown) => !!(e as { notFound?: boolean } | undefined)?.notFound;

export interface ResolvedRef { ref: string; commit: string; missing?: string; defaultBranch?: string }

/**
 * The ref a checkout or a plan takes, pinned to its commit, as the host has it now. No ref: the default branch the
 * host reports (never a name core assumes). With `orDefault`, "main" or "master" is the default branch too. A ref
 * that is not found is read once more (a branch pushed a moment ago, a default branch renamed since the first read),
 * then fails with an error that names the default branch: `notFound` is set on it.
 */
export async function resolveRef(o: HostOpts & { ref?: string; orDefault?: boolean }, api: HostApi = hostApi(o)): Promise<ResolvedRef> {
  const asked = o.ref ? checkRef(o.ref) : undefined;
  const pick = async (): Promise<{ ref: string; missing?: string; defaultBranch?: string }> => {
    if (!asked) { const d = await api.defaultBranch(); return { ref: d, defaultBranch: d }; }
    if (o.orDefault && isDefaultBranchName(asked)) {
      const d = await api.defaultBranch();
      return d === asked ? { ref: d, defaultBranch: d } : { ref: d, missing: asked, defaultBranch: d };
    }
    return { ref: asked };
  };
  let p = await pick();
  try { return { ...p, commit: await api.commitOf(p.ref) }; } catch (e) { if (!notFound(e)) throw e; }
  p = await pick();
  try { return { ...p, commit: await api.commitOf(p.ref) }; } catch (e) {
    if (!notFound(e) || !asked) throw e;
    const d = await api.defaultBranch().catch(() => '');
    throw Object.assign(new Error(`${asked} is not a branch, tag or commit of ${o.repo} (read twice)${d && d !== asked ? `; its default branch is ${d}` : ''}: name an existing branch, or leave the ref out for the default branch`), { notFound: true });
  }
}

/**
 * Download a repository archive at a ref. The ref is first pinned to its commit, so what is audited is exactly what
 * the worker gets. A redirect of the archive (to storage, as GitHub's codeload) is followed once without the token;
 * a redirect of an API call is refused (a renamed repository would slip past the credential's list).
 */
export async function downloadArchive(o: HostOpts & { ref?: string; maxBytes?: number; /** "main" or "master": the default branch the host reports (and say so in `missing` when it is another). */ orDefault?: boolean }): Promise<Download> {
  const api = hostApi(o);
  const { get, failed, auth, base, at, host } = api;
  const r0 = await resolveRef(o, api);
  const { commit, ref } = r0;
  const archive = o.host === 'gitea' ? `${base}${at}/archive/${commit}.tar.gz` : `${base}${at}/tarball/${commit}`;
  let r = await get(archive, auth);
  if (r.status >= 300 && r.status < 400) {
    const loc = r.headers.get('location');
    await r.body?.cancel().catch(() => undefined);
    const next = loc ? new URL(loc, archive) : undefined;
    if (!next || (next.protocol !== 'https:' && next.origin !== new URL(archive).origin)) throw new Error(`${host} sent the archive to an address that is not https`);
    r = await get(next.toString(), {}); // the storage address is signed: the token is not sent along
  }
  if (!r.ok) return failed(r, `the archive of ${o.repo} at ${ref}`);
  const gz = await bytesOf(r, o.maxBytes ?? CHECKOUT_MAX_BYTES, `the archive of ${o.repo}`);
  return { commit, ref, gz, ...(r0.missing ? { missing: r0.missing } : {}), ...(r0.defaultBranch ? { defaultBranch: r0.defaultBranch } : {}) };
}

// ---------------------------------------------------------------- tar
const cstr = (b: Buffer, at: number, n: number) => { const s = b.subarray(at, at + n); const z = s.indexOf(0); return (z < 0 ? s : s.subarray(0, z)).toString('utf8'); };
const octal = (b: Buffer, at: number, n: number) => {
  if (b[at]! & 0x80) throw new Error('the archive has an entry too large to read');
  const s = cstr(b, at, n).trim();
  return s ? Number.parseInt(s, 8) : 0;
};

/** A path from an archive as a path in the checkout, or the reason it is left out. */
function clean(path: string): string | 'git' | 'secret' | undefined {
  const parts = path.split('/').filter((x) => x && x !== '.');
  if (!parts.length || path.startsWith('/') || parts.includes('..')) return undefined;
  if (parts[0] === '.git' || parts.includes('.git')) return 'git';
  const p = parts.join('/');
  if (SECRET_FILE.test(p)) return 'secret';
  return p;
}

/**
 * Read a .tar.gz archive of a repository: plain files only, the archive's top folder stripped (Gitea and GitHub both
 * put one), within the limits. Links, devices and anything under .git are left out; files that hold credentials by
 * their name too (listed in `skipped.secret`).
 */
export function readArchive(gz: Buffer, l: CheckoutLimits = { maxBytes: CHECKOUT_MAX_BYTES, maxFiles: CHECKOUT_MAX_FILES }): Tree {
  let buf: Buffer;
  try { buf = gunzipSync(gz, { maxOutputLength: l.maxBytes + (l.maxFiles + 64) * 1536 }); } catch (e) {
    throw new Error((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError ? `the repository is larger than ${size(l.maxBytes)}` : 'the archive is not a gzip file');
  }
  const raw: { path: string; mode: number; data: Buffer }[] = [];
  const skipped: Tree['skipped'] = { secret: [], links: 0, git: 0 };
  let long: string | undefined;
  let pax: string | undefined;
  let entries = 0;
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (sum !== octal(h, 148, 8)) throw new Error('the archive is not a tar file');
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156]!);
    const data = buf.subarray(off + 512, off + 512 + size);
    if (data.length < size) throw new Error('the archive ends early');
    off += 512 + Math.ceil(size / 512) * 512;
    if (++entries > l.maxFiles * 4 + 100) throw new Error(`the repository has more than ${l.maxFiles} files`);
    if (type === 'x') {
      for (const m of data.toString('utf8').matchAll(/(\d+) path=([^\n]*)\n/g)) pax = m[2];
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') { long = cstr(data, 0, data.length); continue; }
    const prefix = cstr(h, 257, 6).startsWith('ustar') ? cstr(h, 345, 155) : '';
    const name = long ?? pax ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
    long = undefined;
    pax = undefined;
    if (type === '5') continue;
    if (type !== '0' && type !== '\0' && type !== '7') { skipped.links++; continue; }
    raw.push({ path: name, mode: octal(h, 100, 8), data });
  }
  // the archive's top folder (repo/ on Gitea, owner-repo-sha/ on GitHub)
  const top = raw.length && raw.every((f) => f.path.includes('/') && f.path.split('/')[0] === raw[0]!.path.split('/')[0]) ? raw[0]!.path.split('/')[0]!.length + 1 : 0;
  const files: TreeFile[] = [];
  let bytes = 0;
  for (const f of raw) {
    const p = clean(f.path.slice(top));
    if (p === undefined) { skipped.links++; continue; }
    if (p === 'git') { skipped.git++; continue; }
    if (p === 'secret') { skipped.secret.push(f.path.slice(top)); continue; }
    bytes += f.data.length;
    if (bytes > l.maxBytes) throw new Error(`the repository is larger than ${size(l.maxBytes)}`);
    if (files.length >= l.maxFiles) throw new Error(`the repository has more than ${l.maxFiles} files`);
    files.push({ path: p, mode: f.mode & 0o111 ? 0o755 : 0o644, data: f.data });
  }
  return { files, bytes, skipped };
}

function header(name: string, size: number, mode: number, type: string): Buffer {
  const h = Buffer.alloc(512);
  const put = (s: string, at: number, n: number) => { h.write(s, at, n, 'utf8'); };
  const oct = (v: number, at: number, n: number) => put(`${v.toString(8).padStart(n - 1, '0')}\0`, at, n);
  put(name, 0, 100);
  oct(mode, 100, 8);
  oct(10001, 108, 8);
  oct(10001, 116, 8);
  oct(size, 124, 12);
  oct(0, 136, 12);
  put(type, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  h.fill(32, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}
const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);

/** A tar of these files, made by core (plain files, clean relative paths): what the worker extracts. */
export function writeTar(files: TreeFile[]): Buffer {
  const out: Buffer[] = [];
  for (const f of files) {
    if (Buffer.byteLength(f.path) > 99 || /[^\x20-\x7e]/.test(f.path)) {
      // a long or non-ASCII name: a pax header carries it
      const rec = (s: string) => { let n = Buffer.byteLength(s) + 3; for (;;) { const t = `${n} ${s}\n`; if (Buffer.byteLength(t) === n) return t; n = Buffer.byteLength(t); } };
      const body = Buffer.from(rec(`path=${f.path}`), 'utf8');
      out.push(header('././@PaxHeader', body.length, 0o644, 'x'), body, pad(body.length));
    }
    out.push(header(Buffer.from(f.path).subarray(0, 99).toString('latin1').replace(/[^\x20-\x7e]/g, '_'), f.data.length, f.mode, '0'), f.data, pad(f.data.length));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}
