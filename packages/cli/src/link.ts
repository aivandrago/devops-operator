/**
 * `dop link`: your credentials stay on your laptop (docs/link.md, SPEC §9.1.9).
 *
 *   dop link [<context|address>] [--offer <id,…>] [--laptop <name>]   sign in, pick what to offer, keep the link up
 *   dop link --list [--json]                                          what this laptop is signed in to (names only)
 *
 * 1. Signs in with your terminal session (dop login; the device code flow if there is none yet).
 * 2. Scans this laptop's CLI configs for NAMES: kube contexts, AWS profiles, gcloud configurations, gh and glab hosts,
 *    ssh Hosts. You select what dop may use; nothing is offered without it.
 * 3. Holds one outbound connection to dop (a long poll; no port opens on the laptop). Your tasks' commands with the
 *    offered credentials run HERE, with only kubectl, helm, aws, terraform, gcloud, gh, glab and ssh, in an empty
 *    folder, with your selection pinned by this program; only the result (capped, redacted) goes back.
 *    An ssh_run of an ssh server kept on the laptops runs `ssh` here to the server's pinned host, with your own key or
 *    agent of your ~/.ssh/config Host of that name; only the pinned host keys are trusted.
 * 4. A command of tier W1 or higher asks you first, here: y runs it, anything else or no answer in 2 minutes refuses it.
 * 5. Ctrl+C or closing the terminal ends it: dop shows your link offline and refuses those credentials at once.
 * 6. A short-lived copy for one step of a worker (a credential with linkCopy): minted here after your yes, never a
 *    long-lived secret: AWS STS of your profile (15 min), a kube token of your context's exec plugin or a TokenRequest
 *    (15 min), an SSH certificate of your own CA (`--ssh-ca <file>`, 15 min, a fresh key).
 * 7. A colleague's task with a credential you delegated to them (dop → My sign-ins) asks you here every time.
 */
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  capText, checkLinkArgv, checkLinkCopy, checkLinkSsh, LINK_APPROVE_MS, LINK_COPY_SHORT_S, LINK_COPY_MAX_MS, LINK_SERVICE_ACCOUNT, type LinkCopy, LINK_CLIS, LINK_ENV_KEEP, LINK_MAX_STDERR, LINK_MAX_STDOUT, linkCanonical, linkKnownHosts, linkNeedsApproval,
  linkShellQuote, linkSshConfig, makeRedactor, parseLinkId, parseSshG, pinned, sshSameHost, type LinkCredential, type LinkJob, type LinkResult, type LinkSshLocal,
} from '@devops-operator/core/link-kit';
import { CredStore } from './tui/creds.js';
import { pickUrl, takeContext } from './tui/contexts.js';
import { defaultDevice, login } from './tui/login.js';
import { HttpErr, Remote, SignInNeeded } from './tui/remote.js';
import { scanLaptop, type LinkScan, type ScanItem } from './link-scan.js';

export const LINK_HELP = `dop link: your credentials stay on your laptop (docs/link.md)

  dop link [<context|address>] [--offer <id,…>] [--laptop <name>]
        sign in (dop login, if this terminal is not yet), list what this laptop is signed in to
        (names only: kube contexts, AWS profiles, gcloud configurations, gh/glab hosts, ssh Hosts),
        offer the ones you select, and keep the link up. While it is up, your tasks' commands with
        those credentials run here (kubectl, helm, aws, terraform, gcloud, gh, glab, ssh only) and
        only their result goes to dop. Ctrl+C ends it; dop then refuses those credentials.
  dop link --list [--json]   the scan only: nothing is sent

  --offer kubectl:prod,aws:dev   what to offer without asking (repeat or separate with commas)
  --alias kubectl:my-ctx=prod    offer this laptop's kubectl:my-ctx to dop as kubectl:prod (dop's name of it)
  --laptop <name>                the name dop shows for this laptop (default: user@host)
  --ssh-ca <file>                your SSH CA's private key: a step that needs a copy of an ssh credential
                                 gets a fresh key with a 15-minute certificate of it (nothing else is copied)

  A command of tier W1 or higher asks you here first: y runs it; anything else, or no answer in
  2 minutes, refuses it. Without a terminal such commands are refused. So does every short-lived
  copy for a step, and every use by a colleague you delegated a credential to.`;

export interface LinkIo {
  out(s: string): void;
  err(s: string): void;
  /** Asks a question in the terminal; undefined when there is no terminal. The signal ends the question (no answer). */
  ask?: (q: string, signal?: AbortSignal) => Promise<string>;
  creds?: CredStore;
  fetch?: typeof fetch;
  exec?: LinkExec;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Ends the link (tests; the real command ends on Ctrl+C, SIGTERM, SIGHUP). */
  signal?: AbortSignal;
  /** The device sign-in, when the terminal is not signed in yet (tests). */
  login?: (args: string[]) => Promise<number>;
  now?: () => number;
}

export type LinkExec = (argv: string[], o: { env: Record<string, string>; cwd: string; input?: string; timeoutMs: number; signal?: AbortSignal }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/** The real one: no shell, its own process group (killed whole at the time limit or on Ctrl+C), output kept to a limit. */
export const linkExec: LinkExec = (argv, o) => new Promise((resolve) => {
  let out = '', err = '', done = false, timedOut = false;
  const p = spawn(argv[0]!, argv.slice(1), { env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const kill = () => { try { if (p.pid && process.platform !== 'win32') process.kill(-p.pid, 'SIGKILL'); else p.kill('SIGKILL'); } catch { try { p.kill('SIGKILL'); } catch { /* gone */ } } };
  const finish = (r: { code: number | null; stdout: string; stderr: string; timedOut: boolean }) => { if (done) return; done = true; clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort); resolve(r); };
  const timer = setTimeout(() => { timedOut = true; kill(); finish({ code: 124, stdout: out, stderr: `${err}\n${argv[0]}: killed after ${Math.round(o.timeoutMs / 1000)} s`, timedOut: true }); }, o.timeoutMs);
  const onAbort = () => { kill(); finish({ code: 130, stdout: out, stderr: `${err}\n${argv[0]}: stopped (dop link ended)`, timedOut: false }); };
  o.signal?.addEventListener('abort', onAbort, { once: true });
  p.stdout.on('data', (c: Buffer) => { if (out.length < 4 * LINK_MAX_STDOUT) out += c.toString('utf8'); });
  p.stderr.on('data', (c: Buffer) => { if (err.length < 4 * LINK_MAX_STDERR) err += c.toString('utf8'); });
  p.on('error', (e: NodeJS.ErrnoException) => finish({ code: e.code === 'ENOENT' ? 127 : 126, stdout: '', stderr: e.code === 'ENOENT' ? `${argv[0]}: not installed on this laptop` : e.message, timedOut: false }));
  p.on('close', (code) => finish({ code: timedOut ? 124 : code, stdout: out, stderr: err, timedOut }));
  p.stdin.on('error', () => undefined);
  p.stdin.end(o.input ?? '');
});

// ---------------------------------------------------------------- selection

/** `--offer a,b --offer c` → [a, b, c]; the rest of the arguments. */
function parseArgs(args: string[]): { offer: string[]; alias: Record<string, string>; list: boolean; json: boolean; laptop?: string; sshCa?: string; pos: string[]; error?: string } {
  const r: { offer: string[]; alias: Record<string, string>; list: boolean; json: boolean; laptop?: string; sshCa?: string; pos: string[]; error?: string } = { offer: [], alias: {}, list: false, json: false, pos: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = (flag: string) => (a.startsWith(`${flag}=`) ? a.slice(flag.length + 1) : args[++i]);
    if (a === '--offer' || a.startsWith('--offer=')) { const v = val('--offer'); if (!v) { r.error = '--offer needs <tool>:<name>[,…]'; break; } r.offer.push(...v.split(',').map((x) => x.trim()).filter(Boolean)); }
    else if (a === '--alias' || a.startsWith('--alias=')) {
      const v = a.startsWith('--alias=') ? a.slice(8) : args[++i];
      const m = v ? /^([a-z]+:[^=\s]+)=([^=\s]+)$/.exec(v.trim()) : null;
      const local = m ? parseLinkId(m[1]!) : undefined;
      if (!m || !local || !parseLinkId(`${local.tool}:${m[2]}`)) { r.error = '--alias needs <tool>:<name here>=<name in dop>, e.g. kubectl:my-ctx=prod'; break; }
      r.alias[m[1]!] = `${local.tool}:${m[2]}`;
    }
    else if (a === '--laptop' || a.startsWith('--laptop=')) { const v = val('--laptop'); if (!v) { r.error = '--laptop needs a name'; break; } r.laptop = v; }
    else if (a === '--ssh-ca' || a.startsWith('--ssh-ca=')) { const v = val('--ssh-ca'); if (!v) { r.error = '--ssh-ca needs the file of your SSH CA key'; break; } r.sshCa = v; }
    else if (a === '--list') r.list = true;
    else if (a === '--json') r.json = true;
    else if (!a.startsWith('-')) r.pos.push(a);
    else { r.error = `unknown argument ${a}`; break; }
  }
  return r;
}

/** "1,3-5", "all", "kubectl:prod" → the items; an unknown word is an error. */
export function pickItems(answer: string, items: ScanItem[]): { picked: ScanItem[]; error?: string } {
  const t = answer.trim();
  if (!t || /^(none|no|n)$/i.test(t)) return { picked: [] };
  if (/^all$/i.test(t)) return { picked: [...items] };
  const out = new Set<ScanItem>();
  for (const w of t.split(/[\s,]+/).filter(Boolean)) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(w);
    if (range) {
      const a = Number(range[1]), b = Number(range[2] ?? range[1]);
      if (a < 1 || b > items.length || a > b) return { picked: [], error: `${w}: the numbers go from 1 to ${items.length}` };
      for (let i = a; i <= b; i++) out.add(items[i - 1]!);
      continue;
    }
    const hit = items.find((x) => x.id === w);
    const tool = /^([a-z]+):\*$/.exec(w)?.[1];
    if (tool) { const of = items.filter((x) => x.tool === tool); if (!of.length) return { picked: [], error: `${w}: nothing of ${tool} was found` }; of.forEach((x) => out.add(x)); continue; }
    if (!hit) return { picked: [], error: `${w}: not found on this laptop (dop link --list shows what is)` };
    out.add(hit);
  }
  return { picked: items.filter((x) => out.has(x)) };
}

export function printScan(scan: LinkScan, io: { out(s: string): void }): void {
  if (!scan.items.length) io.out('Nothing found that a link can offer (no kube context, AWS profile, gcloud configuration, gh/glab host or ssh Host).');
  const w = String(scan.items.length).length;
  scan.items.forEach((x, i) => io.out(`  ${String(i + 1).padStart(w)}. ${x.id.padEnd(28)} ${x.detail ? `${x.detail}  ` : ''}(${x.from})`));
  for (const l of scan.listed) io.out(`  -  ${`${l.kind} ${l.name}`.padEnd(28)} listed only: ${l.why}`);
  for (const p of scan.problems) io.out(`  !  ${p}`);
}

const selectionFile = (creds: CredStore) => join(creds.dir, 'link-selection.json');
/** The last selection for this dop: the ids offered, and the aliases (local id → dop's id). */
function lastSelection(creds: CredStore, url: string): { offer: string[]; alias: Record<string, string> } {
  try {
    const v = (JSON.parse(readFileSync(selectionFile(creds), 'utf8')) as Record<string, unknown>)[url];
    const strs = (x: unknown) => (Array.isArray(x) ? x.filter((y): y is string => typeof y === 'string') : []);
    if (Array.isArray(v)) return { offer: strs(v), alias: {} };
    const o = (v ?? {}) as { offer?: unknown; alias?: unknown };
    const alias = Object.fromEntries(Object.entries(o.alias && typeof o.alias === 'object' ? o.alias : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
    return { offer: strs(o.offer), alias };
  } catch { return { offer: [], alias: {} }; }
}
function saveSelection(creds: CredStore, url: string, ids: string[], alias: Record<string, string>): void {
  try {
    let j: Record<string, unknown> = {};
    try { j = JSON.parse(readFileSync(selectionFile(creds), 'utf8')) as Record<string, unknown>; } catch { /* none yet */ }
    j[url] = { offer: ids, alias };
    mkdirSync(creds.dir, { recursive: true, mode: 0o700 });
    writeFileSync(selectionFile(creds), JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  } catch { /* remembering is a convenience */ }
}

// ---------------------------------------------------------------- running a job here

/** The CLIs of the selected kinds that are on PATH (looked up, never run). */
function clisHere(picked: LinkCredential[], env: NodeJS.ProcessEnv): { name: string }[] {
  const names = [...new Set(picked.flatMap((c) => LINK_CLIS[c.tool]))];
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  return names.filter((n) => dirs.some((d) => existsSync(join(d, n)))).map((name) => ({ name }));
}

/** The person's answer to a W1+ command in the terminal. */
export type LinkApprove = (job: LinkJob) => Promise<'yes' | 'no' | 'timeout'>;

/** Does this job wait for the person's yes here? W1 and above, a copy for a step, a colleague's delegated use. */
export const linkAsks = (job: LinkJob): boolean => linkNeedsApproval(job.tier) || !!job.copy || !!job.for;

/**
 * One command of dop, here: checked again, the selection pinned, an empty folder, only the person's config variables.
 * `offered`: dop's id of each offered credential → this laptop's own id of it (the same, or an alias). A W1 or higher
 * command runs only after the person's yes (`approve`); without a terminal it is refused.
 */
export async function runJob(job: LinkJob, offered: Map<string, string> | Set<string>, o: { exec: LinkExec; env: NodeJS.ProcessEnv; signal?: AbortSignal; now?: () => number; approve?: LinkApprove; sshCa?: string }): Promise<LinkResult> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const local = (id: string) => (offered instanceof Map ? offered.get(id) : offered.has(id) ? id : undefined);
  let approval: LinkResult['approval'];
  const no = (refused: string): LinkResult => ({ id: job.id, code: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: now() - t0, refused, ...(approval ? { approval } : {}) });
  const mine = local(job.credential);
  if (!mine) return no(`${job.credential} is not offered by this laptop`);
  const chk = job.copy ? checkLinkCopy(job.credential) : job.ssh ? checkLinkSsh(job.credential, job.argv, job.ssh, (id) => !!local(id)) : checkLinkArgv(job.credential, job.argv);
  if (!chk.ok) return no(chk.why);
  const ask = async (): Promise<string | undefined> => {
    const a0 = now();
    const answer = o.approve ? await o.approve(job) : 'no-terminal' as const;
    approval = { answer, ms: now() - a0 };
    if (answer === 'yes') return undefined;
    const what = job.copy ? 'a copy for a step' : job.for ? `a use by ${job.for}` : `a ${job.tier ?? 'W1'} command`;
    return answer === 'no-terminal' ? `${what} waits for a yes in the terminal of dop link, and this one has no terminal` : answer === 'timeout' ? `no answer in the terminal in ${Math.round(LINK_APPROVE_MS / 1000)} s` : 'the person said no in the terminal';
  };
  const env: Record<string, string> = {};
  for (const k of LINK_ENV_KEEP) { const v = o.env[k]; if (typeof v === 'string') env[k] = v; }
  const cwd = mkdtempSync(join(tmpdir(), 'dop-link-'));
  try {
    if (job.copy) {
      // asked first: the copy leaves the laptop
      const n = await ask();
      if (n) return no(n);
      const c = await mintCopy(job, parseLinkId(mine)!.name, { exec: o.exec, env, cwd, now, ...(o.signal ? { signal: o.signal } : {}), ...(o.sshCa ? { sshCa: o.sshCa } : {}) });
      if (typeof c === 'string') return { id: job.id, code: 1, stdout: '', stderr: c, truncated: false, timedOut: false, ms: now() - t0, ...(approval ? { approval } : {}) };
      return { id: job.id, code: 0, stdout: '', stderr: '', truncated: false, timedOut: false, ms: now() - t0, copy: c, ...(approval ? { approval } : {}) };
    }
    let argv: string[];
    if (job.ssh) {
      // where the person's own Host of that name points, and its key or agent; it must be dop's pinned host
      const t = job.ssh;
      const sshG = async (id: string): Promise<LinkSshLocal | string> => {
        const name = parseLinkId(id)!.name;
        const r = await o.exec(['ssh', '-G', name], { env, cwd, timeoutMs: 10_000, ...(o.signal ? { signal: o.signal } : {}) });
        const g = r.code === 0 ? parseSshG(r.stdout) : undefined;
        return g ?? `ssh -G ${name} gave no host here (${(r.stderr || `exit ${r.code}`).trim().slice(0, 120)})`;
      };
      const h = await sshG(local(job.credential)!);
      if (typeof h === 'string') return no(h);
      if (!sshSameHost(t.host, h)) return no(`your ssh Host ${parseLinkId(mine)!.name} points to ${h.hostname}:${h.port}, dop's ${t.host.name} is ${t.host.address}:${t.host.port ?? 22}: your key goes only where your own config says`);
      let j: LinkSshLocal | undefined;
      if (t.jump) {
        const g = await sshG(local(`ssh:${t.jump.name}`)!);
        if (typeof g === 'string') return no(g);
        if (!sshSameHost(t.jump, g)) return no(`your ssh Host for ${t.jump.name} points to ${g.hostname}:${g.port}, dop's is ${t.jump.address}:${t.jump.port ?? 22}`);
        j = g;
      }
      const kh = join(cwd, 'known_hosts'), cfg = join(cwd, 'config');
      writeFileSync(kh, linkKnownHosts(t), { mode: 0o600 });
      writeFileSync(cfg, linkSshConfig(t, { host: h, ...(j ? { jump: j } : {}) }, kh), { mode: 0o600 });
      argv = ['ssh', '-F', cfg, '-T', `dop-${t.host.name}`, '--', linkShellQuote(job.argv)];
    } else {
      const p = pinned(job.credential, job.argv, parseLinkId(mine)!.name);
      Object.assign(env, p.env);
      argv = p.argv;
    }
    // W1 and above, or a colleague's use: the person says yes here first (after dop's policy allowed it, never instead of it)
    if (linkAsks(job)) {
      const n = await ask();
      if (n) return no(n);
    }
    const r = await o.exec(argv, { env, cwd, ...(job.stdin ? { input: job.stdin } : {}), timeoutMs: Math.min(Math.max(job.timeoutMs || 120_000, 1000), 600_000), ...(o.signal ? { signal: o.signal } : {}) });
    const red = makeRedactor();
    const out = capText(red(r.stdout), LINK_MAX_STDOUT), err = capText(red(r.stderr), LINK_MAX_STDERR);
    return { id: job.id, code: r.code, stdout: out.text, stderr: err.text, truncated: out.cut || err.cut, timedOut: r.timedOut, ms: now() - t0, ...(approval ? { approval } : {}) };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

/**
 * A short-lived copy of `name` (this laptop's own name of it) for one step: never a long-lived secret.
 * - aws: STS session credentials. A profile of static keys gets `aws sts get-session-token` of 15 minutes (the key
 *   itself never leaves); a profile that already gives session credentials (SSO, a role) is copied only when they end
 *   within 15 minutes (`duration_seconds = 900` in the profile does that for a role).
 * - kubectl: the context's exec plugin's token (its own expiry, at most an hour), or a TokenRequest of 15 minutes for
 *   the service account dop names; a static token or client certificate is refused.
 * - ssh: a fresh key and a 15-minute certificate of it from the person's own CA (`--ssh-ca`).
 * A string is why not.
 */
export async function mintCopy(job: LinkJob, name: string, o: { exec: LinkExec; env: Record<string, string>; cwd: string; now: () => number; signal?: AbortSignal; sshCa?: string }): Promise<LinkCopy | string> {
  const tool = parseLinkId(job.credential)!.tool;
  const now = o.now();
  const run = (argv: string[], env: Record<string, string> = {}) => o.exec(argv, { env: { ...o.env, NO_COLOR: '1', TERM: 'dumb', ...env }, cwd: o.cwd, timeoutMs: 30_000, ...(o.signal ? { signal: o.signal } : {}) });
  const fail = (what: string, r: { code: number | null; stderr: string }) => `${what}: ${makeRedactor()((r.stderr || `exit ${r.code}`).trim()).slice(0, 200)}`;
  const short = now + LINK_COPY_SHORT_S * 1000;
  if (tool === 'aws') {
    const env = { AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off', AWS_EC2_METADATA_DISABLED: 'true' };
    const ex = await run(['aws', 'configure', 'export-credentials', '--profile', name, '--format', 'process'], env);
    if (ex.code !== 0) return fail(`aws profile ${name}`, ex);
    let j: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string };
    try { j = JSON.parse(ex.stdout); } catch { return `aws profile ${name}: export-credentials did not answer JSON`; }
    if (!j.AccessKeyId || !j.SecretAccessKey) return `aws profile ${name}: no credentials`;
    let creds = { id: j.AccessKeyId, secret: j.SecretAccessKey, token: j.SessionToken, until: j.Expiration ? Date.parse(j.Expiration) : NaN };
    if (!creds.token) {
      // static keys: a session of 15 minutes from them; the keys stay here
      const st = await run(['aws', 'sts', 'get-session-token', '--duration-seconds', String(LINK_COPY_SHORT_S), '--profile', name, '--output', 'json'], env);
      if (st.code !== 0) return fail(`aws sts get-session-token for ${name}`, st);
      let k: { Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string } };
      try { k = JSON.parse(st.stdout); } catch { return 'aws sts get-session-token did not answer JSON'; }
      const c = k.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) return 'aws sts get-session-token gave no session';
      creds = { id: c.AccessKeyId, secret: c.SecretAccessKey, token: c.SessionToken, until: c.Expiration ? Date.parse(c.Expiration) : short };
    }
    if (!Number.isFinite(creds.until)) return `aws profile ${name}: its session says no end: not copied (it runs here only)`;
    if (creds.until > short + 60_000) return `aws profile ${name}: its session lives ${Math.round((creds.until - now) / 60_000)} min, a copy at most ${LINK_COPY_SHORT_S / 60}: set duration_seconds = 900 in the profile, or let the commands run here`;
    return { kind: 'aws-sts', env: { AWS_ACCESS_KEY_ID: creds.id, AWS_SECRET_ACCESS_KEY: creds.secret, AWS_SESSION_TOKEN: creds.token! }, files: {}, secrets: [creds.secret, creds.token!], expiresAt: creds.until };
  }
  if (tool === 'kubectl') {
    const v = await run(['kubectl', 'config', 'view', '--minify', '--flatten', '--context', name, '-o', 'json']);
    if (v.code !== 0) return fail(`kube context ${name}`, v);
    type Exec = { command?: string; args?: string[]; env?: { name: string; value: string }[] | null; apiVersion?: string };
    let cfg: { clusters?: { cluster?: Record<string, unknown> }[]; users?: { user?: { exec?: Exec } }[]; contexts?: { context?: { namespace?: string } }[] };
    try { cfg = JSON.parse(v.stdout); } catch { return `kube context ${name}: kubectl config view did not answer JSON`; }
    const cluster = cfg.clusters?.[0]?.cluster;
    if (!cluster || typeof cluster.server !== 'string') return `kube context ${name}: no cluster`;
    let token: string, until: number;
    const sa = job.copy?.serviceAccount;
    const ex = cfg.users?.[0]?.user?.exec;
    if (sa) {
      if (!LINK_SERVICE_ACCOUNT.test(sa)) return 'serviceAccount is <namespace>/<name>';
      const [ns, sname] = sa.split('/') as [string, string];
      const t = await run(['kubectl', '--context', name, 'create', 'token', sname, '-n', ns, '--duration', `${LINK_COPY_SHORT_S}s`]);
      if (t.code !== 0) return fail(`kubectl create token ${sa}`, t);
      token = t.stdout.trim();
      until = short;
    } else if (ex?.command) {
      // the person's own exec plugin, as kubectl itself would run it
      const env = Object.fromEntries((ex.env ?? []).filter((e) => e && typeof e.name === 'string' && typeof e.value === 'string').map((e) => [e.name, e.value]));
      const info = JSON.stringify({ apiVersion: ex.apiVersion ?? 'client.authentication.k8s.io/v1beta1', kind: 'ExecCredential', spec: { interactive: false } });
      const t = await run([ex.command, ...(ex.args ?? [])], { ...env, KUBERNETES_EXEC_INFO: info });
      if (t.code !== 0) return fail(`the exec plugin of ${name}`, t);
      let st: { status?: { token?: string; expirationTimestamp?: string } };
      try { st = JSON.parse(t.stdout); } catch { return `the exec plugin of ${name} did not answer an ExecCredential`; }
      if (!st.status?.token) return `the exec plugin of ${name} gave no token (a client certificate is not copied)`;
      token = st.status.token;
      until = st.status.expirationTimestamp ? Date.parse(st.status.expirationTimestamp) : NaN;
      if (!Number.isFinite(until)) return `the exec plugin of ${name} says no expiry: not copied (it runs here only)`;
    } else return `kube context ${name}: its user is a static token or client certificate, a long-lived secret: not copied (it runs here only; or name a service account for a TokenRequest)`;
    if (!token) return `kube context ${name}: no token`;
    if (until > now + LINK_COPY_MAX_MS) return `kube context ${name}: the token lives ${Math.round((until - now) / 60_000)} min, a copy at most ${LINK_COPY_MAX_MS / 60_000}: not copied`;
    const { 'certificate-authority': _file, ...cl } = cluster;
    const ns = cfg.contexts?.[0]?.context?.namespace;
    const kc = JSON.stringify({ apiVersion: 'v1', kind: 'Config', clusters: [{ name: 'dop', cluster: cl }], users: [{ name: 'dop', user: { token } }], contexts: [{ name: 'dop', context: { cluster: 'dop', user: 'dop', ...(ns ? { namespace: ns } : {}) } }], 'current-context': 'dop' });
    return { kind: 'kube-exec', env: { KUBECONFIG: '~/.dop/kube/config' }, files: { 'kube/config': kc }, secrets: [token, kc], expiresAt: until };
  }
  if (tool === 'ssh') {
    if (!o.sshCa) return 'no SSH CA on this laptop: start dop link --ssh-ca <file of your CA key> to give a step a 15-minute certificate (your own key is never copied)';
    const g = await run(['ssh', '-G', name]);
    const h = g.code === 0 ? parseSshG(g.stdout) : undefined;
    if (!h?.user) return `ssh -G ${name} gave no user here`;
    const key = join(o.cwd, 'id');
    const k = await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', `dop-link ${job.task ?? ''} ${job.step ?? ''}`.trim(), '-f', key]);
    if (k.code !== 0) return fail('ssh-keygen', k);
    const c = await run(['ssh-keygen', '-q', '-s', o.sshCa, '-I', `dop-link:${job.task ?? 'dop'}:${job.step ?? 'step'}`, '-n', h.user, '-V', `+${LINK_COPY_SHORT_S / 60}m`, '-O', 'no-port-forwarding', '-O', 'no-agent-forwarding', '-O', 'no-x11-forwarding', `${key}.pub`]);
    if (c.code !== 0) return fail('ssh-keygen -s (your CA)', c);
    let priv: string, cert: string;
    try { priv = readFileSync(key, 'utf8'); cert = readFileSync(`${key}-cert.pub`, 'utf8'); } catch { return 'ssh-keygen wrote no key or certificate'; }
    return { kind: 'ssh-cert', env: { DOP_SSH_KEY: '~/.dop/ssh/id', DOP_SSH_USER: h.user }, files: { 'ssh/id': priv, 'ssh/id-cert.pub': cert }, secrets: [priv], expiresAt: short };
  }
  return `${tool}: no short-lived copy (it runs here only)`;
}

const size = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`);
const clock = (t: number) => new Date(t).toTimeString().slice(0, 8);

// ---------------------------------------------------------------- the command

export async function link(args: string[], io: LinkIo): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { io.out(LINK_HELP); return 0; }
  const tc = takeContext(args);
  if (tc.error) { io.err(`dop link: ${tc.error}`); return 2; }
  const a = parseArgs(tc.args);
  if (a.error) { io.err(`dop link: ${a.error}\n\n${LINK_HELP}`); return 2; }
  const env = io.env ?? process.env;
  const home = io.home ?? env.HOME ?? homedir();
  const sshCa = a.sshCa ? (a.sshCa.startsWith('~/') ? join(home, a.sshCa.slice(2)) : a.sshCa) : undefined;
  if (sshCa && !existsSync(sshCa)) { io.err(`dop link: --ssh-ca ${a.sshCa}: no such file`); return 2; }
  const now = io.now ?? Date.now;
  const scan = scanLaptop({ home, env });
  if (a.list) {
    if (a.json) io.out(JSON.stringify({ items: scan.items.map(({ from: _f, ...x }) => x), listed: scan.listed.map(({ kind, name, why }) => ({ kind, name, why })), problems: scan.problems }, null, 2));
    else { io.out('This laptop is signed in to (names only; nothing is sent):'); printScan(scan, io); }
    return 0;
  }

  // 1. signed in as you: this terminal's session (dop login), or the device sign-in now
  const creds = io.creds ?? new CredStore();
  let url: string | undefined;
  try { url = pickUrl(creds, { ...(a.pos[0] ? { arg: a.pos[0] } : {}), ...(tc.context ? { context: tc.context } : {}), env }); } catch (e) { io.err(`dop link: ${(e as Error).message}`); return 2; }
  if (!url && !a.pos[0]) { io.err('dop link: which dop? dop link <address of dop> (it signs this terminal in first)'); return 1; }
  if (!url || !creds.load(url)) {
    const target = url ?? a.pos[0]!;
    io.out(`Signing this terminal in to ${target} first (dop login).`);
    const code = await (io.login ?? ((x: string[]) => login(x, { out: io.out, err: io.err, creds, ...(io.fetch ? { fetch: io.fetch } : {}) })))([target]);
    if (code !== 0) return code;
    url = pickUrl(creds, { arg: target, env }) ?? target;
  }
  let remote: Remote;
  try { remote = new Remote({ url, creds, timeoutMs: 45_000, ...(io.fetch ? { fetch: io.fetch } : {}) }); } catch (e) { io.err((e as Error).message); return 1; }

  // 2. what to offer: by flag, or picked in the terminal; nothing without a choice
  let picked: ScanItem[];
  const last = lastSelection(creds, remote.url);
  const alias: Record<string, string> = Object.keys(a.alias).length ? a.alias : a.offer.length ? {} : last.alias;
  for (const id of Object.keys(alias)) if (!scan.items.some((x) => x.id === id)) { io.err(`dop link: --alias ${id}: not found on this laptop (dop link --list shows what is)`); return 2; }
  if (a.offer.length || Object.keys(a.alias).length) {
    // an alias offers its local credential by itself
    const r = pickItems([...a.offer, ...Object.keys(a.alias)].join(','), scan.items);
    if (r.error) { io.err(`dop link: --offer ${r.error}`); return 2; }
    picked = r.picked;
  } else {
    if (!io.ask) { io.err('dop link: no terminal to ask in: say what to offer with --offer <tool>:<name>[,…] (dop link --list shows the names)'); return 2; }
    io.out(`This laptop is signed in to (names only; no value is sent to dop):`);
    printScan(scan, io);
    if (!scan.items.length) return 1;
    const lastIds = last.offer.filter((id) => scan.items.some((x) => x.id === id));
    for (;;) {
      const ans = await io.ask(`Offer which to dop? numbers (1,3-4), <tool>:* , all${lastIds.length ? `, Enter = as last time (${lastIds.join(', ')})` : ', Enter = none'}: `);
      const r = ans.trim() === '' && lastIds.length ? pickItems(lastIds.join(','), scan.items) : pickItems(ans, scan.items);
      if (r.error) { io.out(r.error); continue; }
      picked = r.picked;
      break;
    }
  }
  if (!picked.length) { io.out('Nothing selected: nothing is offered, no link is made.'); return 0; }
  saveSelection(creds, remote.url, picked.map((x) => x.id), alias);
  // what dop sees: its own name of each (an alias), the laptop's own name kept here for pinning
  const offers: LinkCredential[] = picked.map((x) => {
    const as = alias[x.id];
    if (!as) return { id: x.id, tool: x.tool, name: x.name, ...(x.detail ? { detail: x.detail } : {}) };
    const p = parseLinkId(as)!;
    return { id: as, tool: x.tool, name: p.name, detail: `${x.name} on this laptop${x.detail ? ` · ${x.detail}` : ''}` };
  });
  const dupe = offers.find((c, i) => offers.findIndex((y) => y.id === c.id) !== i);
  if (dupe) { io.err(`dop link: ${dupe.id} is offered twice (an alias and a credential of that name): pick one`); return 2; }
  const offered = new Map(offers.map((c, i) => [c.id, picked[i]!.id]));
  const laptop = (a.laptop ?? defaultDevice()).slice(0, 63);

  // 3. the link: a session key in memory only, an outbound long poll, the calls signed with it
  const stop = new AbortController();
  let byeSent = false;
  // the end: dop is told first (so it says why), then the poll and the running commands stop
  const ended = (why: string) => {
    if (stop.signal.aborted || byeSent) return;
    byeSent = true;
    void sendBye(why).finally(() => stop.abort(why));
  };
  io.signal?.addEventListener('abort', () => ended('ended'), { once: true });
  const onSig = (s: string) => () => ended(s === 'SIGINT' ? 'Ctrl+C' : s === 'SIGHUP' ? 'the terminal closed' : s);
  const handlers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s) => [s, onSig(s)] as const);
  if (!io.signal) for (const [s, f] of handlers) process.on(s, f);
  let key: KeyObject | undefined;
  let linkId = '';
  const signed = (call: string) => (text: string) => {
    const at = String(now()), nonce = randomBytes(16).toString('base64url');
    return { 'X-DL-Link': linkId, 'X-DL-Time': at, 'X-DL-Nonce': nonce, 'X-DL-Sig': sign(null, linkCanonical('POST', call, at, nonce, text), key!).toString('base64url') };
  };
  const sendBye = async (why: string) => {
    if (!linkId || !key) return;
    try {
      const bye = new Remote({ url: remote.url, creds, timeoutMs: 3_000, ...(io.fetch ? { fetch: io.fetch } : {}) });
      await bye.call('POST', '/api/link/v1/bye', { why }, undefined, signed('bye'));
    } catch { /* dop sees the dropped connection, or the silence after 40 s */ }
  };
  const hello = async () => {
    const kp = generateKeyPairSync('ed25519');
    key = kp.privateKey;
    const raw = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
    const r = await remote.call<{ link: string; until: number; credentials: number }>('POST', '/api/link/v1/hello', {
      laptop, sessionKey: raw, credentials: offers, clis: clisHere(picked, env),
    }, stop.signal);
    linkId = r.link;
    return r;
  };
  try {
    const h = await hello();
    io.out(`Linked to ${remote.url} as ${remote.who.name}, laptop ${laptop}: ${h.credentials} credential${h.credentials === 1 ? '' : 's'} (${offers.map((c) => (offered.get(c.id) !== c.id ? `${c.id} = ${offered.get(c.id)} here` : c.id)).join(', ')}).`);
    io.out('Your tasks\' commands with these run here; only their results go to dop. Ctrl+C ends the link.');
  } catch (e) {
    for (const [s, f] of handlers) process.off(s, f);
    if (e instanceof SignInNeeded) { io.err(`${e.message}\nrun: dop login ${remote.url}`); return 1; }
    if (e instanceof HttpErr && e.status === 404) { io.err(`${remote.url} has no dop link (it is older than this dop, or links are off there)`); return 1; }
    io.err(`dop link: ${(e as Error).message}`);
    return 1;
  }

  const running = new Set<Promise<void>>();
  const results: LinkResult[] = [];
  let flushing: Promise<void> | undefined;
  const flush = async () => {
    while (results.length && !stop.signal.aborted) {
      const batch = results.splice(0, 20);
      try { await remote.call('POST', '/api/link/v1/report', { results: batch }, stop.signal, signed('report')); } catch (e) {
        if (stop.signal.aborted) return;
        io.err(`could not send ${batch.length} result(s) to dop: ${(e as Error).message}`);
        return;
      }
    }
  };
  // one question at a time; no answer in time is no, and Ctrl+C ends the question too
  let asking: Promise<unknown> = Promise.resolve();
  const approve: LinkApprove | undefined = io.ask ? (job) => {
    const q = async (): Promise<'yes' | 'no' | 'timeout'> => {
      if (stop.signal.aborted) return 'no';
      const what = `${job.task ? `${job.task}${job.step ? ` · ${job.step}` : ''}` : 'dop'} (${job.tier ?? 'no tier'})${job.for ? `, a task of ${job.for} (you delegated ${job.credential} to them)` : ''}`;
      const cmd = job.ssh ? `ssh ${job.ssh.host.name} ${job.argv.join(' ')}` : job.argv.join(' ');
      const t = AbortSignal.timeout(LINK_APPROVE_MS);
      const both = AbortSignal.any([t, stop.signal]);
      try {
        const q = job.copy
          ? `\n${clock(now())}  ${what} wants a short-lived copy of ${job.credential} for ONE step in a worker${job.copy.serviceAccount ? ` (a token of ${job.copy.serviceAccount})` : ''}.\n  Mint it here? [y/N] (no answer in ${Math.round(LINK_APPROVE_MS / 1000)} s = no): `
          : `\n${clock(now())}  ${what} wants to run with ${job.credential}:\n    ${cmd.slice(0, 400)}\n  Run it here? [y/N] (no answer in ${Math.round(LINK_APPROVE_MS / 1000)} s = no): `;
        const ans = await io.ask!(q, both);
        return /^(y|yes)$/i.test(ans.trim()) ? 'yes' : 'no';
      } catch { return t.aborted ? 'timeout' : 'no'; }
    };
    const p = asking.then(q, q);
    asking = p;
    return p;
  } : undefined;
  const take = (job: LinkJob) => {
    const p = (async () => {
      const r = await runJob(job, offered, { exec: io.exec ?? linkExec, env, signal: stop.signal, now, ...(approve ? { approve } : {}), ...(sshCa ? { sshCa } : {}) });
      const what = `${job.task ? `${job.task}${job.step ? ` · ${job.step}` : ''}` : 'dop'}${job.tier ? ` (${job.tier})` : ''}${job.for ? ` for ${job.for}` : ''}`;
      const did = job.copy ? (r.copy ? `copy (${r.copy.kind}) until ${clock(r.copy.expiresAt)}` : `no copy: ${r.refused ?? r.stderr}`) : r.refused ? `refused here: ${r.refused}` : `exit ${r.code}, ${size(Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr))}, ${r.ms} ms`;
      io.out(`${clock(now())}  ${what}  ${job.credential}  ${job.copy ? 'short-lived copy for one step' : `${job.ssh ? `ssh ${job.ssh.host.name} ` : ''}${job.argv.join(' ').slice(0, 160)}`}  → ${did}`);
      results.push(r);
      flushing = (flushing ?? Promise.resolve()).then(flush);
      await flushing;
    })().finally(() => running.delete(p));
    running.add(p);
  };

  let wait = 1000;
  let code = 0;
  while (!stop.signal.aborted) {
    try {
      const r = await remote.call<{ jobs: LinkJob[]; end?: string; stop?: boolean }>('POST', '/api/link/v1/poll', {}, stop.signal, signed('poll'));
      wait = 1000;
      if (r.end) {
        if (stop.signal.aborted || byeSent) break;
        // ended in dop by a person (Settings → People): stop, do not link again
        if (r.stop) { io.err(`dop ended this link: ${r.end}`); code = 1; break; }
        // offline on dop's side (a dropped connection, replaced, ended in dop): say hello again unless it was replaced
        if (/replaced by a new dop link/.test(r.end)) { io.err(`dop ended this link: ${r.end}`); code = 1; break; }
        if (/session was ended/.test(r.end)) { io.err(`dop ended this link: ${r.end}`); code = 1; break; }
        io.err(`the link went offline (${r.end}); linking again`);
        await hello();
        continue;
      }
      for (const j of r.jobs ?? []) if (j && typeof j.id === 'string' && Array.isArray(j.argv) && typeof j.credential === 'string' && parseLinkId(j.credential)) take(j);
    } catch (e) {
      if (stop.signal.aborted || byeSent) break;
      if (e instanceof SignInNeeded) { io.err(`${e.message}: the link ended\nrun: dop login ${remote.url}, then dop link again`); code = 1; break; }
      if (e instanceof HttpErr && e.status === 404) {
        // core restarted or forgot the link: a new one with the same selection
        try { await hello(); io.err('dop forgot this link (it restarted): linked again'); continue; } catch (e2) { if (stop.signal.aborted) break; io.err(`linking again failed: ${(e2 as Error).message}`); }
      } else if (e instanceof HttpErr && e.status === 403) { io.err(`dop refused this link: ${e.message}`); code = 1; break; }
      else io.err(`dop did not answer (${(e as Error).message}); trying again in ${Math.round(wait / 1000)} s`);
      await new Promise((r) => { const t = setTimeout(r, wait); stop.signal.addEventListener('abort', () => { clearTimeout(t); r(undefined); }, { once: true }); });
      wait = Math.min(wait * 2, 30_000);
    }
  }
  // 4. the end: running commands are killed (their signal), dop is told at once
  if (byeSent && !stop.signal.aborted) await new Promise((r) => stop.signal.addEventListener('abort', r, { once: true }));
  await Promise.allSettled([...running]);
  if (!byeSent) { byeSent = true; await sendBye(code ? 'the link stopped' : 'ended'); }
  for (const [s, f] of handlers) process.off(s, f);
  io.out(`Link ended${stop.signal.aborted ? ` (${String(stop.signal.reason ?? 'ended')})` : ''}: dop no longer uses the credentials of this laptop.`);
  return code;
}

/** `dop link` in a real terminal: questions through readline (closed before the link starts), Ctrl+C ends it. */
export async function linkCommand(args: string[], io: { out(s: string): void; err(s: string): void }): Promise<number> {
  let rl: import('node:readline/promises').Interface | undefined;
  const ask = process.stdin.isTTY ? async (q: string, signal?: AbortSignal) => {
    const { createInterface } = await import('node:readline/promises');
    rl ??= createInterface({ input: process.stdin, output: process.stdout });
    // Ctrl+C at a question ends the link as it does anywhere else (readline would only pause)
    rl.on('SIGINT', () => { rl?.close(); process.emit('SIGINT'); });
    try { return await rl.question(q, signal ? { signal } : {}); } finally { rl?.close(); rl = undefined; }
  } : undefined;
  return link(args, { out: io.out, err: io.err, ...(ask ? { ask } : {}) });
}
