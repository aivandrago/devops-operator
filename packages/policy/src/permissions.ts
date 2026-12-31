/**
 * Permission rules (SPEC §5.10.17): a person's "always allow / always ask / never" for exact server commands, the way
 * Claude Code's /permissions works. They live in the Policy (`spec.permissions`), so adding, changing or removing one is
 * a Policy change: W1, a proposal a person approves.
 *
 * - A rule names a command (exact argv, a prefix, or a pattern with the ssh placeholders), where it holds (some hosts,
 *   the hosts of one environment, or every host of the workspace), optionally the account, and what happens:
 *   `deny` refuses, `ask` always asks, `allow` runs at once (`run: auto`) or asks once per task (`run: once`).
 * - Precedence: the built-in never rules and a server's never list first (no rule lifts them), then deny, then ask,
 *   then allow. A rule never makes sudo, a secret file or a shell construct pass: the argv checks stay in front.
 * - `run: auto` is for read-only commands. A command that changes something gets at most "ask once per task" from a
 *   rule, unless the rule says `writes: true` (the owner picked auto for writes explicitly).
 */
import { globMatch, type PermissionRule, type SshHost, type SshSpec } from '@devops-operator/resources';
import { splitCommand } from './argv.js';
import { classifySsh, sshMatch, sshRules, SSH_SECRET_PATHS } from './ssh.js';

/** What may not be in an exact or prefix rule's token: shell syntax, globs and placeholders are for patterns only. */
// eslint-disable-next-line no-control-regex
const LITERAL_BAD = /[;&|<>`$(){}\\\n\r\x00-\x1f\x7f]/;
/** The characters of a word or glob in a pattern; `|` `<` `>` `(` `)` only inside alternatives and placeholders. */
const WORD = /^[A-Za-z0-9@_.:+=~/,%*?-]*$/;
/** A pattern token: words, globs, alternatives `(a|b)`, placeholders `<path>`, `--opt=<n>`, optional `[tok]`, and `...`. */
function patternTokenOk(t: string): boolean {
  if (t === '...') return true;
  const inner = /^\[(.+)\]$/.exec(t)?.[1] ?? t;
  if (/^<[a-z]+>$/.test(inner)) return true;
  const rest = inner.replace(/^([^<>*?()|]+=)<[a-z]+>$/, '$1').replace(/\(([^()]*)\)/g, (_g, alts: string) => (alts.split('|').every((x) => x && WORD.test(x)) ? 'X' : '!'));
  return rest.length > 0 && WORD.test(rest);
}
const PLACEHOLDER = /<([a-z]+)>/g;
const KNOWN_PLACEHOLDERS = new Set(['unit', 'name', 'n', 'since', 'path', 'mount']);

export type PermissionMatch = NonNullable<PermissionRule['match']>;

/** The match mode of a rule: as written, else `prefix` for "cmd args *", else `pattern`. */
export function permissionMatch(r: Pick<PermissionRule, 'match' | 'command'>): PermissionMatch {
  if (r.match) return r.match;
  return /\s\*$/.test(r.command.trim()) && !/[<>[\]()|?]/.test(r.command) && !r.command.trim().slice(0, -1).includes('*') ? 'prefix' : 'pattern';
}

/** The literal tokens of an exact or prefix rule (a trailing `*` of a prefix dropped). */
function literalTokens(command: string, prefix: boolean): string[] {
  const c = command.trim();
  return splitCommand(prefix && /\s\*$/.test(c) ? c.replace(/\s\*$/, '') : c);
}

/** Problems with a rule as written (empty: it is fine). Checked before it is proposed and when the Policy is loaded. */
export function permissionProblems(r: PermissionRule): string[] {
  const out: string[] = [];
  const m = permissionMatch(r);
  const c = r.command.trim();
  if (!c) return ['the command is empty'];
  if (m === 'exact' || m === 'prefix') {
    let toks: string[] = [];
    try { toks = literalTokens(c, m === 'prefix'); } catch (e) { out.push((e as Error).message); }
    if (!toks.length && !out.length) out.push('the command is empty');
    const bad = toks.find((t) => LITERAL_BAD.test(t) || t === '');
    if (bad !== undefined) out.push(`"${bad}" has shell syntax: a rule names a plain command, without pipes, redirections, ; && or $( )`);
    if (m === 'exact' && toks.some((t) => /[*?]/.test(t))) out.push('an exact rule has no wildcards: use a prefix or a pattern');
  } else {
    const toks = c.split(/\s+/);
    const bad = toks.find((t) => !patternTokenOk(t));
    if (bad !== undefined) out.push(`"${bad}" is not a pattern token: words, *, (a|b), <path>, [optional] and ... only; no shell syntax`);
    for (const t of toks) for (const ph of t.matchAll(PLACEHOLDER)) if (!KNOWN_PLACEHOLDERS.has(ph[1]!)) out.push(`<${ph[1]}> is not a placeholder (use <unit> <name> <n> <since> <path> <mount>)`);
    if (toks[0] === '*' || toks[0] === '...' || /^[[(<]/.test(toks[0] ?? '')) out.push('a pattern starts with the program name');
  }
  const first = (m === 'pattern' ? c.split(/\s+/)[0] : (() => { try { return literalTokens(c, m === 'prefix')[0]; } catch { return undefined; } })()) ?? '';
  if (first === 'sudo') out.push('a rule never covers sudo: sudo stays as the server allows it (spec.ssh.sudo)');
  if (r.effect !== 'allow' && (r.run || r.writes)) out.push('run and writes are for allow rules only');
  if (r.hosts && r.env) out.push('name hosts or an environment, not both');
  if (r.expires !== undefined && !Number.isFinite(Date.parse(r.expires))) out.push(`expires "${r.expires}" is not a time (ISO, e.g. 2027-03-01T00:00:00Z)`);
  return out;
}

/** Does a rule's command cover this argv? */
export function permissionCovers(r: PermissionRule, argv: string[], paths?: readonly string[]): boolean {
  const m = permissionMatch(r);
  try {
    if (m === 'exact') { const t = literalTokens(r.command, false); return t.length === argv.length && t.every((x, i) => x === argv[i]); }
    if (m === 'prefix') { const t = literalTokens(r.command, true); return t.length > 0 && argv.length >= t.length && t.every((x, i) => x === argv[i]); }
  } catch { return false; }
  // a trailing "*" of a pattern means "and anything after", as people write it
  const pat = r.command.trim().replace(/\s\*$/, ' ...');
  return sshMatch(pat, argv, paths ? { paths } : undefined);
}

/** Is a host in the rule's scope: one of its hosts, a host of its environment, or (neither given) every host. */
export function permissionScoped(r: PermissionRule, host: Pick<SshHost, 'name' | 'user' | 'environment' | 'production'>): boolean {
  if (r.user && r.user !== host.user) return false;
  if (r.hosts?.length) return r.hosts.includes(host.name);
  if (r.env) return (host.environment ?? (host.production ? 'prod' : undefined)) === r.env;
  return true;
}

const bin = (a: string | undefined) => (a ?? '').split('/').pop() ?? '';
const firstWord = (args: string[]) => args.find((x) => !x.startsWith('-'));
/** Programs that only show something, and the arguments that keep them so. */
const READ_ONLY: Record<string, (args: string[]) => boolean> = {
  df: () => true, du: (a) => !a.some((x) => x.startsWith('--files0-from')), free: () => true, uptime: () => true, nproc: () => true, lscpu: () => true,
  lsblk: () => true, findmnt: () => true, w: () => true, who: () => true, whoami: () => true, id: () => true, uname: () => true,
  ls: () => true, stat: () => true, wc: () => true, cat: () => true, head: () => true, tail: (a) => !a.some((x) => /^-[a-zA-Z]*f|^--follow/.test(x)), grep: () => true,
  ps: () => true, vmstat: () => true, iostat: () => true, ss: (a) => !a.some((x) => /^-[a-zA-Z]*K|^--kill/.test(x)), getent: () => true,
  hostname: (a) => a.every((x) => x.startsWith('-') && !/^(-F|--file|-b|--boot)$/.test(x)),
  date: (a) => !a.some((x) => /^(-s|--set)/.test(x) || (!x.startsWith('-') && !x.startsWith('+'))),
  top: (a) => a.includes('-b'),
  ip: (a) => !a.some((x) => /^(add|del|delete|change|replace|set|flush|append|prepend|exec)$/.test(x)),
  journalctl: (a) => !a.some((x) => /^--(vacuum|rotate|flush|setup-keys|relinquish|sync|update-catalog)/.test(x)),
  systemctl: (a) => /^(status|is-active|is-enabled|is-failed|list-units|list-timers|list-unit-files|list-sockets)$/.test(firstWord(a) ?? '') || (a.includes('--failed') && !firstWord(a)),
  docker: (a) => { const w = a.filter((x) => !x.startsWith('-')); return /^(ps|images|version|info|logs)$/.test(w[0] ?? '') || (w[0] === 'system' && w[1] === 'df') || (w[0] === 'stats' && a.includes('--no-stream')) || (w[0] === 'compose' && /^(ps|logs)$/.test(w[1] ?? '')); },
  crictl: (a) => /^(images|img|ps|pods|stats|statsp|version|info|imagefsinfo)$/.test(firstWord(a) ?? ''),
  kubectl: (a) => /^(get|describe|top|version|api-resources|events|logs)$/.test(firstWord(a) ?? ''),
};

/** The first argument that names a file whose content may be a secret, if one does. */
export function secretArgument(argv: string[]): string | undefined {
  const fold = (a: string) => (a.includes('/') ? a.replace(/\/{2,}/g, '/').replace(/(^|\/)\.\//g, '$1') : a);
  return argv.slice(1).find((a) => SSH_SECRET_PATHS.some((g) => globMatch(g, a) || globMatch(g, fold(a)) || globMatch(g, fold(a).toLowerCase())));
}

/**
 * Does this command only show something (no change, no secret, no sudo)? The built-in and the server's W0/W1 lists
 * decide first: a command one of them names is a change, whatever its program.
 */
export function sshReadOnly(spec: SshSpec | undefined, argv: string[]): { readOnly: boolean; why: string } {
  const c = classifySsh(spec, argv);
  if (!c.ok) return { readOnly: false, why: c.reason };
  if (c.sudo) return { readOnly: false, why: 'it runs with sudo' };
  const secret = secretArgument(argv);
  if (secret) return { readOnly: false, why: `${secret} may hold a secret` };
  if (c.tier === 'R') return { readOnly: true, why: c.reason };
  if (c.rule) return { readOnly: false, why: `${c.tier}: it matches "${c.rule}", a change` };
  const lists = sshRules(spec);
  if ([...lists.W0, ...lists.W1].some((p) => sshMatch(p, argv, { paths: lists.paths }))) return { readOnly: false, why: 'a change' };
  const test = READ_ONLY[bin(argv[0])];
  return test && test(argv.slice(1)) ? { readOnly: true, why: `${bin(argv[0])} only shows something` } : { readOnly: false, why: `dop does not know ${bin(argv[0])} ${firstWord(argv.slice(1)) ?? ''} as read-only`.trim() };
}

/**
 * Commands a task allowance never covers (core task-allowance.ts): each one asks a person, whatever was allowed in the
 * task. They remove or stop something, or read what may be a secret (a secret path, Kubernetes secrets, a file as root).
 */
export const SSH_ALWAYS_ASK: readonly string[] = [
  'rm ...', 'truncate ...', 'shred ...', 'kill ...', 'pkill ...', 'killall ...', 'docker (rm|kill|rmi) ...', 'docker (system|image|container|volume|network|builder) prune ...',
  'docker (volume|network) rm ...', 'docker compose down ...', 'docker compose rm ...', 'apt-get (remove|purge|autoremove|dist-upgrade) ...', 'apt (remove|purge|autoremove) ...',
  'systemctl (stop|disable|mask|kill|isolate) ...', 'find ... -delete ...', 'find ... -exec* ...', 'find ... -ok* ...', 'find ... -fprint* ...', 'find ... -fls ...',
  'journalctl ... --vacuum-* ...', 'journalctl ... --rotate ...', 'journalctl ... --setup-keys ...', 'ss ... -*K* ...', 'ss ... --kill ...',
  'ip ... (add|del|delete|change|replace|set|flush) ...', 'kubectl (delete|drain|cordon|taint|replace|patch|scale|apply|edit) ...',
  'kubectl get ... (secret|Secret|SECRET|secrets|Secrets)* ...', 'kubectl describe ... (secret|Secret|SECRET|secrets|Secrets)* ...',
  'crontab ...', 'iptables ...', 'ip6tables ...', 'nft ...', 'ufw ...', 'mv ...', 'cp ...', 'tee ...', 'dd ...', 'chmod ...', 'chown ...',
];

/** Why a task allowance does not cover this command (it always asks), or undefined when it may. */
export function sshAlwaysAsk(spec: SshSpec | undefined, argvIn: string[]): string | undefined {
  let argv = argvIn;
  let sudo = false;
  if (bin(argv[0]) === 'sudo') { argv = argv.slice(1); while (argv[0] === '-n') argv = argv.slice(1); sudo = true; }
  if (!argv.length) return 'no command';
  const secret = secretArgument(argv);
  if (secret) return `${secret} may hold a secret`;
  if (sudo && /^(cat|head|tail|grep|less|more|strings|od|xxd)$/.test(bin(argv[0]))) return 'it reads a file as root';
  const paths = sshRules(spec).paths;
  const p = SSH_ALWAYS_ASK.find((x) => sshMatch(x, argv, { paths }));
  if (p) return `it matches "${p}": it removes, stops or changes access, or reads secrets`;
  if ((spec?.lift ?? []).includes('power') && /^(shutdown|reboot|poweroff|halt)$/.test(bin(argv[0]))) return 'it reboots or stops the machine';
  return undefined;
}

export interface PermissionHit {
  rule: PermissionRule;
  /** What the rule does for this command. `once`: ask once per task; a write under `run: auto` without `writes` is `once`. */
  effect: 'deny' | 'ask' | 'auto' | 'once';
  readOnly: boolean;
  why: string;
}

/** The rule that decides this command on this host, by precedence (deny, ask, allow), or undefined when none covers it. */
/** True when the rule has an expiry time and it has passed (an expiry that does not parse counts as passed). */
export function permissionExpired(r: Pick<PermissionRule, 'expires'>, now = Date.now()): boolean {
  if (!r.expires) return false;
  const t = Date.parse(r.expires);
  return !Number.isFinite(t) || t <= now;
}

export function permissionFor(rules: readonly PermissionRule[] | undefined, spec: SshSpec | undefined, host: SshHost, argv: string[], now = Date.now()): PermissionHit | undefined {
  if (!rules?.length) return undefined;
  const paths = sshRules(spec).paths;
  const covering = rules.filter((r) => !permissionExpired(r, now) && !permissionProblems(r).length && permissionScoped(r, host) && permissionCovers(r, argv, paths));
  const pick = (e: PermissionRule['effect']) => covering.find((r) => r.effect === e);
  const deny = pick('deny');
  const ro = () => sshReadOnly(spec, argv);
  if (deny) return { rule: deny, effect: 'deny', readOnly: ro().readOnly, why: `never: permission rule ${deny.id} (${deny.command})` };
  const ask = pick('ask');
  if (ask) return { rule: ask, effect: 'ask', readOnly: ro().readOnly, why: `permission rule ${ask.id} (${ask.command}) always asks` };
  const allow = pick('allow');
  if (!allow) return undefined;
  const r = ro();
  const run = allow.run ?? 'once';
  if (run === 'auto' && (r.readOnly || allow.writes === true)) {
    return { rule: allow, effect: 'auto', readOnly: r.readOnly, why: `permission rule ${allow.id} (${allow.command}) runs it at once${r.readOnly ? ': it only shows something' : ': the owner allowed this write'}` };
  }
  return { rule: allow, effect: 'once', readOnly: r.readOnly, why: `permission rule ${allow.id} (${allow.command}): a person approves it once per task${run === 'auto' ? ` (not at once: ${r.why})` : ''}` };
}

/**
 * The starter rule set (SPEC §5.10.17): read-only diagnostics that run at once on every host, with strict arguments,
 * and a deny list for destructive commands. Shipped as a proposal only: a person approves it.
 */
export const STARTER_PERMISSIONS: readonly PermissionRule[] = [
  { id: 'df', effect: 'allow', run: 'auto', command: 'df [(-h|-hT|-i|-k|-m|-x|-hx)] [<mount>] ...', note: 'how full the filesystems are' },
  { id: 'du-depth', effect: 'allow', run: 'auto', command: 'du (-xh|-hx|-x|-xsh|-shx) --max-depth=<n> <mount> ...', note: 'folder sizes on one filesystem, with a depth: never the whole tree without -x' },
  { id: 'du-sh', effect: 'allow', run: 'auto', command: 'du (-xsh|-shx|-sxh) <mount> ...', note: 'the size of folders on one filesystem' },
  { id: 'free', effect: 'allow', run: 'auto', command: 'free [(-h|-m|-g|-k|-b)]', note: 'memory' },
  { id: 'uptime', effect: 'allow', run: 'auto', command: 'uptime [(-s|-p)]', note: 'load and boot time' },
  { id: 'ls-la', effect: 'allow', run: 'auto', command: 'ls (-la|-lah|-al|-alh|-l|-lh|-ltr|-lart) <mount> [<mount>]', note: 'one folder, never recursive' },
  { id: 'journal-disk', effect: 'allow', run: 'auto', command: 'journalctl --disk-usage', note: 'how much space the journal takes' },
  { id: 'docker-df', effect: 'allow', run: 'auto', command: 'docker system df [-v]', note: 'what Docker keeps on disk' },
  { id: 'crictl-images', effect: 'allow', run: 'auto', command: 'crictl (images|img) [(-v|--digests|-q)]', note: 'container images (read)' },
  { id: 'systemctl-status', effect: 'allow', run: 'auto', command: 'systemctl status <unit> [--no-pager]', note: 'one unit' },
  { id: 'kubectl-get', effect: 'allow', run: 'auto', command: 'kubectl get <name> [<name>] [(-A|--all-namespaces|-n|--namespace)] [<name>]', note: 'read objects (never secrets, never -o)' },
  { id: 'kubectl-describe', effect: 'allow', run: 'auto', command: 'kubectl describe <name> [<name>] [(-n|--namespace)] [<name>]', note: 'read one object (never secrets)' },
  { id: 'never-rm-rf', effect: 'deny', command: 'rm -(rf|fr|Rf|fR|r|R) ...', note: 'recursive delete' },
  { id: 'never-dd', effect: 'deny', command: 'dd ...', note: 'raw disk writes' },
  { id: 'never-mkfs', effect: 'deny', command: 'mkfs* ...', note: 'makes a filesystem' },
  { id: 'never-prune-all', effect: 'deny', command: 'docker system prune ...', note: 'removes every unused image, container and volume' },
  { id: 'never-kubectl-delete', effect: 'deny', command: 'kubectl delete ...', note: 'deletes objects' },
  { id: 'never-truncate', effect: 'deny', command: 'truncate ...', note: 'empties files' },
];
