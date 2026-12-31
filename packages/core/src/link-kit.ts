/**
 * dop link (SPEC §9.1.9, docs/link.md): the rules both sides of a link share. The laptop (`dop link`) and core
 * (link-hub.ts) check the same things, so neither has to trust the other for them.
 *
 * - What a credential is: `<tool>:<name>` (a kube context, an AWS profile, a gcloud configuration, a gh or glab host, an
 *   ssh Host of ~/.ssh/config). Only names cross the link, never a value.
 * - Which CLIs may run with it (`LINK_CLIS`), and how the laptop pins the person's selection (`pinned`): a flag or an
 *   environment variable set by the laptop, never by dop. A command that tries to pick another identity, another
 *   config file or a file of the laptop is refused (`checkLinkArgv`).
 * - The signed calls (`linkCanonical`): the same scheme as the DOP Cluster Agent (`dca1`), with the tag `dl1`.
 *
 * Dependency-free (node:crypto and redact.ts only): the single `dop` binary bundles it.
 */
import { createHash } from 'node:crypto';
import { makeRedactor, type Redactor } from './redact.js';

export { makeRedactor, type Redactor };

/** The kinds of credential a link offers (the `tool` of a host-config Credential with heldBy link). */
export const LINK_TOOLS = ['kubectl', 'aws', 'gcloud', 'gh', 'glab', 'ssh'] as const;
export type LinkTool = (typeof LINK_TOOLS)[number];

/** The CLIs a command may start with, per kind of credential. Nothing else runs on the laptop: no shell, no other program. */
export const LINK_CLIS: Record<LinkTool, readonly string[]> = {
  kubectl: ['kubectl', 'helm'],
  aws: ['aws', 'terraform'],
  gcloud: ['gcloud', 'terraform'],
  gh: ['gh'],
  glab: ['glab'],
  ssh: ['ssh'],
};

/** What a link offers: the names only. */
export interface LinkCredential {
  /** `<tool>:<name>`, e.g. kubectl:prod-eu, aws:dev, ssh:bastion. */
  id: string;
  tool: LinkTool;
  name: string;
  /** A short, non-secret description: the cluster and user names of a context, the region of a profile, the account. */
  detail?: string;
}

/** One host of an ssh ToolServer, as dop knows it: where it is and its pinned host keys (public data). */
export interface LinkSshHost {
  name: string;
  address: string;
  port?: number;
  hostKeys: string[];
}
/** ssh_run through a link: the host (and the one it jumps through), from dop's ToolServer. */
export interface LinkSshTarget { host: LinkSshHost; jump?: LinkSshHost }

/** One command dop asks the laptop to run. */
export interface LinkJob {
  id: string;
  credential: string;
  /** The command; for an ssh_run (`ssh`), the command on the host. */
  argv: string[];
  /** ssh_run: run `argv` on this host over SSH with the person's own key or agent, only the pinned host keys trusted. */
  ssh?: LinkSshTarget;
  /**
   * A short-lived copy for one step of a worker instead of a command (`argv` is empty): see LinkCopy. A kube context
   * whose user is not an exec plugin may name a service account (`<namespace>/<name>`): a TokenRequest of 15 minutes.
   */
  copy?: { serviceAccount?: string };
  /** Delegated: the task is another person's, who may use this credential for a while; the terminal always asks. */
  for?: string;
  /** What the command reads on stdin (kubectl apply -f -), at most LINK_MAX_STDIN bytes. */
  stdin?: string;
  timeoutMs: number;
  /** For the person watching the terminal: which task and step asked, and the step's tier. */
  task?: string;
  step?: string;
  tier?: string;
}

/** What comes back: the result only, capped and redacted on the laptop (and redacted again in core). */
export interface LinkResult {
  id: string;
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  ms: number;
  /** The laptop refused to run it, and why (nothing ran). */
  refused?: string;
  /** A W1 or higher command: what the person in the terminal said (yes, no, no answer in time, no terminal). */
  approval?: { answer: 'yes' | 'no' | 'timeout' | 'no-terminal'; ms: number };
  /** The short-lived copy of a copy job: never printed, never kept, redacted wherever it could show. */
  copy?: LinkCopy;
}

/**
 * A short-lived credential for ONE step of a worker, minted by the laptop: AWS STS session credentials of the person's
 * profile (15 minutes), a kube token of the context's exec plugin (its own expiry, at most an hour), or an SSH
 * certificate of the person's own CA for a fresh key (15 minutes). Never a long-lived secret: a static key, a static
 * kube token or client certificate, a gh token are not copied (they run here only).
 */
export interface LinkCopy {
  kind: 'aws-sts' | 'kube-exec' | 'ssh-cert';
  env: Record<string, string>;
  files: Record<string, string>;
  /** Every value in it, for the redaction of the worker's output. */
  secrets: string[];
  /** When it stops working (ms). */
  expiresAt: number;
}
/** The longest a copy may live: core refuses one that lives longer. */
export const LINK_COPY_MAX_MS = 60 * 60_000;
/** AWS STS and SSH certificates: 15 minutes. */
export const LINK_COPY_SHORT_S = 900;

/** A kube service account for a TokenRequest: `<namespace>/<name>`. */
export const LINK_SERVICE_ACCOUNT = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\/[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** May this credential be copied for a step? Only aws, kubectl and ssh, the kinds with a short-lived form. */
export function checkLinkCopy(credential: string): { ok: true } | { ok: false; why: string } {
  const c = parseLinkId(credential);
  if (!c) return { ok: false, why: `"${credential}" is not a link credential` };
  if (c.tool !== 'aws' && c.tool !== 'kubectl' && c.tool !== 'ssh') return { ok: false, why: `${c.tool} has no short-lived form a laptop can mint: its commands run on the laptop only` };
  return { ok: true };
}

/** A copy as the laptop sent it: its shape, and a life no longer than LINK_COPY_MAX_MS from `now`. */
export function linkCopyOk(x: unknown, now: number): x is LinkCopy {
  const c = x as Partial<LinkCopy> | null;
  const strMap = (m: unknown) => !!m && typeof m === 'object' && Object.entries(m as object).every(([k, v]) => typeof k === 'string' && typeof v === 'string' && k.length < 200 && v.length < 256 * 1024);
  return !!c && (c.kind === 'aws-sts' || c.kind === 'kube-exec' || c.kind === 'ssh-cert') && strMap(c.env) && strMap(c.files)
    && Array.isArray(c.secrets) && c.secrets.every((v) => typeof v === 'string') && typeof c.expiresAt === 'number' && c.expiresAt > now && c.expiresAt <= now + LINK_COPY_MAX_MS + 60_000
    && Object.keys(c.files!).every((f) => /^[a-z][a-z0-9_.-]{0,40}(\/[a-z0-9_.-]{1,60})?$/i.test(f) && !f.includes('..'));
}

export const LINK_MAX_STDOUT = 64 * 1024;
export const LINK_MAX_STDERR = 16 * 1024;
export const LINK_MAX_STDIN = 1024 * 1024;
export const LINK_DEFAULT_TIMEOUT_MS = 120_000;
export const LINK_MAX_TIMEOUT_MS = 10 * 60_000;
/** How long the laptop's long poll waits for work before it asks again. */
export const LINK_POLL_MS = 25_000;
/** A link with no poll for this long is offline (a laptop that slept, a killed process). */
export const LINK_OFFLINE_MS = 40_000;
/** A link's session key holds this long; then `dop link` says hello again. */
export const LINK_SESSION_MS = 12 * 3_600_000;
export const LINK_MAX_CREDENTIALS = 200;
/** How long the terminal waits for the person's yes to a W1 or higher command; no answer is no. */
export const LINK_APPROVE_MS = 120_000;
/** After a restart of core, how long a link that was online shows "reconnecting", and a task waits for it. */
export const LINK_RECONNECT_MS = 90_000;

/** A command of this tier waits for the person's yes in the terminal (W1 and above; a command without a tier too). */
export function linkNeedsApproval(tier: string | undefined): boolean { return tier !== 'R' && tier !== 'W0'; }

const NAME = /^[A-Za-z0-9@][A-Za-z0-9_.@:/+=,-]{0,252}$/;

export function isLinkTool(x: unknown): x is LinkTool { return typeof x === 'string' && (LINK_TOOLS as readonly string[]).includes(x); }

export function linkId(tool: LinkTool, name: string): string { return `${tool}:${name}`; }

/** `<tool>:<name>` → its parts, or undefined when it is not one. */
export function parseLinkId(id: string): { tool: LinkTool; name: string } | undefined {
  const i = id.indexOf(':');
  if (i <= 0) return undefined;
  const tool = id.slice(0, i), name = id.slice(i + 1);
  return isLinkTool(tool) && NAME.test(name) ? { tool, name } : undefined;
}

/**
 * The link credential a host-config Credential names: kubectl → its context, aws → its profile, gcloud → its
 * configuration, gh → its host (github.com), glab → its host (gitlab.com), ssh → its Host. Anything else: none.
 */
export function linkIdOfRef(ref: { tool: string; context?: string; profile?: string; configuration?: string; host?: string } | undefined): string | undefined {
  if (!ref || !isLinkTool(ref.tool)) return undefined;
  const name = ref.tool === 'kubectl' ? ref.context : ref.tool === 'aws' ? ref.profile : ref.tool === 'gcloud' ? ref.configuration
    : ref.tool === 'gh' ? ref.host ?? 'github.com' : ref.tool === 'glab' ? ref.host ?? 'gitlab.com' : ref.host;
  return name && NAME.test(name) ? linkId(ref.tool, name) : undefined;
}

// ---------------------------------------------------------------- the command rules

/** Options that choose another identity or another config than the one the person selected, per CLI. */
const PICKS: Record<string, string[]> = {
  kubectl: ['--context', '--kubeconfig', '--cluster', '--user', '--token', '--server', '-s', '--username', '--password', '--as', '--as-group', '--as-uid', '--client-key', '--client-certificate', '--certificate-authority', '--insecure-skip-tls-verify'],
  helm: ['--kube-context', '--kubeconfig', '--kube-token', '--kube-apiserver', '--kube-as-user', '--kube-as-group', '--kube-ca-file', '--kube-insecure-skip-tls-verify', '--registry-config', '--repository-config', '--plugins'],
  aws: ['--profile', '--endpoint-url', '--ca-bundle'],
  terraform: ['-chdir', '-plugin-dir', '-backend-config', '-var-file', '-state', '-state-out', '-backup'],
  gcloud: ['--configuration', '--account', '--impersonate-service-account', '--access-token-file', '--credential-file-override'],
  gh: ['--hostname'],
  glab: ['--hostname'],
};
/** Subcommands that change the CLI's own sign-in or config on the laptop, or run another program: never through a link. */
const NEVER: Record<string, string[][]> = {
  kubectl: [['config'], ['plugin'], ['proxy'], ['port-forward'], ['cp'], ['debug'], ['attach'], ['exec']],
  helm: [['plugin'], ['registry', 'login'], ['repo', 'add'], ['env']],
  aws: [['configure'], ['sso', 'login'], ['sso', 'logout'], ['login'], ['ssm', 'start-session'], ['ecr', 'get-login-password'], ['sts', 'get-session-token'], ['sts', 'assume-role'], ['codeartifact', 'get-authorization-token'], ['eks', 'get-token']],
  terraform: [['login'], ['logout'], ['console'], ['state', 'pull'], ['output']],
  gcloud: [['auth'], ['config'], ['init'], ['components'], ['compute', 'ssh'], ['compute', 'scp'], ['cloud-shell'], ['alpha'], ['beta', 'interactive']],
  gh: [['auth'], ['config'], ['extension'], ['alias'], ['codespace'], ['ssh-key'], ['gpg-key'], ['secret'], ['variable', 'get']],
  glab: [['auth'], ['config'], ['alias'], ['ssh-key']],
  ssh: [],
};

/** A word that names a file or folder of the laptop (the command runs in an empty scratch folder; it may not read out). */
function localPath(a: string): boolean {
  // the word itself, and what follows its first = (--from-file=x, query=@file)
  return [a, ...(a.includes('=') ? [a.slice(a.indexOf('=') + 1)] : [])].some(pathLike);
}
function pathLike(v: string): boolean {
  return /^(~|\/|\.\.?(\/|$))/.test(v) || /(^|\/)\.\.(\/|$)/.test(v) || /^(file|fileb):\/\//i.test(v) || /^@[~/.]/.test(v) || /^[A-Za-z]:[\\/]/.test(v) || v.includes('\\');
}

/**
 * May this argv run with this credential on the laptop? Both sides check it: core before it asks, the laptop before it
 * runs. `ok` with nothing else, or the reason it may not.
 */
export function checkLinkArgv(credential: string, argv: string[]): { ok: true } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  const c = parseLinkId(credential);
  if (!c) return no(`"${credential}" is not a link credential (<tool>:<name>)`);
  if (!Array.isArray(argv) || !argv.length || argv.length > 200 || argv.some((a) => typeof a !== 'string' || a.length > 4096 || a.includes('\0'))) return no('a command is a list of 1 to 200 words');
  const cli = argv[0]!;
  const allowed = LINK_CLIS[c.tool];
  if (!allowed.includes(cli)) return no(`${cli}: only ${allowed.join(' or ')} run with the ${c.tool} credential ${c.name} (no shell, no other program)`);
  const rest = argv.slice(1);
  if (cli === 'ssh') {
    // ssh <host> <command…>: the Host the person selected, no option at all (an option could run a program here)
    if (rest[0] !== c.name) return no(`ssh runs only as "ssh ${c.name} <command>": no options, no other host`);
    if (rest.length < 2) return no('ssh needs a command to run on the host (no interactive session)');
    if (rest[1]!.startsWith('-')) return no('ssh takes no options through a link: "ssh <host> <command>"');
    return { ok: true };
  }
  // the subcommand first, so the rules below see it (kubectl get pods -n x, not kubectl -n x get pods)
  if (!rest.length) return no(`${cli} needs a subcommand`);
  if (rest[0]!.startsWith('-') && !(rest.length === 1 && /^--?(version|help)$/.test(rest[0]!))) return no(`${cli}: the subcommand comes first, its options after it (e.g. ${cli === 'kubectl' ? 'kubectl get pods -n default' : `${cli} <subcommand> --option`})`);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const flag = a.startsWith('-') ? a.split('=')[0]! : '';
    if (flag && (PICKS[cli] ?? []).includes(flag)) return no(`${flag}: the link sets which ${c.tool} sign-in ${cli} uses (${c.name}); a command does not choose another`);
    // an API path is not a file: kubectl get --raw /metrics, gh api /repos/o/r
    const apiPath = (cli === 'kubectl' && (rest[i - 1] === '--raw' || a.startsWith('--raw='))) || ((cli === 'gh' || cli === 'glab') && rest[i - 1] === 'api' && /^\/[A-Za-z0-9_.~/{}:?&=%-]*$/.test(a) && !a.includes('..'));
    if (!apiPath && localPath(a)) return no(`${a.slice(0, 80)}: a command through a link does not name files of the laptop (it runs in an empty folder; give content on stdin, e.g. -f -)`);
  }
  // the subcommand is the first word; its second word anywhere after it (an option's value may stand between)
  for (const sub of NEVER[cli] ?? []) if (rest[0] === sub[0] && sub.slice(1).every((w) => rest.slice(1).includes(w))) return no(`${cli} ${sub.join(' ')} does not run through a link: it changes the laptop's own sign-in or config, or runs another program`);
  return { ok: true };
}

/**
 * The argv and environment the laptop runs: the selection pinned by the laptop. kubectl gets --context, helm
 * --kube-context, aws and terraform AWS_PROFILE (or gcloud's configuration), gcloud CLOUDSDK_ACTIVE_CONFIG_NAME, gh
 * GH_HOST, glab GITLAB_HOST; ssh is `ssh -o BatchMode=yes … <host> -- <command>`. `local`: the laptop's own name of
 * the credential when the person offered it under another name (an alias).
 */
export function pinned(credential: string, argv: string[], local?: string): { argv: string[]; env: Record<string, string> } {
  const c0 = parseLinkId(credential);
  if (!c0) throw new Error(`${credential}: not a link credential`);
  // an alias: dop's name of it, the laptop's own name pinned (dop link --alias)
  const c = { tool: c0.tool, name: local ?? c0.name };
  const [cli, ...rest] = argv as [string, ...string[]];
  const quiet = { NO_COLOR: '1', TERM: 'dumb' };
  switch (cli) {
    case 'kubectl': return { argv: [cli, `--context=${c.name}`, ...rest], env: quiet };
    case 'helm': return { argv: [cli, `--kube-context=${c.name}`, ...rest], env: { ...quiet, HELM_NO_PLUGINS: '1' } };
    case 'aws': return { argv, env: { ...quiet, AWS_PROFILE: c.name, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off', AWS_EC2_METADATA_DISABLED: 'true' } };
    case 'terraform': return { argv, env: { ...quiet, TF_IN_AUTOMATION: '1', TF_INPUT: '0', ...(c.tool === 'aws' ? { AWS_PROFILE: c.name, AWS_EC2_METADATA_DISABLED: 'true' } : { CLOUDSDK_ACTIVE_CONFIG_NAME: c.name }) } };
    case 'gcloud': return { argv, env: { ...quiet, CLOUDSDK_ACTIVE_CONFIG_NAME: c.name, CLOUDSDK_CORE_DISABLE_PROMPTS: '1' } };
    case 'gh': return { argv, env: { ...quiet, GH_HOST: c.name, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: '' } };
    case 'glab': return { argv, env: { ...quiet, GITLAB_HOST: c.name, GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false' } };
    case 'ssh': return { argv: ['ssh', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'PermitLocalCommand=no', '-T', c.name, '--', ...rest.slice(1)], env: {} };
    default: throw new Error(`${cli}: not a CLI a link runs`);
  }
}

/** Variables the laptop passes on from the person's own environment; everything else (tokens in the shell) stays out. */
export const LINK_ENV_KEEP = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'KUBECONFIG', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'CLOUDSDK_CONFIG', 'GH_CONFIG_DIR', 'GLAB_CONFIG_DIR',
  'SSH_AUTH_SOCK', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'AWS_CA_BUNDLE'] as const;

/** Text cut to `max` bytes of UTF-8 (with a note), and whether it was cut. */
export function capText(s: string, max: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(s) <= max) return { text: s, cut: false };
  let t = Buffer.from(s).subarray(0, max).toString('utf8');
  if (t.endsWith('\uFFFD')) t = t.slice(0, -1);
  return { text: `${t}\n… [cut at ${Math.round(max / 1024)} KiB on the laptop]`, cut: true };
}

/** The text both sides sign: `dl1\nMETHOD\ncall\ntime\nnonce\nsha256(body)` (the Cluster Agent's scheme, its own tag). */
export function linkCanonical(method: string, call: string, at: string, nonce: string, body: Buffer | string): Buffer {
  const sha = createHash('sha256').update(typeof body === 'string' ? Buffer.from(body) : body).digest('hex');
  return Buffer.from(`dl1\n${method}\n${call}\n${at}\n${nonce}\n${sha}`);
}

// ---------------------------------------------------------------- ssh_run through a link

const SSH_ADDRESS = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:.]{2,45}\]?$/;
const SSH_HOSTKEY = /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]+={0,2}$/;
const SSH_HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function sshHostOk(h: unknown): h is LinkSshHost {
  const x = h as Partial<LinkSshHost> | null;
  return !!x && typeof x.name === 'string' && SSH_HOSTNAME.test(x.name) && typeof x.address === 'string' && SSH_ADDRESS.test(x.address)
    && (x.port === undefined || (Number.isInteger(x.port) && x.port >= 1 && x.port <= 65535))
    && Array.isArray(x.hostKeys) && x.hostKeys.length >= 1 && x.hostKeys.length <= 8 && x.hostKeys.every((k) => typeof k === 'string' && SSH_HOSTKEY.test(k));
}

/**
 * May this ssh_run go through a link with this credential? The credential is `ssh:<host name>`: the person offered
 * that host. The host has pinned keys, a jump host is offered too, the command is a list of words. Both sides check it.
 */
export function checkLinkSsh(credential: string, argv: string[], t: LinkSshTarget | undefined, offers?: (id: string) => boolean): { ok: true } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  const c = parseLinkId(credential);
  if (!c || c.tool !== 'ssh') return no(`"${credential}": ssh_run through a link needs an ssh:<host> credential`);
  if (!t || !sshHostOk(t.host)) return no('ssh_run through a link needs the host with its pinned host keys (Add host pins them)');
  if (t.host.name !== c.name) return no(`the host is ${t.host.name}, the credential is for ${c.name}`);
  if (t.jump !== undefined) {
    if (!sshHostOk(t.jump)) return no('the jump host needs its pinned host keys too');
    if (offers && !offers(`ssh:${t.jump.name}`)) return no(`${t.host.name} jumps through ${t.jump.name}: offer ssh:${t.jump.name} too`);
  }
  if (!Array.isArray(argv) || !argv.length || argv.length > 200 || argv.some((a) => typeof a !== 'string' || a.length > 4096 || a.includes('\0') || a.includes('\n'))) return no('a command is a list of 1 to 200 words, one line');
  return { ok: true };
}

/** One command line for the remote shell, every word quoted when it needs it (the same as core's ssh_run). */
export function linkShellQuote(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9@%_+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** What `ssh -G <Host>` says of a Host of the person's ~/.ssh/config: where it points and which key or agent it uses. */
export interface LinkSshLocal { hostname: string; port: number; user: string; identityFiles: string[]; certificateFiles: string[]; identityAgent?: string; identitiesOnly?: boolean }

export function parseSshG(text: string): LinkSshLocal | undefined {
  const r: LinkSshLocal = { hostname: '', port: 22, user: '', identityFiles: [], certificateFiles: [] };
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const [k, v] = [m[1]!.toLowerCase(), m[2]!.trim()];
    if (k === 'hostname') r.hostname = v;
    else if (k === 'port') r.port = Number(v) || 22;
    else if (k === 'user') r.user = v;
    else if (k === 'identityfile') r.identityFiles.push(v);
    else if (k === 'certificatefile') r.certificateFiles.push(v);
    else if (k === 'identityagent') r.identityAgent = v;
    else if (k === 'identitiesonly') r.identitiesOnly = v === 'yes';
  }
  return r.hostname && r.user ? r : undefined;
}

const cfgValue = (v: string) => (/^[^\s"\\#]+$/.test(v) ? v : `"${v.replace(/["\\]/g, '')}"`);

/**
 * The ssh config the laptop runs ssh_run with (ssh -F): the host where dop's ToolServer says (it must be where the
 * person's own Host points), the person's account and key or agent for it, only the pinned host keys, no forwarding,
 * nothing local run. The person's ~/.ssh/config is not read by that ssh (no ProxyCommand, no LocalCommand of it).
 */
export function linkSshConfig(t: LinkSshTarget, local: { host: LinkSshLocal; jump?: LinkSshLocal }, knownHosts: string): string {
  const alias = (h: LinkSshHost) => `dop-${h.name}`;
  const block = (h: LinkSshHost, l: LinkSshLocal, via?: LinkSshHost) => [
    `Host ${alias(h)}`, `  HostName ${h.address.replace(/^\[|\]$/g, '')}`, `  User ${cfgValue(l.user)}`, `  Port ${h.port ?? 22}`, `  HostKeyAlias ${alias(h)}`,
    ...(l.identityFiles.length ? l.identityFiles.map((f) => `  IdentityFile ${cfgValue(f)}`) : []),
    ...l.certificateFiles.map((f) => `  CertificateFile ${cfgValue(f)}`),
    ...(l.identityAgent && l.identityAgent !== 'SSH_AUTH_SOCK' ? [`  IdentityAgent ${cfgValue(l.identityAgent)}`] : []),
    ...(l.identitiesOnly ? ['  IdentitiesOnly yes'] : []),
    ...(via ? [`  ProxyJump ${alias(via)}`] : []),
  ].join('\n');
  return [
    ...(t.jump && local.jump ? [block(t.jump, local.jump)] : []), block(t.host, local.host, t.jump),
    ['Host *', '  BatchMode yes', `  UserKnownHostsFile ${cfgValue(knownHosts)}`, '  GlobalKnownHostsFile /dev/null', '  StrictHostKeyChecking yes', '  UpdateHostKeys no',
      '  CheckHostIP no', '  ForwardAgent no', '  ForwardX11 no', '  ClearAllForwardings yes', '  PermitLocalCommand no', '  RequestTTY no', '  ConnectTimeout 10',
      '  ServerAliveInterval 15', '  ServerAliveCountMax 2', '  LogLevel ERROR'].join('\n'),
  ].join('\n\n') + '\n';
}

/** The known_hosts lines of the target: only the pinned keys, under the host's alias. */
export function linkKnownHosts(t: LinkSshTarget): string {
  return [t.host, ...(t.jump ? [t.jump] : [])].flatMap((h) => h.hostKeys.map((k) => `dop-${h.name} ${k}`)).join('\n') + '\n';
}

/** Where the person's own Host points must be where dop's ToolServer says the host is: the key goes nowhere else. */
export function sshSameHost(h: LinkSshHost, l: LinkSshLocal): boolean {
  return h.address.replace(/^\[|\]$/g, '').toLowerCase() === l.hostname.replace(/^\[|\]$/g, '').toLowerCase() && (h.port ?? 22) === l.port;
}
