/**
 * Commands on servers over SSH (ToolServer `type: ssh`, SPEC §5.10.12). Code, not a model, decides the tier of a command.
 *
 * - A command is an argv, never a shell string. Core quotes every element for the remote shell, so `|`, `;`, `>` would
 *   only be literal characters there; they are refused anyway, so a pattern can never be widened by one.
 * - Patterns are lists of tokens, matched against the whole argv (not a prefix):
 *   a glob for one element (`-h`, `status`, `(addr|a)`, `--max-depth=*`); `*` any one element; `...` any number;
 *   `[tok]` an optional element; and placeholders: `<unit>` `<name>` (a unit, container or package name),
 *   `<n>` (a number), `<since>` (a journalctl time), `<path>` (an absolute path under `spec.ssh.paths`).
 * - Order: the built-in never rules and the server's never list first (a subsequence match, so options in front do not
 *   hide a command); then the highest tier whose list matches (W1 over W0 over R); no match is W1: a person approves
 *   the exact command. Reading a secret file (keys, shadow, .ssh) is W1 even where its pattern is R.
 * - `sudo` only where `spec.ssh.sudo` lists the command; it always runs as `sudo -n` (never asks for a password).
 * - A production host: W0 becomes W1, and W1 needs a second person while the two-person rule is on; with it off, one
 *   person approves after typing the host name. The server's `run` tool tier caps all of it.
 * - Then the Policy's permission rules (permissions.ts): deny, ask, allow (at once for read-only, or once per task).
 */
import { globMatch, type Agent, type Policy, type SshHost, type SshSpec, type Tier, type ToolServer } from '@devops-operator/resources';
import { matchesDeny } from './match.js';
import { decideTier, type Decision } from './engine.js';
import { permissionFor } from './permissions.js';

/** Read-only commands that run at once. */
export const SSH_DEFAULT_R: readonly string[] = [
  'uptime', 'hostname', 'hostname -f', 'uname [-a]', 'uname -r', 'id', 'whoami', 'date', 'timedatectl [status]', 'nproc', 'lscpu', 'who', 'w',
  'df', 'df -h', 'df -hT', 'df -i', 'df (-h|-hT|-i|-k|-m) <mount> ...', 'findmnt <mount>', 'free', 'free -m', 'free -h', 'lsblk', 'lsblk -f', 'findmnt', 'mount', 'swapon --show',
  'vmstat', 'vmstat <n> <n>', 'iostat', 'iostat -x', 'iostat -x <n> <n>', 'top -b -n 1', 'ps aux', 'ps auxf', 'ps -ef', 'ps -eo * ...',
  'systemctl status <unit> ...', 'systemctl (is-active|is-enabled|is-failed) <unit>', 'systemctl list-units ...', 'systemctl list-timers ...',
  'systemctl --failed ...', 
  'journalctl -u <unit> ...', 'journalctl --since <since> ...', 'journalctl -n <n> ...', 'journalctl -p <name> ...', 'journalctl -k ...',
  'journalctl -xe ...', 'journalctl --disk-usage', 'journalctl --no-pager ...',
  'ss -tlnp', 'ss -tulpn', 'ss -s', 'ss -tan ...', 'ss -tunap ...',
  'ip (addr|a|address)', 'ip (addr|a|address) show ...', 'ip (route|r)', 'ip (route|r) show ...', 'ip (link|l)', 'ip (link|l) show ...', 'ip -br (a|addr|link)', 'ip neigh',
  'cat <path>', 'head <path>', 'head -n <n> <path>', 'tail <path>', 'tail -n <n> <path>', 'ls', 'ls <path>', 'ls -(l|la|lh|lah|al|alh|ltr|lart) <path>',
  'du -sh <path>', 'du -sh <path> ...', 'du -h --max-depth=<n> <path>', 'stat <path>', 'wc -l <path>', 'grep * <path>', 'grep -(i|n|c|in|ni|ic|v|E|F) * <path>', 'find <path> ...',
  'docker ps ...', 'docker logs ...', 'docker stats --no-stream ...', 'docker images ...', 'docker system df', 'docker compose ps ...', 'docker compose logs ...',
  'kubectl get ...', 'kubectl describe ...', 'kubectl logs ...', 'kubectl top ...', 'kubectl events ...',
  'nginx -t', 'apachectl configtest', 'apt list --upgradable', 'apt-cache policy <name>', 'dpkg -l ...', 'rpm -qa ...', 'last -n <n>',
  'curl -fsS http://(localhost|127.0.0.1)(:*|/*|)', 'getent hosts <name>', 'ping -c <n> <name>',
];
/** Small changes: as the Policy says for W0 (W1 on a production host). */
export const SSH_DEFAULT_W0: readonly string[] = ['systemctl reload <unit>', 'nginx -s reload', 'apt-get update'];
/** Changes a person approves. Anything no list matches is W1 too; these also win over an R pattern that matches. */
export const SSH_DEFAULT_W1: readonly string[] = [
  'systemctl (restart|start|stop|enable|disable|try-restart|reload-or-restart) ...', 'docker (restart|start|stop|rm|kill) ...', 'docker compose (restart|up|down|stop|pull) ...',
  'docker (system|image|container|volume) prune ...', 'apt-get (install|upgrade|remove|purge|autoremove|dist-upgrade) ...', 'rm ...', 'truncate ...', 'kill ...', 'pkill ...',
  'find ... -delete ...', 'find ... -exec* ...', 'find ... -ok* ...', 'find ... -fprint* ...', 'find ... -fls ...',
  'journalctl ... --vacuum-* ...', 'journalctl ... --rotate ...', 'journalctl ... --flush ...', 'journalctl ... --setup-keys ...',
  'ss ... -*K* ...', 'ss ... --kill ...', 'kubectl get ... (secret|Secret|SECRET|secrets|Secrets)* ...', 'kubectl describe ... (secret|Secret|SECRET|secrets|Secrets)* ...',
  'kubectl get ... -o* ...', 'kubectl get ... --output* ...',
  'docker inspect ...', 'systemctl (cat|show) ...', 'nginx -T',
  'ip (addr|a|address|route|r|link|l) (add|del|delete|change|replace|set|flush) ...',
];
/** The commands that may run under `sudo -n` when the server lists none. */
export const SSH_DEFAULT_SUDO: readonly string[] = [
  'systemctl ...', 'journalctl ...', 'apt-get ...', 'apt ...', 'docker ...', 'ss ...', 'du ...', 'find ...', 'cat <path>', 'tail ...', 'head ...', 'ls ...', 'nginx ...',
  'rm ...', 'truncate ...', 'kill ...',
];
export const SSH_DEFAULT_PATHS: readonly string[] = ['/var/log', '/etc', '/proc', '/srv', '/opt', '/tmp', '/home', '/var/lib', '/var/www', '/run'];
/** Paths whose content is a secret: reading one is W1 whatever the pattern says. */
export const SSH_SECRET_PATHS: readonly string[] = [
  '/etc/shadow*', '/etc/gshadow*', '/etc/sudoers*', '*/.ssh/*', '/etc/ssh/ssh_host_*_key', '/etc/ssl/private/*', '*.key', '*.pem', '*.p12', '*.pfx', '*/.env', '*/.env.*', '*.kdbx',
  '*/.aws/*', '*/.kube/config', '*/.docker/config.json', '*/.netrc', '*/.pgpass', '*/.git-credentials', '/proc/*/environ', '/etc/letsencrypt/*/privkey*', '/var/lib/*/secrets/*',
  '/etc/mysql/*', '*/.my.cnf', '/etc/rancher/*', '/var/lib/rancher/*', '/etc/kubernetes/*', '/var/lib/kubelet/*', '*/kubeconfig*',
  '*credentials*', '*secret*', '*token*', '*password*', '/root/*', '/etc/gitlab/*', '/etc/postgresql/*/pg_hba.conf',
];

const SYSTEM_DIRS = ['/', '/*', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib32', '/lib64', '/opt', '/proc', '/root', '/sbin', '/srv', '/sys', '/usr', '/var'];
const READERS = new Set(['cat', 'head', 'tail', 'less', 'ls', 'stat', 'grep', 'wc', 'systemctl', 'journalctl', 'sshd']);
const bin = (a: string | undefined) => (a ?? '').split('/').pop() ?? '';
const recursive = (args: string[]) => args.some((a) => a === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a));
const sysTarget = (args: string[]) => args.some((a) => SYSTEM_DIRS.includes(a.replace(/\/+$/, '') || '/'));

/** The built-in never rules. `power` may be lifted by a server (spec.ssh.lift); the others never. */
export const SSH_NEVER: readonly { id: string; why: string; liftable?: boolean; test: (argv: string[]) => boolean }[] = [
  { id: 'rm-root', why: 'removes the root or a system folder', test: (a) => bin(a[0]) === 'rm' && (a.includes('--no-preserve-root') || (recursive(a.slice(1)) && sysTarget(a.slice(1)))) },
  { id: 'chmod-root', why: 'changes owner or mode of a whole system folder', test: (a) => ['chmod', 'chown', 'chgrp'].includes(bin(a[0])) && recursive(a.slice(1)) && sysTarget(a.slice(1)) },
  { id: 'filesystem', why: 'makes, wipes or repartitions a disk', test: (a) => /^(mkfs(\..+)?|mke2fs|mkswap|wipefs|fdisk|sfdisk|cfdisk|parted|gdisk|sgdisk|blkdiscard|pvremove|vgremove|lvremove)$/.test(bin(a[0])) || (['zpool', 'zfs'].includes(bin(a[0])) && a[1] === 'destroy') },
  { id: 'dd-device', why: 'writes to a device', test: (a) => (bin(a[0]) === 'dd' && a.some((x) => /^of=\/dev\//.test(x))) || (bin(a[0]) === 'shred' && a.some((x) => x.startsWith('/dev/'))) },
  { id: 'power', why: 'reboots or stops the machine', liftable: true, test: (a) => /^(shutdown|reboot|poweroff|halt)$/.test(bin(a[0])) || (/^t?elinit$|^init$/.test(bin(a[0])) && /^[06]$/.test(a[1] ?? '')) || (bin(a[0]) === 'systemctl' && /^(reboot|poweroff|halt|kexec|emergency|rescue|soft-reboot)$/.test(a.find((x) => !x.startsWith('-') && x !== 'systemctl') ?? '')) },
  { id: 'access', why: 'changes how people and dop sign in (sshd, authorized_keys, sudoers, accounts)', test: (a) => /^(passwd|chpasswd|usermod|userdel|useradd|adduser|deluser|visudo|chage|gpasswd)$/.test(bin(a[0]))
      || (!READERS.has(bin(a[0])) && a.some((x) => /authorized_keys|sshd_config|\/etc\/ssh\/|sudoers|\/etc\/(passwd|shadow|group)\b/.test(x)))
      || (bin(a[0]) === 'systemctl' && a.some((x) => /^(stop|disable|mask|kill)$/.test(x)) && a.some((x) => /^sshd?(\.service|\.socket)?$/.test(x))) },
  { id: 'firewall-flush', why: 'flushes or closes the firewall (a lock-out)', test: (a) => (/^ip6?tables(-legacy|-nft)?$/.test(bin(a[0])) && a.some((x) => /^(-F|--flush|-X|--delete-chain|-P|--policy|-Z)$/.test(x)))
      || (bin(a[0]) === 'nft' && ((a.includes('flush') && a.includes('ruleset')) || a.includes('delete')))
      || (bin(a[0]) === 'ufw' && /^(disable|reset)$/.test(a[1] ?? '')) || (bin(a[0]) === 'firewall-cmd' && a.some((x) => x.startsWith('--panic'))) },
  { id: 'kill-init', why: 'kills init or every process', test: (a) => (/^(kill|pkill)$/.test(bin(a[0])) && a.slice(1).some((x) => x === '1' || x === '-1')) || bin(a[0]) === 'killall5' },
];

/** What may not be inside an argv element: shell syntax and control characters. */
// eslint-disable-next-line no-control-regex
const META = /[;&|<>`$(){}\\\n\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const PROGRAM = /^([A-Za-z0-9_.+-]+|\/[A-Za-z0-9_.+/-]+)$/;
const SIMPLE = /^[A-Za-z0-9@_.:+=~-]+$/;

export type SshClass =
  | { ok: false; tier: 'X'; reason: string; rule?: string }
  | { ok: true; tier: Exclude<Tier, 'X'>; reason: string; rule?: string; sudo: boolean; argv: string[] };

interface Ctx { paths: readonly string[] }

function placeholder(tok: string, arg: string, c: Ctx): boolean {
  switch (tok) {
    case '<unit>': case '<name>': return SIMPLE.test(arg) && !arg.startsWith('-') && arg.length <= 200;
    case '<n>': return /^\d{1,7}$/.test(arg);
    case '<since>': return /^-?[A-Za-z0-9 :._+-]{1,40}$/.test(arg);
    case '<path>': return pathAllowed(arg, c.paths);
    // df and findmnt show only how full a filesystem is, never a file's content: any absolute path will do
    case '<mount>': return /^\/[A-Za-z0-9._@+\/-]{0,1023}$/.test(arg) && !arg.split('/').some((x) => x === '..' || x === '.');
    default: return false;
  }
}

/** An absolute path, without `..` or `.` parts, under one of the allowed folders. */
export function pathAllowed(p: string, paths: readonly string[]): boolean {
  if (!p.startsWith('/') || p.length > 1024 || /[*?[\]]/.test(p)) return false;
  const parts = p.split('/').slice(1);
  if (parts.some((x) => x === '..' || x === '.')) return false;
  const clean = `/${parts.filter(Boolean).join('/')}`;
  // another process's view of the file system or its memory: /proc/1/root/etc/shadow is /etc/shadow
  if (/^\/proc\/[^/]+\/(root|cwd|fd|fdinfo|map_files|mem|environ|task)(\/|$)/.test(clean)) return false;
  return paths.some((root) => { const r = root.replace(/\/+$/, '') || '/'; return r === '/' || clean === r || clean.startsWith(`${r}/`); });
}

function tokenMatches(tok: string, arg: string, c: Ctx): boolean {
  if (tok === '*') return arg.length > 0;
  if (/^<[a-z]+>$/.test(tok)) return placeholder(tok, arg, c);
  // an option with a placeholder value: --max-depth=<n>
  const opt = /^([^<>*?()|]+=)(<[a-z]+>)$/.exec(tok);
  if (opt) return arg.startsWith(opt[1]!) && placeholder(opt[2]!, arg.slice(opt[1]!.length), c);
  return globMatch(tok, arg);
}

/** Whole-argv match of one pattern, with optional `[tok]` and `...` anywhere. */
export function sshMatch(pattern: string, argv: string[], c: Ctx = { paths: SSH_DEFAULT_PATHS }): boolean {
  const toks = pattern.trim().split(/\s+/).filter(Boolean);
  const go = (i: number, j: number): boolean => {
    if (i === toks.length) return j === argv.length;
    const t = toks[i]!;
    if (t === '...') { for (let k = j; k <= argv.length; k++) if (go(i + 1, k)) return true; return false; }
    const opt = /^\[(.+)\]$/.exec(t);
    if (opt) return (j < argv.length && tokenMatches(opt[1]!, argv[j]!, c) && go(i + 1, j + 1)) || go(i + 1, j);
    return j < argv.length && tokenMatches(t, argv[j]!, c) && go(i + 1, j + 1);
  };
  return toks.length > 0 && go(0, 0);
}

export interface SshRuleLists { R: readonly string[]; W0: readonly string[]; W1: readonly string[]; never: readonly string[]; sudo: readonly string[]; paths: readonly string[] }

/** The lists in force for a server: its own, and the built-in ones unless `defaults: false`. */
export function sshRules(spec: SshSpec | undefined): SshRuleLists {
  const own = spec?.rules ?? {};
  const d = spec?.defaults !== false;
  return {
    R: [...(d ? SSH_DEFAULT_R : []), ...(own.R ?? [])],
    W0: [...(d ? SSH_DEFAULT_W0 : []), ...(own.W0 ?? [])],
    W1: [...(d ? SSH_DEFAULT_W1 : []), ...(own.W1 ?? [])],
    never: own.never ?? [],
    sudo: spec?.sudo ?? SSH_DEFAULT_SUDO,
    paths: spec?.paths ?? SSH_DEFAULT_PATHS,
  };
}

const RANK: Record<Tier, number> = { R: 0, W0: 1, W1: 2, X: 3 };

/** The tier of one command on one host of an ssh server, before the environment and the Policy. */
export function classifySsh(spec: SshSpec | undefined, argvIn: string[], cap: Tier = 'W1'): SshClass {
  const no = (reason: string, rule?: string): SshClass => ({ ok: false, tier: 'X', reason, ...(rule ? { rule } : {}) });
  if (!Array.isArray(argvIn) || !argvIn.length || argvIn.some((a) => typeof a !== 'string')) return no('argv must be a non-empty list of strings');
  if (argvIn.length > 100 || argvIn.reduce((n, a) => n + a.length, 0) > 8000) return no('the command is too long');
  const bad = argvIn.find((a) => META.test(a));
  if (bad !== undefined) return no(`"${bad.slice(0, 60)}" has shell syntax or a control character: commands are argv, without pipes, redirections, ; && or $( ), one command at a time`);
  if (argvIn.some((a) => a === '')) return no('an empty argument');
  const lists = sshRules(spec);
  const c: Ctx = { paths: lists.paths };
  let argv = argvIn;
  let sudo = false;
  if (bin(argv[0]) === 'sudo') {
    const rest = argv.slice(1);
    while (rest[0] === '-n') rest.shift();
    if (!rest.length) return no('sudo without a command');
    if (rest[0]!.startsWith('-')) return no(`sudo ${rest[0]}: only "sudo -n <command>" is run`);
    if (!lists.sudo.some((p) => sshMatch(p, rest, c))) return no(`sudo is not allowed for "${rest.slice(0, 3).join(' ')}" on this server (spec.ssh.sudo)`);
    argv = rest;
    sudo = true;
  }
  if (!PROGRAM.test(argv[0]!)) return no(`"${argv[0]}" is not a program name`);
  const lifted = new Set<string>(spec?.lift ?? []);
  for (const n of SSH_NEVER) if (n.test(argv) && !(n.liftable && lifted.has(n.id))) return no(`never: ${n.why} (built-in rule ${n.id})`, n.id);
  const nv = lists.never.find((p) => matchesDeny(p, argv));
  if (nv) return no(`never: matches "${nv}" of this server`, nv);

  const hit = (list: readonly string[]) => list.find((p) => sshMatch(p, argv, c));
  let tier: Exclude<Tier, 'X'>;
  let rule: string | undefined;
  let reason: string;
  const w1 = hit(lists.W1);
  const w0 = w1 ? undefined : hit(lists.W0);
  const r = w1 || w0 ? undefined : hit(lists.R);
  if (w1) { tier = 'W1'; rule = w1; reason = `W1: matches "${w1}"`; }
  else if (w0) { tier = 'W0'; rule = w0; reason = `W0: matches "${w0}"`; }
  else if (r) { tier = 'R'; rule = r; reason = `R: matches "${r}"`; }
  else { tier = 'W1'; reason = 'W1: no rule matches it, so a person approves this exact command'; }
  // `/etc//shadow` is /etc/shadow: the check sees each argument with its slashes folded too
  const fold = (a: string) => (a.includes('/') ? a.replace(/\/{2,}/g, '/').replace(/(^|\/)\.\//g, '$1') : a);
  const secret = argv.slice(1).find((a) => SSH_SECRET_PATHS.some((g) => globMatch(g, a) || globMatch(g, fold(a)) || globMatch(g, fold(a).toLowerCase())));
  if (tier === 'R' && secret) { tier = 'W1'; reason = `W1: ${secret} may hold a secret, so a person approves reading it`; }
  // what root reads is never a plain read: a file's content under sudo is for a person (security review 0.1, H4)
  if (tier === 'R' && sudo && /^(cat|head|tail|grep|less|more|strings|od|xxd)$/.test(bin(argv[0]))) { tier = 'W1'; reason = 'W1: reading a file as root, so a person approves it'; }
  if (lifted.has('power') && tier !== 'W1' && SSH_NEVER.find((n) => n.id === 'power')!.test(argv)) { tier = 'W1'; reason = 'W1: power is lifted here, so a person approves it'; }
  if (RANK[tier] > RANK[cap]) return no(`this server runs commands up to ${cap}; this one is ${tier} (${reason})`, rule);
  return { ok: true, tier, reason: sudo ? `${reason}, with sudo -n` : reason, ...(rule ? { rule } : {}), sudo, argv: sudo ? ['sudo', '-n', ...argv] : argv };
}

/** The tier on a host: production makes W0 into W1 and W1 into four eyes. */
export function hostTier(t: Exclude<Tier, 'X'>, host: SshHost): { tier: Exclude<Tier, 'X'>; fourEyes: boolean; env: string | undefined } {
  const prod = host.production === true;
  return { tier: prod && t === 'W0' ? 'W1' : t, fourEyes: prod && t !== 'R', env: host.environment ?? (prod ? 'prod' : undefined) };
}

/** Quote argv for the remote shell: every element in single quotes, so nothing in it is shell syntax there. */
export function shellQuote(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9@%_+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

export interface SshCall { server: string; kind: 'ssh'; host: string; argv: string[] }

export interface SshDecideInput {
  policy: Policy['spec'];
  agent: Agent['spec'];
  servers: Record<string, ToolServer['spec']>;
  call: SshCall;
  isDenied?: (keys: string[]) => { key: string; reason: string } | undefined;
  denyKeys?: string[];
  spentUsd?: { task?: number; day?: number };
  /** USD a person added to this one task's budget (task-budget.ts): the task budget in force is usdPerTask + this. */
  extraUsdPerTask?: number;
  /** The agent's name, for the messages a person reads. */
  agentName?: string;
  /**
   * The two-person rule in force (two-person.ts): false = one person approves a production command too, after typing
   * the host name (`confirm`), not a second person. Unset: on.
   */
  twoPerson?: boolean;
  /** Has a person approved a command under this "ask once per task" permission rule in this task or conversation? */
  granted?: (rule: string) => boolean;
}

/**
 * The ssh ToolServers granted to this agent that list a host of this name. `ssh_run { host }` without a server goes to
 * the one server that covers the host; none or several is a refusal that says so (never a call to a server "").
 */
export function sshServersFor(agent: Agent['spec'], servers: Record<string, ToolServer['spec']>, host: string): string[] {
  return (agent.tools ?? []).map((t) => t.server)
    .filter((n, i, all) => all.indexOf(n) === i && servers[n]?.type === 'ssh' && (servers[n]!.ssh?.hosts ?? []).some((h) => h.name === host));
}

/** The deny key of one host with its pinned keys: a changed host key stops this, and pinning new keys clears it. */
export function sshHostKey(server: string, host: SshHost): string {
  const pins = [...(host.hostKeys ?? [])].sort().join('\n');
  let h = 0;
  for (let i = 0; i < pins.length; i++) h = (Math.imul(h, 31) + pins.charCodeAt(i)) | 0;
  return `ssh:${server}/${host.name}:${(h >>> 0).toString(16)}`;
}

export function decideSsh(i: SshDecideInput): Decision & { host?: string; user?: string; address?: string; production?: boolean; rule?: string } {
  const { call, agent, servers, policy } = i;
  const deny = (reason: string, extra: Partial<Decision> = {}) => ({ verdict: 'deny' as const, reason, server: call.server, ...extra });
  if (!call.server) {
    const who = i.agentName ? `agent ${i.agentName}` : 'this agent';
    if (!call.host) return deny('ssh_run needs a host');
    const covering = sshServersFor(agent, servers, call.host);
    if (covering.length === 1) return decideSsh({ ...i, call: { ...call, server: covering[0]! } });
    if (covering.length > 1) return deny(`host "${call.host}" is in more than one ssh tool server granted to ${who} (${covering.join(', ')}): name it as server/host`);
    return deny(`no ssh tool server granted to ${who} covers host "${call.host}"; grant one in Settings → Agents (W1)`);
  }
  const grant = agent.tools?.find((t) => t.server === call.server);
  if (!grant) return deny(`tool server "${call.server}" is not granted to this agent`);
  const server = servers[call.server];
  if (!server) return deny(`tool server "${call.server}" is not loaded`);
  if (server.type !== 'ssh') return deny(`"${call.server}" is a ${server.type} server, not ssh`);
  const entry = server.tools.find((t) => t.name === 'run');
  if (!entry || entry.tier === 'X') return deny(`${call.server} offers no run tool`);
  if (!grant.allow.some((a) => a === '*' || a === 'run' || globMatch(a, 'run'))) return deny(`tool "run" of ${call.server} is not in this agent's allow list`);
  const host = server.ssh?.hosts.find((h) => h.name === call.host);
  if (!host) return deny(`"${call.host}" is not a host of ${call.server} (${(server.ssh?.hosts ?? []).map((h) => h.name).join(', ')})`);
  if (!host.hostKeys?.length) return deny(`${call.host} has no pinned host key yet: a person adds it first (Settings → Tools → ${call.server} → Add host)`);
  const c = classifySsh(server.ssh, call.argv, entry.tier);
  const where = { host: host.name, user: host.user, address: host.address, production: host.production === true, ...(c.rule ? { rule: c.rule } : {}) };
  if (!c.ok) return { ...deny(c.reason, { tier: 'X', argv: call.argv }), ...where };
  const blocked = i.isDenied?.([...(i.denyKeys ?? []), sshHostKey(call.server, host), `ssh:${call.server}`]);
  if (blocked) return { ...deny(`blocked by deny entry "${blocked.key}": ${blocked.reason}`, { tool: 'run', tier: c.tier, argv: c.argv }), ...where };
  const b = policy.budgets;
  const perTask = b?.usdPerTask !== undefined ? Math.round((b.usdPerTask + (i.extraUsdPerTask ?? 0)) * 100) / 100 : undefined;
  if (perTask !== undefined && (i.spentUsd?.task ?? 0) >= perTask) return { ...deny(`task budget of $${perTask} is spent`), ...where };
  if (b?.usdPerDay !== undefined && (i.spentUsd?.day ?? 0) >= b.usdPerDay) return { ...deny(`daily budget of $${b.usdPerDay} is spent`), ...where };
  const ht = hostTier(c.tier, host);
  const twoPerson = i.twoPerson !== false;
  // permission rules of the Policy (permissions.ts): deny, ask, then allow; never over the checks above
  const perm = permissionFor(policy.permissions, server.ssh, host, call.argv);
  const permission = perm ? { id: perm.rule.id, effect: perm.effect, command: perm.rule.command } : undefined;
  if (perm?.effect === 'deny') return { ...deny(perm.why, { tool: 'run', tier: 'X', argv: c.argv }), ...where, permission };
  // a production host: with the two-person rule a second person approves; without it one person, who confirms the host by name (a button that names it, or the typed name)
  const prodNote = host.production && c.tier !== 'R'
    ? (twoPerson ? `; ${host.name} is production${c.tier === 'W0' ? ', so W0 is W1' : ''}: a second person approves (two-person rule on)` : `; ${host.name} is production${c.tier === 'W0' ? ', so W0 is W1' : ''}: one person approves and confirms ${host.name} by name (two-person rule off)`)
    : '';
  const prod = (d: Omit<Decision, 'server'>) => (d.verdict === 'ask' ? { fourEyes: twoPerson && ((d.fourEyes ?? false) || ht.fourEyes), ...(host.production && !twoPerson ? { confirm: host.name } : {}) } : {});
  const granted = perm?.effect === 'once' && !!i.granted?.(perm.rule.id);
  if (perm && (perm.effect === 'auto' || granted)) {
    const out = { server: call.server, tool: 'run', argv: c.argv, ...where, permission };
    // read-only: runs at once, also on production (as an R command does)
    if (perm.readOnly) return { verdict: 'allow', tier: 'R', reason: granted ? `${perm.why}; approved once in this task already` : perm.why, ...out };
    // a change: never by itself in dry-run, and never by itself on production (there it is asked once per task)
    const dry = (policy.autonomy ?? 'dry-run') === 'dry-run';
    if (!dry && granted) return { verdict: 'allow', tier: c.tier, reason: `${perm.why}; approved once in this task already`, ...out };
    if (!dry && !host.production) return { verdict: 'allow', tier: c.tier, reason: perm.why, ...out };
  }
  const tier = perm?.effect === 'ask' ? 'W1' : ht.tier;
  const d = decideTier(policy, tier, ht.env);
  // an allow rule that did not run it here says why, never "runs it at once" (the card of 2026-12-31 said that, and asked)
  const notNow = perm?.effect === 'auto' && !perm.readOnly
    ? `permission rule ${perm.rule.id} (${perm.rule.command}) allows this write, but ${(policy.autonomy ?? 'dry-run') === 'dry-run' ? 'never by itself in dry-run' : `never by itself on production (${host.name})`}: a person approves it`
    : undefined;
  const permNote = perm ? `; ${notNow ?? perm.why}` : '';
  return { ...d, ...prod(d), reason: `${c.reason}; ${d.reason}${prodNote}${permNote}`, server: call.server, tool: 'run', argv: c.argv, ...where, ...(permission ? { permission } : {}) };
}
