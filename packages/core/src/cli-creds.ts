/**
 * Credentials from the person's own CLIs (docs/cli-credentials.md): what `gh`, `glab`, git's credential helper,
 * `~/.netrc`, the Atlassian CLI, kubectl, the AWS CLI and Docker are signed in to, found when dop starts on that
 * person's machine, and offered once for consent (Inbox → Needs you, Connections → Found on this machine).
 *
 * - `scanCliSignIns`: asks each CLI who it is signed in as, with a time limit, never interactively (no prompt, no
 *   browser, no second keychain dialog: a source the person denied is not asked again until they press Scan again).
 *   Only metadata is kept: host, account, token scopes, expiry when the CLI says it. `git credential fill` answers a
 *   password too: it is dropped at once, never kept, logged or returned.
 * - `sourceSecret`: a Credential whose `source` names one of these (`{ cli: gh, host }`, `{ git-credential: host }`,
 *   `{ netrc: host }`) gets its value here at use time, so a token gh rotated is the one used, and a sign-in removed
 *   on the machine shows as "source gone" instead of an old copy that still works.
 * - `credentialReach`: the repositories and organisations a credential can reach, by read-only API calls, for the
 *   person to see and to pick the repositories git may push to (writeRepositories; none: read-only).
 */
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { Credential, SourceRef } from '@devops-operator/resources';
import { gitRepoConfigs, homePath, readText, seen, type HostLayout } from './discover-paths.js';
export { CHECKOUT_FOLDERS, gitRepoConfigs } from './discover-paths.js';
import { parseIni, scanHost, slug } from './discover.js';

// ---------------------------------------------------------------- running a CLI

export interface CliExecResult { code: number; stdout: string; stderr: string; timedOut?: boolean }
/** Run a CLI without a shell: argv, its environment, what to write to its stdin, a time limit. */
export type CliExec = (argv: string[], o: { env: Record<string, string>; input?: string; timeoutMs: number; /** its working folder (default: this process's) */ cwd?: string }) => Promise<CliExecResult>;

/** The real one: killed at the time limit; a missing binary is exit 127. */
export const cliExec: CliExec = (argv, o) => new Promise((resolve) => {
  let out = '', err = '', done = false, timedOut = false;
  // its own process group: at the time limit the CLI and whatever it started (a credential helper) are killed
  const p = spawn(argv[0]!, argv.slice(1), { env: o.env, ...(o.cwd ? { cwd: o.cwd } : {}), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const finish = (r: CliExecResult) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
  const timer = setTimeout(() => {
    timedOut = true;
    try { if (p.pid && process.platform !== 'win32') process.kill(-p.pid, 'SIGKILL'); else p.kill('SIGKILL'); } catch { p.kill('SIGKILL'); }
    // a grandchild that kept the pipes open must not keep the caller waiting
    finish({ code: 124, stdout: out, stderr: `${argv[0]}: no answer within ${Math.round(o.timeoutMs / 1000)} s`, timedOut: true });
  }, o.timeoutMs);
  p.stdout.on('data', (c: Buffer) => { if (out.length < 4_000_000) out += c.toString('utf8'); });
  p.stderr.on('data', (c: Buffer) => { if (err.length < 200_000) err += c.toString('utf8'); });
  p.on('error', (e: NodeJS.ErrnoException) => finish({ code: e.code === 'ENOENT' ? 127 : 126, stdout: '', stderr: e.code === 'ENOENT' ? `${argv[0]}: not installed here` : e.message }));
  p.on('close', (code) => finish({ code: timedOut ? 124 : code ?? 1, stdout: out, stderr: timedOut ? `${argv[0]}: no answer within ${Math.round(o.timeoutMs / 1000)} s` : err, ...(timedOut ? { timedOut } : {}) }));
  p.stdin.on('error', () => undefined);
  p.stdin.end(o.input ?? '');
});

/** The environment of a CLI call: the person's home folder as seen here, never core's own variables, never a prompt. */
export function cliEnv(l: HostLayout, path: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: seen(l, l.home), PATH: path, LANG: 'C.UTF-8', NO_COLOR: '1', TERM: 'dumb',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false',
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never', GCM_GUI_PROMPT: 'false',
    ...extra,
  };
}

const first = (s: string) => s.trim().split(/\r?\n/)[0]?.trim() ?? '';
/** A keychain that said no (the person pressed Deny, or the keychain is locked): asked again only on Scan again. */
const DENIED = /(user (canceled|cancelled)|denied|not allowed|interaction is not allowed|errSecAuthFailed|errSecInteractionNotAllowed|-128\b|keychain is locked|secret service.*(locked|dismissed)|prompt dismissed)/i;
/** A host name as the sources and the remotes give it. */
export const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?$/;

// ---------------------------------------------------------------- what was found

export type CliVia = 'gh' | 'glab' | 'git-credential' | 'netrc' | 'acli' | 'kubeconfig' | 'aws-config' | 'docker-config';
export type CliService = 'GitHub' | 'GitLab' | 'Bitbucket' | 'Git' | 'Atlassian' | 'Kubernetes' | 'AWS' | 'Docker';

export interface CliSignIn {
  /** Stable over scans: `<via>:<host or name>[:<account>]`. */
  id: string;
  via: CliVia;
  service: CliService;
  host?: string;
  account?: string;
  /** Token scopes, when the CLI says them (gh). */
  scopes?: string[];
  /** When the token ends, when the CLI or git says it (ISO time). */
  expires?: string;
  /** Where the CLI keeps the secret: keyring, its own file, a credential helper's name. Never the secret. */
  stored?: string;
  title: string;
  /** Detail lines: names only. */
  facts: string[];
  /** The Credential that connects it by reference (no workspace; the service sets it), or why there is none. */
  credential?: Record<string, unknown>;
  cannot?: string;
  /** An admin-looking name (kubectl, AWS): not ticked; connecting it needs an approved step for each use (W1). */
  admin?: boolean;
  /** Bitbucket: the workspace of the first checkout seen (for a stored copy's connection). */
  workspace?: string;
  /** Ticked when the card opens. */
  checked: boolean;
}

export interface CliScan {
  at: number;
  items: CliSignIn[];
  /** What could not be asked and why (not installed, no answer in time): names only. */
  skipped: { what: string; why: string }[];
  /** Sources whose keychain said no this time: `gh`, `glab`, `acli`, `git-credential:<host>`. */
  denied: string[];
  /** Sources passed over because they were denied before (the person presses Scan again to ask them). */
  passed: string[];
}

const API = 'dop.hypersurgery.dev/v1alpha1';
const FOUND = 'dop.hypersurgery.dev/found-on';
const credDoc = (name: string, type: Credential['spec']['type'], source: SourceRef, found: string, extra: Record<string, unknown> = {}) =>
  ({ apiVersion: API, kind: 'Credential', metadata: { name, annotations: { [FOUND]: found } }, spec: { type, source, ...extra } });

// ---------------------------------------------------------------- gh

/** `gh auth status --json hosts` (gh 2.61 and later), or its text: host, login, where the token is, scopes. */
export function parseGhStatus(stdout: string, stderr = ''): { host: string; login: string; active: boolean; tokenSource?: string; scopes: string[]; ok: boolean; error?: string }[] {
  const out: ReturnType<typeof parseGhStatus> = [];
  const scopesOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[,\s]+/) : []).map((x) => x.replace(/'/g, '').trim()).filter(Boolean);
  try {
    const j = JSON.parse(stdout) as { hosts?: Record<string, { login?: string; active?: boolean; state?: string; tokenSource?: string; scopes?: unknown; error?: string }[]> };
    if (j && typeof j.hosts === 'object') {
      for (const [host, accts] of Object.entries(j.hosts ?? {})) for (const a of accts ?? []) {
        if (!a.login) continue;
        out.push({ host, login: a.login, active: a.active !== false, scopes: scopesOf(a.scopes), ok: (a.state ?? 'success') === 'success', ...(a.tokenSource ? { tokenSource: a.tokenSource } : {}), ...(a.error ? { error: String(a.error).slice(0, 200) } : {}) });
      }
      return out;
    }
  } catch { /* the text */ }
  let host = '';
  let cur: (typeof out)[number] | undefined;
  for (const raw of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    if (/^[A-Za-z0-9][A-Za-z0-9.-]*(:\d+)?\s*$/.test(raw)) { host = raw.trim(); cur = undefined; continue; }
    const line = raw.trim();
    const ok = /Logged in to (\S+?) (?:account|as) (\S+?)\s*(?:\(([^)]*)\))?$/.exec(line.replace(/^[✓X✗!-]\s*/, ''));
    if (ok) {
      const bad = /^(X|✗)|Failed to log in/i.test(line);
      const src = ok[3] ?? '';
      cur = { host: ok[1] ?? host, login: ok[2]!, active: true, scopes: [], ok: !bad, ...(src ? { tokenSource: /keyring/i.test(src) ? 'keyring' : /^GH_|^GITHUB_/.test(src) ? src : 'oauth_token' } : {}) };
      out.push(cur);
      continue;
    }
    const failed = /Failed to log in to (\S+) (?:account|as) (\S+)/.exec(line);
    if (failed) { cur = { host: failed[1]!, login: failed[2]!, active: true, scopes: [], ok: false, error: line.slice(0, 200) }; out.push(cur); continue; }
    if (!cur) continue;
    const sc = /Token scopes:\s*(.*)$/i.exec(line);
    if (sc) cur.scopes = scopesOf(sc[1]!.replace(/none/i, ''));
    if (/Active account:\s*false/i.test(line)) cur.active = false;
  }
  return out;
}

async function scanGh(o: ScanOptions, r: CliScan): Promise<void> {
  if (o.skip.has('gh')) { r.passed.push('gh'); return; }
  const env = cliEnv(o.layout, o.path, { GH_CONFIG_DIR: seen(o.layout, homePath(o.layout, '.config/gh')) });
  let res = await o.exec(['gh', 'auth', 'status', '--json', 'hosts'], { env, timeoutMs: o.timeoutMs });
  if (res.code === 127) return; // gh is not installed: nothing to say
  if (res.code !== 0 && /unknown flag|unknown shorthand|accepts no|invalid argument/i.test(res.stderr)) res = await o.exec(['gh', 'auth', 'status'], { env, timeoutMs: o.timeoutMs });
  if (res.timedOut) { r.skipped.push({ what: 'gh', why: res.stderr }); return; }
  if (DENIED.test(res.stderr)) { r.denied.push('gh'); r.skipped.push({ what: 'gh', why: 'the keychain did not give gh its token (denied or locked): Scan again asks once more' }); return; }
  for (const a of parseGhStatus(res.stdout, res.stderr)) {
    if (!a.ok) { r.skipped.push({ what: `gh ${a.host} ${a.login}`, why: `not signed in any more (gh auth login on your machine)${a.error ? `: ${a.error}` : ''}` }); continue; }
    const enterprise = a.host !== 'github.com';
    const name = slug('github', enterprise ? a.host : '', a.login);
    const stored = a.tokenSource === 'keyring' ? 'the system keychain' : a.tokenSource === 'oauth_token' ? 'gh\'s own file' : a.tokenSource ? `the variable ${a.tokenSource}` : undefined;
    r.items.push({
      id: `gh:${a.host}:${a.login}`, via: 'gh', service: 'GitHub', host: a.host, account: a.login, scopes: a.scopes, ...(stored ? { stored } : {}),
      title: `GitHub${enterprise ? ` ${a.host}` : ''}: ${a.login}`,
      facts: [`gh is signed in to ${a.host} as ${a.login}${a.active ? '' : ' (not the active account)'}`, ...(a.scopes.length ? [`scopes ${a.scopes.join(', ')}`] : []), ...(stored ? [`token kept in ${stored}`] : [])],
      credential: credDoc(name, enterprise ? 'git-https' : 'github-token', { cli: 'gh', host: a.host, account: a.login }, `gh ${a.host} ${a.login}`),
      checked: true,
    });
  }
}

// ---------------------------------------------------------------- glab

/** `glab auth status` (it writes to stderr): host and user of each signed-in host. */
export function parseGlabStatus(text: string): { host: string; user: string; ok: boolean; why?: string }[] {
  const out: ReturnType<typeof parseGlabStatus> = [];
  let host = '';
  for (const raw of text.split(/\r?\n/)) {
    if (/^[A-Za-z0-9][A-Za-z0-9.-]*(:\d+)?\s*$/.test(raw)) { host = raw.trim(); continue; }
    const line = raw.trim().replace(/^[✓x✗X!]\s*/, '');
    const m = /Logged in to (\S+) as (\S+)/.exec(line);
    if (m) { out.push({ host: m[1]!, user: m[2]!, ok: true }); continue; }
    const bad = /^(\S+): (api call failed|.*not logged in|.*401)/i.exec(line) ?? (host && /api call failed|401 Unauthorized|not logged in/i.test(line) ? [line, host] : null);
    if (bad && !out.some((x) => x.host === bad[1])) out.push({ host: bad[1]!, user: '', ok: false, why: line.slice(0, 200) });
  }
  return out;
}

async function scanGlab(o: ScanOptions, r: CliScan): Promise<void> {
  if (o.skip.has('glab')) { r.passed.push('glab'); return; }
  const res = await o.exec(['glab', 'auth', 'status'], { env: cliEnv(o.layout, o.path), timeoutMs: o.timeoutMs });
  if (res.code === 127) return;
  if (res.timedOut) { r.skipped.push({ what: 'glab', why: res.stderr }); return; }
  if (DENIED.test(res.stderr)) { r.denied.push('glab'); r.skipped.push({ what: 'glab', why: 'the keychain did not give glab its token (denied or locked): Scan again asks once more' }); return; }
  for (const a of parseGlabStatus(`${res.stdout}\n${res.stderr}`)) {
    if (!a.ok) { r.skipped.push({ what: `glab ${a.host}`, why: `not signed in (glab auth login on your machine)${a.why ? `: ${a.why}` : ''}` }); continue; }
    const name = slug('gitlab', a.host === 'gitlab.com' ? '' : a.host, a.user);
    r.items.push({
      id: `glab:${a.host}:${a.user}`, via: 'glab', service: 'GitLab', host: a.host, account: a.user,
      title: `GitLab${a.host === 'gitlab.com' ? '' : ` ${a.host}`}: ${a.user}`, facts: [`glab is signed in to ${a.host} as ${a.user}`],
      credential: credDoc(name, 'git-https', { cli: 'glab', host: a.host, account: a.user }, `glab ${a.host} ${a.user}`),
      checked: true,
    });
  }
}

// ---------------------------------------------------------------- git: remotes and the credential helper

/** The host and path of a remote URL (https://user@host/x/y.git, git@host:x/y.git, ssh://git@host:7999/x/y.git). */
export function remoteHost(url: string): { host: string; path: string } | undefined {
  const u = url.trim();
  let m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+)$/.exec(u);
  if (m) return { host: /^https?:/.test(u) && m[2] ? `${m[1]}:${m[2]}` : m[1]!, path: m[3]!.replace(/\.git$/, '') };
  m = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(u);
  if (m) return { host: m[1]!, path: m[2]!.replace(/\.git$/, '') };
  return undefined;
}

/** The hosts of the remotes of these checkouts, with the repository paths seen there (names only). */
export function remoteHosts(l: HostLayout, configs = gitRepoConfigs(l)): Map<string, string[]> {
  const hosts = new Map<string, string[]>();
  for (const f of configs) {
    const t = readText(l, f, 200_000);
    if (t === undefined) continue;
    for (const s of parseIni(t)) {
      if (!s.section.startsWith('remote ')) continue;
      const r = s.keys.url ? remoteHost(s.keys.url) : undefined;
      if (!r || !HOST_RE.test(r.host)) continue;
      const host = r.host.toLowerCase();
      const ps = hosts.get(host) ?? [];
      if (ps.length < 50 && !ps.includes(r.path)) ps.push(r.path);
      hosts.set(host, ps);
    }
  }
  return hosts;
}

/** The answer of `git credential fill`: user name and expiry only; the password is dropped here. */
export function parseCredentialFill(stdout: string): { username?: string; hasPassword: boolean; expires?: string } {
  let username: string | undefined, hasPassword = false, expires: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i < 0) continue;
    const k = line.slice(0, i), v = line.slice(i + 1);
    if (k === 'username') username = v;
    else if (k === 'password') hasPassword = v.length > 0;
    else if (k === 'password_expiry_utc' && /^\d+$/.test(v)) expires = new Date(Number(v) * 1000).toISOString();
  }
  return { ...(username ? { username } : {}), hasPassword, ...(expires ? { expires } : {}) };
}

/** The credential helpers git is set up with, by name (osxkeychain, manager, store, cache, libsecret). */
function helpersOf(l: HostLayout): string[] {
  const out: string[] = [];
  for (const f of ['.gitconfig', '.config/git/config']) {
    const t = readText(l, homePath(l, f));
    if (t === undefined) continue;
    for (const s of parseIni(t)) if (s.section === 'credential' || s.section.startsWith('credential ')) {
      const h = s.keys.helper;
      if (h) out.push(h.replace(/^!/, '').split(/\s/)[0]!.replace(/^git-credential-/, '').split('/').pop()!);
    }
  }
  return [...new Set(out.filter(Boolean))];
}

/** Hosts that have a CLI of their own: their sign-in comes from gh and glab, not from git's helper. */
const CLI_HOSTS = new Set(['github.com', 'gitlab.com']);

async function fill(o: ScanOptions | ResolveOptions, host: string): Promise<CliExecResult> {
  return o.exec(['git', 'credential', 'fill'], { env: cliEnv(o.layout, o.path, { GIT_CONFIG_NOSYSTEM: process.env.DOP_GIT_NOSYSTEM === '1' ? '1' : '0' }), input: `protocol=https\nhost=${host}\n\n`, timeoutMs: o.timeoutMs });
}

async function scanGit(o: ScanOptions, r: CliScan, covered: Set<string>): Promise<void> {
  const remotes = remoteHosts(o.layout);
  const hosts = [...new Set(['bitbucket.org', ...remotes.keys()])].filter((h) => !CLI_HOSTS.has(h) && !covered.has(h)).slice(0, 12);
  const helpers = helpersOf(o.layout);
  for (const host of hosts) {
    const key = `git-credential:${host}`;
    if (o.skip.has(key)) { r.passed.push(key); continue; }
    const res = await fill(o, host);
    if (res.code === 127) return; // no git here
    if (res.timedOut) { r.skipped.push({ what: `git credential ${host}`, why: res.stderr }); continue; }
    if (DENIED.test(res.stderr)) { r.denied.push(key); r.skipped.push({ what: `git credential ${host}`, why: 'the keychain said no: Scan again asks once more' }); continue; }
    if (res.code !== 0) continue; // git has nothing for it
    const f = parseCredentialFill(res.stdout);
    if (!f.hasPassword || !f.username) continue;
    const bb = host === 'bitbucket.org';
    const paths = remotes.get(host) ?? [];
    const name = slug(bb ? 'bitbucket' : 'git', bb ? '' : host, f.username);
    r.items.push({
      id: `git-credential:${host}:${f.username}`, via: 'git-credential', service: bb ? 'Bitbucket' : 'Git', host, account: f.username, ...(f.expires ? { expires: f.expires } : {}),
      ...(bb && paths[0]?.includes('/') ? { workspace: paths[0].split('/')[0]! } : {}),
      ...(helpers.length ? { stored: `git's credential helper ${helpers.join(', ')}` } : {}),
      title: `${bb ? 'Bitbucket' : host}: ${f.username}`,
      facts: [`git's credential helper${helpers.length ? ` (${helpers.join(', ')})` : ''} has a sign-in for ${host} as ${f.username}`, ...(paths.length ? [`your checkouts use ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` and ${paths.length - 3} more` : ''}`] : []), ...(f.expires ? [`ends ${f.expires.slice(0, 10)}`] : [])],
      credential: credDoc(name, bb ? 'bitbucket-token' : 'git-https', { 'git-credential': host }, `git credential ${host} ${f.username}`),
      checked: true,
    });
    covered.add(host);
  }
}

// ---------------------------------------------------------------- ~/.netrc

/** The entries of a .netrc: machine and login, and whether a password is there; `withPassword` only at use time. */
export function parseNetrc(text: string, withPassword = false): { machine: string; login?: string; hasPassword: boolean; password?: string }[] {
  const out: ReturnType<typeof parseNetrc> = [];
  const tok = text.replace(/^\s*#.*$/gm, '').split(/\s+/).filter(Boolean);
  let cur: (typeof out)[number] | undefined;
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i]!;
    if (t === 'machine') { cur = { machine: tok[++i] ?? '', hasPassword: false }; out.push(cur); continue; }
    if (t === 'default') { cur = undefined; continue; }
    if (t === 'macdef') { cur = undefined; while (i + 1 < tok.length && tok[i + 1] !== 'machine') i++; continue; }
    if (!cur) continue;
    if (t === 'login') cur.login = tok[++i];
    else if (t === 'password') { const v = tok[++i]; cur.hasPassword = !!v; if (withPassword && v) cur.password = v; }
    else if (t === 'account') i++;
  }
  return out.filter((x) => x.machine && HOST_RE.test(x.machine));
}

const NETRC = ['.netrc', '_netrc'];

function scanNetrc(o: ScanOptions, r: CliScan, covered: Set<string>): void {
  for (const f of NETRC) {
    const t = readText(o.layout, homePath(o.layout, f), 500_000);
    if (t === undefined) continue;
    for (const e of parseNetrc(t)) {
      if (!e.login || !e.hasPassword || covered.has(e.machine)) continue;
      const bb = e.machine === 'bitbucket.org';
      const gh = e.machine === 'github.com';
      const name = slug(bb ? 'bitbucket' : gh ? 'github' : 'netrc', bb || gh ? '' : e.machine, e.login);
      r.items.push({
        id: `netrc:${e.machine}:${e.login}`, via: 'netrc', service: bb ? 'Bitbucket' : gh ? 'GitHub' : 'Git', host: e.machine, account: e.login, stored: `~/${f}`,
        title: `${bb ? 'Bitbucket' : gh ? 'GitHub' : e.machine}: ${e.login} (~/${f})`, facts: [`~/${f} has machine ${e.machine} with login ${e.login}`],
        credential: credDoc(name, bb ? 'bitbucket-token' : gh ? 'github-token' : 'git-https', { netrc: e.machine }, `netrc ${e.machine} ${e.login}`),
        checked: true,
      });
      covered.add(e.machine);
    }
    break; // the first file there, as curl and git read it
  }
}

// ---------------------------------------------------------------- the Atlassian CLI

async function scanAcli(o: ScanOptions, r: CliScan): Promise<void> {
  if (o.skip.has('acli')) { r.passed.push('acli'); return; }
  const res = await o.exec(['acli', 'jira', 'auth', 'status'], { env: cliEnv(o.layout, o.path), timeoutMs: o.timeoutMs });
  if (res.code === 127) return;
  if (res.timedOut) { r.skipped.push({ what: 'acli', why: res.stderr }); return; }
  if (DENIED.test(res.stderr)) { r.denied.push('acli'); return; }
  if (res.code !== 0) return;
  const text = `${res.stdout}\n${res.stderr}`;
  const site = /(?:site|url)\s*[:=]?\s*(?:https?:\/\/)?([A-Za-z0-9-]+\.atlassian\.net)/i.exec(text)?.[1] ?? /([A-Za-z0-9-]+\.atlassian\.net)/.exec(text)?.[1];
  const email = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(text)?.[1];
  if (!site) return;
  r.items.push({
    id: `acli:${site}${email ? `:${email}` : ''}`, via: 'acli', service: 'Atlassian', host: site, ...(email ? { account: email } : {}),
    title: `Atlassian ${site}${email ? `: ${email}` : ''}`, facts: [`the Atlassian CLI is signed in to ${site}${email ? ` as ${email}` : ''}`],
    cannot: 'The Atlassian CLI does not hand its token to other programs: make an API token and store it in Connections (Jira).',
    checked: false,
  });
}

// ---------------------------------------------------------------- kubectl, AWS, Docker: from their files, names only

function fromFiles(o: ScanOptions, r: CliScan): void {
  let d: ReturnType<typeof scanHost>;
  try { d = scanHost(o.layout, o.now); } catch (e) { r.skipped.push({ what: 'config files', why: (e as Error).message.slice(0, 200) }); return; }
  for (const f of d.findings) {
    const draft = f.drafts.find((x) => x.kind === 'Credential');
    const admin = f.warnings.some((w) => w.code === 'admin');
    if (f.tool === 'kubectl' && draft) {
      const ctx = String(((draft.doc.spec as Record<string, unknown>).fromHostConfig as Record<string, unknown>).context);
      r.items.push({ id: `kubeconfig:${ctx}`, via: 'kubeconfig', service: 'Kubernetes', account: ctx, title: f.title, facts: f.facts, credential: draft.doc, ...(admin ? { admin } : {}), checked: draft.checked && !admin });
    } else if (f.tool === 'aws' && draft) {
      const prof = String(((draft.doc.spec as Record<string, unknown>).fromHostConfig as Record<string, unknown>).profile);
      r.items.push({ id: `aws-config:${prof}`, via: 'aws-config', service: 'AWS', account: prof, title: f.title, facts: f.facts, credential: draft.doc, ...(admin ? { admin } : {}), checked: draft.checked && !admin });
    } else if (f.tool === 'docker') {
      const reg = f.id.slice('docker:registry:'.length);
      r.items.push({ id: `docker-config:${reg}`, via: 'docker-config', service: 'Docker', host: reg, title: f.title, facts: f.facts,
        cannot: 'Workers pull with their own pull secret: a registry sign-in of yours is shown here, never used.', checked: false });
    }
  }
}

// ---------------------------------------------------------------- the scan

export interface ScanOptions {
  layout: HostLayout;
  exec: CliExec;
  /** PATH of the CLI calls. */
  path: string;
  /** Per call; 10 s by default. */
  timeoutMs: number;
  /** Sources not to ask (denied before): `gh`, `glab`, `acli`, `git-credential:<host>`. */
  skip: Set<string>;
  now: number;
}

/** Ask every CLI who it is signed in as: metadata only, one call each with a time limit, never interactively. */
export async function scanCliSignIns(o: { layout: HostLayout; exec?: CliExec; path?: string; timeoutMs?: number; skip?: Iterable<string>; now?: number }): Promise<CliScan> {
  const opts: ScanOptions = { layout: o.layout, exec: o.exec ?? cliExec, path: o.path ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', timeoutMs: o.timeoutMs ?? 10_000, skip: new Set(o.skip ?? []), now: o.now ?? Date.now() };
  const r: CliScan = { at: opts.now, items: [], skipped: [], denied: [], passed: [] };
  const step = async (what: string, f: () => Promise<void> | void) => { try { await f(); } catch (e) { r.skipped.push({ what, why: (e as Error).message.slice(0, 200) }); } };
  await step('gh', () => scanGh(opts, r));
  await step('glab', () => scanGlab(opts, r));
  // a host gh or glab signs in to is theirs; git's helper and ~/.netrc are asked for the others
  const covered = new Set(r.items.map((x) => x.host!).filter(Boolean));
  await step('git', () => scanGit(opts, r, covered));
  await step('netrc', () => scanNetrc(opts, r, covered));
  await step('acli', () => scanAcli(opts, r));
  await step('files', () => fromFiles(opts, r));
  return r;
}

// ---------------------------------------------------------------- at use time: the value of a reference

export interface ResolveOptions { layout: HostLayout; exec: CliExec; path: string; timeoutMs: number }

/** The source names a sign-in that is not there (any more): the person signed out, or removed it. */
export class SourceGoneError extends Error {
  constructor(message: string) { super(`source gone: ${message}`); this.name = 'SourceGoneError'; }
}
/** The CLI the source names is not installed where the host helper runs (a container without it). */
export class SourceUnreachableError extends Error {
  constructor(message: string) { super(`source not reachable here: ${message}`); this.name = 'SourceUnreachableError'; }
}

/** The root secret in the form of the credential's type, from the user name and token a source gave. */
export function rootOf(type: Credential['spec']['type'], host: string, username: string | undefined, token: string): string {
  switch (type) {
    case 'github-token': return token;
    case 'bitbucket-token': return JSON.stringify({ ...(username ? { username } : {}), token });
    case 'git-https': return JSON.stringify({ host, username: username || 'x-access-token', token });
    default: throw new SourceGoneError(`a ${type} credential cannot come from a CLI sign-in`);
  }
}

/** A short description of a reference source, for pages and messages: `gh · github.com · anna`. */
export function describeSource(s: SourceRef | undefined): string | undefined {
  if (!s) return undefined;
  if (s.cli) return [s.cli, s.host ?? (s.cli === 'gh' ? 'github.com' : 'gitlab.com'), s.account].filter(Boolean).join(' · ');
  if (s['git-credential']) return `git credential · ${s['git-credential']}`;
  if (s.netrc) return `~/.netrc · ${s.netrc}`;
  if (s.file) return `credentials file ${s.file} · ${s.item ?? '?'}`;
  return undefined;
}

/** Ask the source for its value now (the host helper does this, for one step); never stored, never logged. */
export async function sourceSecret(src: SourceRef, type: Credential['spec']['type'], o: ResolveOptions): Promise<{ value: string; expiresAt?: number }> {
  const missing = (r: CliExecResult, what: string) => { if (r.code === 127) throw new SourceUnreachableError(`${what} is not installed where the host helper runs: use Store a copy, or run dop on your machine`); };
  if (src.cli === 'gh') {
    const host = src.host ?? 'github.com';
    const r = await o.exec(['gh', 'auth', 'token', '--hostname', host, ...(src.account ? ['--user', src.account] : [])], { env: cliEnv(o.layout, o.path, { GH_CONFIG_DIR: seen(o.layout, homePath(o.layout, '.config/gh')) }), timeoutMs: o.timeoutMs });
    missing(r, 'gh');
    const tok = r.code === 0 ? first(r.stdout) : '';
    if (!tok) throw new SourceGoneError(`gh is not signed in to ${host}${src.account ? ` as ${src.account}` : ''} any more (gh auth login on your machine)${DENIED.test(r.stderr) ? '; the keychain said no' : ''}`);
    return { value: rootOf(type, host, src.account, tok) };
  }
  if (src.cli === 'glab') {
    const host = src.host ?? 'gitlab.com';
    const r = await o.exec(['glab', 'config', 'get', 'token', '--host', host], { env: cliEnv(o.layout, o.path), timeoutMs: o.timeoutMs });
    missing(r, 'glab');
    const tok = r.code === 0 ? first(r.stdout) : '';
    if (!tok) throw new SourceGoneError(`glab has no token for ${host} (signed out, or kept in the keyring where glab does not hand it out: glab auth login on your machine)`);
    return { value: rootOf(type, host, src.account || 'oauth2', tok) };
  }
  const gc = src['git-credential'];
  if (gc) {
    const r = await fill(o, gc);
    missing(r, 'git');
    const user = r.code === 0 ? parseCredentialFill(r.stdout).username : undefined;
    // the password is read here only, for this one use
    const pw = r.code === 0 ? /^password=(.*)$/m.exec(r.stdout)?.[1] : undefined;
    if (!user || !pw) throw new SourceGoneError(`git's credential helper has no sign-in for ${gc} any more${DENIED.test(r.stderr) ? ' (the keychain said no)' : ''}`);
    const exp = /^password_expiry_utc=(\d+)$/m.exec(r.stdout)?.[1];
    return { value: rootOf(type, gc, user, pw), ...(exp ? { expiresAt: Number(exp) * 1000 } : {}) };
  }
  if (src.netrc) {
    for (const f of NETRC) {
      const t = readText(o.layout, homePath(o.layout, f), 500_000);
      if (t === undefined) continue;
      const e = parseNetrc(t, true).find((x) => x.machine === src.netrc);
      if (!e?.password) break;
      return { value: rootOf(type, src.netrc, e.login, e.password) };
    }
    throw new SourceGoneError(`~/.netrc has no machine ${src.netrc} with a password any more`);
  }
  throw new SourceGoneError('the source names no CLI sign-in');
}

// ---------------------------------------------------------------- what a credential can reach (read-only API calls)

export type ReachFetch = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;
export interface Reach {
  at: number;
  service: string;
  host: string;
  account?: string;
  scopes?: string[];
  expires?: string;
  /** owner/name and what the credential may do there: read, write (push) or admin. */
  repos: { name: string; access: 'read' | 'write' | 'admin' }[];
  orgs: string[];
  /** More than were read (500 repositories at most). */
  more: boolean;
  note?: string;
}

const PAGES = 5;
const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

/** The host, user name and token in a root secret of a git type. */
export function rootParts(type: Credential['spec']['type'], root: string, src?: SourceRef): { host: string; username?: string; token: string; email?: string } {
  if (type === 'github-token') return { host: src?.cli === 'gh' ? src.host ?? 'github.com' : src?.['git-credential'] ?? src?.netrc ?? 'github.com', token: root.trim() };
  let j: { host?: string; username?: string; email?: string; token?: string } = {};
  try { j = JSON.parse(root) as typeof j; } catch { j = { token: root.trim() }; }
  if (type === 'bitbucket-token') return { host: 'bitbucket.org', token: j.token ?? '', ...(j.username ? { username: j.username } : {}), ...(j.email ? { email: j.email } : {}) };
  return { host: j.host ?? '', token: j.token ?? '', ...(j.username ? { username: j.username } : {}) };
}

/** Which API answers for a host: by its name or its source, else by asking (GitLab, Bitbucket Server, Gitea). */
async function kindOf(host: string, type: Credential['spec']['type'], src: SourceRef | undefined, get: (url: string, auth: string) => Promise<{ status: number } | undefined>, auth: string): Promise<'github' | 'gitlab' | 'bitbucket' | 'bitbucket-server' | 'gitea' | undefined> {
  if (type === 'bitbucket-token' || host === 'bitbucket.org') return 'bitbucket';
  if (type === 'github-token' || src?.cli === 'gh' || host === 'github.com') return 'github';
  if (src?.cli === 'glab' || host === 'gitlab.com') return 'gitlab';
  if ((await get(`https://${host}/api/v4/version`, auth))?.status === 200) return 'gitlab';
  if ((await get(`https://${host}/rest/api/1.0/application-properties`, auth))?.status === 200) return 'bitbucket-server';
  if ((await get(`https://${host}/api/v1/version`, auth))?.status === 200) return 'gitea';
  if ((await get(`https://${host}/api/v3/meta`, auth))?.status === 200) return 'github';
  return undefined;
}

/** The repositories and organisations a credential reaches, by GET calls only; nothing is changed anywhere. */
export async function credentialReach(type: Credential['spec']['type'], root: string, src: SourceRef | undefined, f: ReachFetch, now = Date.now()): Promise<Reach> {
  const p = rootParts(type, root, src);
  const signal = () => AbortSignal.timeout(10_000);
  const call = async (url: string, auth: string) => { try { return await f(url, { headers: { Authorization: auth, Accept: 'application/json', 'User-Agent': 'dop' }, signal: signal() }); } catch { return undefined; } };
  const json = async (url: string, auth: string): Promise<{ body: unknown; headers?: { get(n: string): string | null } } | undefined> => {
    const r = await call(url, auth);
    if (!r?.ok) return undefined;
    try { return { body: await r.json(), headers: r.headers }; } catch { return undefined; }
  };
  const bearer = `Bearer ${p.token}`;
  const kind = await kindOf(p.host, type, src, call, bearer);
  const out: Reach = { at: now, service: kind ?? 'git', host: p.host, repos: [], orgs: [], more: false };
  const level = (admin: boolean, write: boolean): 'read' | 'write' | 'admin' => (admin ? 'admin' : write ? 'write' : 'read');
  if (kind === 'github') {
    const base = p.host === 'github.com' || !p.host ? 'https://api.github.com' : `https://${p.host}/api/v3`;
    const me = await json(`${base}/user`, bearer);
    if (!me) return { ...out, service: 'GitHub', note: 'GitHub did not accept the token' };
    out.service = 'GitHub';
    const login = (me.body as { login?: string }).login;
    if (login) out.account = login;
    const sc = me.headers?.get('x-oauth-scopes');
    if (sc !== null && sc !== undefined) out.scopes = sc.split(',').map((x) => x.trim()).filter(Boolean);
    const exp = me.headers?.get('github-authentication-token-expiration');
    if (exp) { const t = Date.parse(exp); if (Number.isFinite(t)) out.expires = new Date(t).toISOString(); }
    for (let page = 1; page <= PAGES; page++) {
      const r = await json(`${base}/user/repos?per_page=100&sort=full_name&page=${page}`, bearer);
      const xs = (r?.body ?? []) as { full_name?: string; permissions?: { admin?: boolean; push?: boolean } }[];
      if (!Array.isArray(xs)) break;
      for (const x of xs) if (x.full_name) out.repos.push({ name: x.full_name, access: level(!!x.permissions?.admin, !!x.permissions?.push) });
      if (xs.length < 100) break;
      if (page === PAGES) out.more = true;
    }
    const orgs = await json(`${base}/user/orgs?per_page=100`, bearer);
    if (Array.isArray(orgs?.body)) out.orgs = (orgs!.body as { login?: string }[]).map((x) => x.login ?? '').filter(Boolean);
  } else if (kind === 'gitlab') {
    const base = `https://${p.host || 'gitlab.com'}/api/v4`;
    out.service = 'GitLab';
    const me = await json(`${base}/user`, bearer);
    if (!me) return { ...out, note: 'GitLab did not accept the token' };
    const u = (me.body as { username?: string }).username;
    if (u) out.account = u;
    const self = await json(`${base}/personal_access_tokens/self`, bearer);
    const s = self?.body as { scopes?: string[]; expires_at?: string | null } | undefined;
    if (s?.scopes) out.scopes = s.scopes;
    if (s?.expires_at) out.expires = new Date(s.expires_at).toISOString();
    for (let page = 1; page <= PAGES; page++) {
      const r = await json(`${base}/projects?membership=true&per_page=100&order_by=path&sort=asc&page=${page}`, bearer);
      const xs = (r?.body ?? []) as { path_with_namespace?: string; permissions?: { project_access?: { access_level?: number } | null; group_access?: { access_level?: number } | null } }[];
      if (!Array.isArray(xs)) break;
      for (const x of xs) {
        const lvl = Math.max(x.permissions?.project_access?.access_level ?? 0, x.permissions?.group_access?.access_level ?? 0);
        if (x.path_with_namespace) out.repos.push({ name: x.path_with_namespace, access: lvl >= 40 ? 'admin' : lvl >= 30 ? 'write' : 'read' });
      }
      if (xs.length < 100) break;
      if (page === PAGES) out.more = true;
    }
    const groups = await json(`${base}/groups?per_page=100&min_access_level=10`, bearer);
    if (Array.isArray(groups?.body)) out.orgs = (groups!.body as { full_path?: string }[]).map((x) => x.full_path ?? '').filter(Boolean);
  } else if (kind === 'bitbucket') {
    out.service = 'Bitbucket';
    const auth = p.email ? basic(p.email, p.token) : p.username ? basic(p.username, p.token) : bearer;
    let url: string | undefined = 'https://api.bitbucket.org/2.0/user/permissions/repositories?pagelen=100';
    for (let page = 1; url && page <= PAGES; page++) {
      const r = await json(url, auth);
      if (!r) { if (page === 1) return { ...out, note: 'Bitbucket did not list the repositories of this sign-in (a repository or workspace access token lists only its own)' }; break; }
      const b = r.body as { values?: { permission?: string; repository?: { full_name?: string } }[]; next?: string };
      for (const x of b.values ?? []) if (x.repository?.full_name) out.repos.push({ name: x.repository.full_name, access: x.permission === 'admin' ? 'admin' : x.permission === 'write' ? 'write' : 'read' });
      url = typeof b.next === 'string' && b.next.startsWith('https://api.bitbucket.org/') ? b.next : undefined;
      if (url && page === PAGES) out.more = true;
    }
    const ws = await json('https://api.bitbucket.org/2.0/user/permissions/workspaces?pagelen=100', auth);
    const wv = (ws?.body as { values?: { workspace?: { slug?: string } }[] } | undefined)?.values;
    if (Array.isArray(wv)) out.orgs = wv.map((x) => x.workspace?.slug ?? '').filter(Boolean);
    if (p.username) out.account = p.username;
  } else if (kind === 'bitbucket-server') {
    out.service = 'Bitbucket Server';
    const auth = p.username && p.username !== 'x-access-token' ? basic(p.username, p.token) : bearer;
    const write = new Set<string>();
    const w = await json(`https://${p.host}/rest/api/1.0/repos?limit=500&permission=REPO_WRITE`, auth);
    for (const x of ((w?.body as { values?: { slug?: string; project?: { key?: string } }[] } | undefined)?.values ?? [])) if (x.slug && x.project?.key) write.add(`${x.project.key}/${x.slug}`);
    const r = await json(`https://${p.host}/rest/api/1.0/repos?limit=500`, auth);
    if (!r) return { ...out, note: `${p.host} did not accept the sign-in` };
    const b = r.body as { values?: { slug?: string; project?: { key?: string } }[]; isLastPage?: boolean };
    for (const x of b.values ?? []) if (x.slug && x.project?.key) { const n = `${x.project.key}/${x.slug}`; out.repos.push({ name: n, access: write.has(n) ? 'write' : 'read' }); }
    out.orgs = [...new Set(out.repos.map((x) => x.name.split('/')[0]!))];
    out.more = b.isLastPage === false;
    if (p.username) out.account = p.username;
  } else if (kind === 'gitea') {
    out.service = 'Gitea';
    const auth = `token ${p.token}`;
    const me = await json(`https://${p.host}/api/v1/user`, auth);
    if (!me) return { ...out, note: `${p.host} did not accept the token` };
    const u = (me.body as { login?: string }).login;
    if (u) out.account = u;
    for (let page = 1; page <= PAGES; page++) {
      const r = await json(`https://${p.host}/api/v1/user/repos?limit=100&page=${page}`, auth);
      const xs = (r?.body ?? []) as { full_name?: string; permissions?: { admin?: boolean; push?: boolean } }[];
      if (!Array.isArray(xs)) break;
      for (const x of xs) if (x.full_name) out.repos.push({ name: x.full_name, access: level(!!x.permissions?.admin, !!x.permissions?.push) });
      if (xs.length < 100) break;
      if (page === PAGES) out.more = true;
    }
    const orgs = await json(`https://${p.host}/api/v1/user/orgs?limit=100`, auth);
    if (Array.isArray(orgs?.body)) out.orgs = (orgs!.body as { username?: string }[]).map((x) => x.username ?? '').filter(Boolean);
  } else {
    out.note = `dop cannot list the repositories of ${p.host || 'this host'}: it is not GitHub, GitLab, Bitbucket or Gitea`;
  }
  out.repos.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// ---------------------------------------------------------------- git may push only where writeRepositories says

/**
 * git settings that refuse a push (pushInsteadOf a scheme git does not know) to every repository of the host except
 * those of writeRepositories; reads (fetch, clone) are not touched. The tiers and the Policy still decide what a step
 * may run: this keeps a credential that is read-only in dop read-only in git too.
 */
export function pushGuard(host: string, write: string[] = []): [string, string][] {
  const out: [string, string][] = [[`url.dop-read-only://${host}/.pushinsteadof`, `https://${host}/`]];
  for (const r of write) {
    const u = `https://${host}/${r.replace(/^\/+|\/+$/g, '')}`;
    // the longest match wins: the repository's own address maps to itself, with and without .git
    out.push([`url.${u}.git.pushinsteadof`, `${u}.git`], [`url.${u}/.pushinsteadof`, `${u}/`]);
  }
  return out;
}

/** Same source: the same CLI, host and account, or the same git host or netrc machine. */
export function sameSource(a: SourceRef | undefined, b: SourceRef | undefined): boolean {
  if (!a || !b) return false;
  if (a.cli || b.cli) return a.cli === b.cli && (a.host ?? '') === (b.host ?? '') && (a.account ?? '') === (b.account ?? '');
  if (!a['git-credential'] && !a.netrc) return false;
  return (a['git-credential'] ?? '') === (b['git-credential'] ?? '') && (a.netrc ?? '') === (b.netrc ?? '');
}

/**
 * The home folder whose sign-ins would be read belongs to another user than the one this process runs as: dop never
 * reads it, not even as root (and never with sudo). `strict`: any other owner (core reading a home folder itself);
 * `root`: only when this process is root (the helper container, whose user `up --discover` set to the person's own).
 * Returns the reason, or undefined when the folder is this user's own (or no uid is known: Windows).
 */
export function homeOwnerProblem(l: HostLayout, o: { uid?: number; mode?: 'strict' | 'root' } = {}): string | undefined {
  const uid = o.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (uid === undefined) return undefined;
  const at = seen(l, l.home);
  let owner: number;
  try { owner = statSync(at).uid; } catch { return undefined; }
  if (owner === uid) return undefined;
  if ((o.mode ?? 'strict') === 'root' && uid !== 0) return undefined;
  return `${l.home} belongs to another user (uid ${owner}); dop runs as uid ${uid} and never reads another user's home folder, even as root: that person runs dop connect in their own terminal`;
}

/** Who dop runs as, for the words of the consent card: the user, and whether it is a container or a service account. */
export interface RunContext { user: string; uid?: number; home: string; container: boolean; service: boolean }
export function runContext(env: NodeJS.ProcessEnv = process.env): RunContext {
  let user = env.USER ?? env.LOGNAME ?? '';
  let home = env.HOME ?? '';
  try { const u = userInfo(); user = u.username || user; home = u.homedir || home; } catch { /* no passwd entry: a container's arbitrary uid */ }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const container = existsSync('/.dockerenv') || existsSync('/run/.containerenv') || !!env.container || !!env.KUBERNETES_SERVICE_HOST;
  // a system account: no home of a person, or a uid below the first person's (Linux), or dop's own user name
  const service = env.DOP_SERVICE_USER === '1' || /^(dop|devops-operator|_?dop-.*|nobody|daemon|www-data)$/.test(user) || /^(\/nonexistent|\/var\/lib\/|\/srv\/|\/opt\/|\/run\/)/.test(home) || (process.platform === 'linux' && uid !== undefined && uid > 0 && uid < 1000);
  return { user: user || (uid !== undefined ? `uid ${uid}` : 'unknown'), ...(uid !== undefined ? { uid } : {}), home, container, service };
}

/** Does the value still work? One GET of the account (GitHub, GitLab, Bitbucket): 401/403 is "no longer works". */
export async function credentialCheck(type: Credential['spec']['type'], root: string, src: SourceRef | undefined, f: ReachFetch): Promise<{ ok: boolean; status?: number; service?: string; known: boolean }> {
  const p = rootParts(type, root, src);
  const host = p.host || (type === 'bitbucket-token' ? 'bitbucket.org' : 'github.com');
  let url: string | undefined, auth = `Bearer ${p.token}`, service: string | undefined;
  if (type === 'bitbucket-token' || host === 'bitbucket.org') { url = 'https://api.bitbucket.org/2.0/user'; service = 'Bitbucket'; if (p.email || p.username) auth = basic(p.email ?? p.username!, p.token); }
  else if (type === 'github-token' || src?.cli === 'gh' || host === 'github.com') { url = host === 'github.com' ? 'https://api.github.com/user' : `https://${host}/api/v3/user`; service = 'GitHub'; }
  else if (src?.cli === 'glab' || host === 'gitlab.com') { url = `https://${host}/api/v4/user`; service = 'GitLab'; }
  if (!url) return { ok: true, known: false };
  let r: Awaited<ReturnType<ReachFetch>>;
  try { r = await f(url, { headers: { Authorization: auth, Accept: 'application/json', 'User-Agent': 'dop' }, signal: AbortSignal.timeout(10_000) }); } catch { return { ok: true, known: false, service }; }
  if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, service, known: true };
  return { ok: true, status: r.status, service, known: r.ok };
}
