/**
 * "Run check" on a server (owner 2026-12-26): a person reads a host's disk, inodes, memory, load and uptime over the
 * SSH dop already has, now, with nothing new to run commands with.
 *
 * - Only a fixed small set of read-only commands (CHECK_COMMANDS), and of those only the ones a permission rule of the
 *   Policy runs at once on that host (`allow` with `run: auto`, SPEC §5.10.17), decided by the same policy code as an
 *   agent's ssh_run (the built-in never rules, sudo, secret files, a stopped host key, the kill switch stay in front).
 *   A command the rules would ask for, or do not name, is not run and nothing is asked: the check never waits for an
 *   approval. With no host of an ssh tool server, or no rule that auto-allows a command, there is no check.
 * - Each command runs as runSshCommand runs every ssh read: the key for that command only, output redacted and cut,
 *   an `ssh.ran` audit row as the person who pressed the button. One `server.check` row then keeps who, the commands,
 *   their exit codes and what was read of them (small): the newest one is the host's last check.
 * - One check a host a minute (a token bucket in the state store); a person only (the API checks).
 */
import { decideSsh, type Decision } from '@devops-operator/policy';
import type { Agent, Policy, ToolServer } from '@devops-operator/resources';
import type { AuditRow, StateStore } from '@devops-operator/state';
import { hostKey } from './fleet.js';
import type { Redactor } from './redact.js';
import { runSshCommand, type SshRunner } from './ssh-tools.js';

/** The commands of a check, in order. `optional`: not having it (no rule, not installed) is no reason against the check. */
export const CHECK_COMMANDS: readonly { id: 'uptime' | 'memory' | 'disk' | 'inodes' | 'docker'; argv: readonly string[]; optional?: true }[] = [
  { id: 'uptime', argv: ['uptime'] },
  { id: 'memory', argv: ['free', '-m'] },
  { id: 'disk', argv: ['df', '-hT'] },
  { id: 'inodes', argv: ['df', '-i'] },
  { id: 'docker', argv: ['docker', 'system', 'df'], optional: true },
];
export const CHECK_EVERY_MS = 60_000;
const KEEP_MS = 90 * 86_400_000;

export type CheckRefusal = 'no-ssh' | 'no-rules' | 'stopped';
export interface CheckCommandPlan { id: string; argv: string[]; run: boolean; why: string; rule?: string }
export interface CheckPlan {
  can: boolean;
  /** Why there is no check, for the button's title. */
  why?: string;
  reason?: CheckRefusal;
  /** The ssh tool server and its host the check would run on. */
  server?: string;
  host?: string;
  commands: CheckCommandPlan[];
}

/** The hosts of the ssh tool servers that are this server: by name or address, as Fleet compares hosts. */
export function checkHostsOf(servers: Record<string, ToolServer['spec']>, names: readonly string[]): { server: string; host: string }[] {
  const keys = new Set(names.map(hostKey).filter(Boolean));
  return Object.entries(servers).flatMap(([server, s]) => (s.type === 'ssh' ? s.ssh?.hosts ?? [] : [])
    .filter((h) => keys.has(hostKey(h.name)) || keys.has(hostKey(h.address))).map((h) => ({ server, host: h.name })));
}

/** What a check would run on this host now, and why not, without running anything. */
export function checkPlan(i: {
  policy: Policy['spec'] | undefined; servers: Record<string, ToolServer['spec']>; names: readonly string[];
  isDenied?: (keys: string[]) => { key: string; reason: string } | undefined; workspace: string;
}): CheckPlan & { decisions: Map<string, Decision> } {
  const decisions = new Map<string, Decision>();
  const at = checkHostsOf(i.servers, i.names)[0];
  if (!at) return { can: false, reason: 'no-ssh', why: 'no SSH access to this server: no ssh tool server lists it (Connections → SSH)', commands: [], decisions };
  const spec = i.servers[at.server]!;
  const host = spec.ssh!.hosts.find((h) => h.name === at.host)!;
  const where = { server: at.server, host: at.host };
  if (!host.hostKeys?.length) return { can: false, reason: 'no-ssh', why: `no SSH access to this server yet: the host key of ${host.name} is not pinned (Connections → SSH → ${at.server} → Add host)`, ...where, commands: [], decisions };
  if (!i.policy) return { can: false, reason: 'no-rules', why: 'the rules don\'t let dop run read-only checks here: this workspace has no Policy (Settings → Access → Rules & approvals)', ...where, commands: [], decisions };
  // the check is a person's, not an agent's: the one grant it needs is this server's run tool, and nothing more
  const agent = { tools: [{ server: at.server, allow: ['run'] }] } as unknown as Agent['spec'];
  let stopped: string | undefined;
  const commands = CHECK_COMMANDS.map((c) => {
    const d = decideSsh({ policy: i.policy!, agent, servers: i.servers, call: { server: at.server, kind: 'ssh', host: at.host, argv: [...c.argv] }, denyKeys: [`workspace:${i.workspace}`], ...(i.isDenied ? { isDenied: i.isDenied } : {}) });
    if (d.verdict === 'deny' && /^blocked by deny entry/.test(d.reason)) stopped ??= d.reason;
    // only what a rule runs at once and that only shows something: never an ask, never a write
    const run = d.verdict === 'allow' && d.permission?.effect === 'auto' && d.tier === 'R';
    if (run) decisions.set(c.id, d);
    const why = run ? `permission rule ${d.permission!.id} runs it at once` : d.permission?.effect === 'deny' ? d.reason : d.verdict === 'deny' ? d.reason : d.permission ? `rule ${d.permission.id} does not run it at once` : 'no rule runs it at once';
    return { id: c.id, argv: [...c.argv], run, why, ...(d.permission ? { rule: d.permission.id } : {}) };
  });
  if (stopped) return { can: false, reason: 'stopped', why: stopped, ...where, commands, decisions };
  if (!commands.some((c) => c.run && !CHECK_COMMANDS.find((x) => x.id === c.id)!.optional)) {
    return { can: false, reason: 'no-rules', why: 'the rules don\'t let dop run read-only checks here: no rule runs uptime, free -m or df at once on this host (Settings → Access → Rules & approvals)', ...where, commands, decisions };
  }
  return { can: true, ...where, commands, decisions };
}

// ---------------------------------------------------------------- what the commands print, read
export interface CheckDisk { fs: string; type: string; size: string; used: string; avail: string; pct: number | null; mount: string }
export interface CheckInodes { fs: string; inodes: number | null; used: number | null; pct: number | null; mount: string }
export interface CheckMemory { totalMb: number; usedMb: number | null; availableMb: number | null; swapTotalMb: number | null; swapUsedMb: number | null }
export interface CheckUptime { text: string; up: string | null; users: number | null; load: [number, number, number] | null }
export interface CheckDocker { type: string; total: string; active: string; size: string; reclaimable: string }
export interface ServerCheck {
  at: number; by: string; server: string; host: string;
  commands: { argv: string[]; code: number | null; ms?: number }[];
  /** What a command did not run for, or could not be read: "docker system df: no rule runs it at once". */
  notes: string[];
  uptime: CheckUptime | null; memory: CheckMemory | null; disks: CheckDisk[]; inodes: CheckInodes[]; docker: CheckDocker[] | null;
}

/** Filesystems that hold no data of their own: not listed. */
const PSEUDO = /^(tmpfs|devtmpfs|squashfs|overlay|efivarfs|ramfs|nsfs|proc|sysfs|cgroup2?|autofs|devpts|mqueue|tracefs|debugfs|securityfs|pstore|bpf|fusectl|configfs|hugetlbfs|shm)$/;
const pctOf = (s: string | undefined) => { const m = /^(\d{1,3})%$/.exec(s ?? ''); return m ? Number(m[1]) : null; };
const num = (s: string | undefined) => (s !== undefined && /^\d+$/.test(s) ? Number(s) : null);

/** df output as rows of fields: a long device name wraps to the next line without -P; the mount may have spaces. */
function dfRows(out: string, fields: number): string[][] {
  const lines = out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
  const rows: string[][] = [];
  let acc: string[] = [];
  for (const l of lines) {
    acc.push(...l.split(/\s+/));
    if (acc.length >= fields) { rows.push([...acc.slice(0, fields - 1), acc.slice(fields - 1).join(' ')]); acc = []; }
  }
  return rows.slice(0, 200);
}
export function parseDf(out: string): CheckDisk[] {
  return dfRows(out, 7).filter((r) => !PSEUDO.test(r[1]!) && r[5] !== '-').map(([fs, type, size, used, avail, pct, mount]) => ({ fs: fs!, type: type!, size: size!, used: used!, avail: avail!, pct: pctOf(pct), mount: mount! })).slice(0, 40);
}
export function parseDfInodes(out: string): CheckInodes[] {
  return dfRows(out, 6).filter((r) => !PSEUDO.test(r[0]!)).map(([fs, inodes, used, , pct, mount]) => ({ fs: fs!, inodes: num(inodes), used: num(used), pct: pctOf(pct), mount: mount! })).slice(0, 80);
}
export function parseFree(out: string): CheckMemory | null {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  const head = (lines[0] ?? '').split(/\s+/);
  const row = (name: RegExp) => { const l = lines.find((x) => name.test(x)); return l ? l.split(/\s+/).slice(1).map(Number) : undefined; };
  const mem = row(/^Mem:/);
  if (!mem || !Number.isFinite(mem[0])) return null;
  const col = (k: string) => { const i = head.indexOf(k); return i >= 0 && Number.isFinite(mem[i]) ? mem[i]! : null; };
  const swap = row(/^Swap:/);
  return { totalMb: mem[0]!, usedMb: col('used'), availableMb: col('available') ?? col('free'), swapTotalMb: swap && Number.isFinite(swap[0]) ? swap[0]! : null, swapUsedMb: swap && Number.isFinite(swap[1]) ? swap[1]! : null };
}
export function parseUptime(out: string): CheckUptime | null {
  const text = out.trim().split('\n')[0]?.trim() ?? '';
  if (!text) return null;
  const l = /load averages?:\s*([\d.]+),?\s+([\d.]+),?\s+([\d.]+)/.exec(text);
  const users = /(\d+)\s+users?/.exec(text);
  const up = /\bup\s+(.+?),\s+(?:\d+\s+users?|load average)/.exec(text);
  return { text: text.slice(0, 200), up: up ? up[1]!.replace(/,\s*$/, '') : null, users: users ? Number(users[1]) : null, load: l ? [Number(l[1]), Number(l[2]), Number(l[3])] : null };
}
export function parseDockerDf(out: string): CheckDocker[] {
  return out.split('\n').slice(1).map((l) => /^(\S.*?)\s{2,}(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(l)).filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ type: m[1]!, total: m[2]!, active: m[3]!, size: m[4]!, reclaimable: m[5]! })).slice(0, 10);
}

// ---------------------------------------------------------------- running it
export interface CheckDeps {
  servers: Record<string, ToolServer['spec']>;
  runner: SshRunner;
  key: (credential: string, usedFor: string) => string | Promise<string>;
  redact: Redactor;
  store: StateStore;
  workspace: string;
  /** The person who pressed Run check. */
  actor: string;
  now: () => number;
}

export class CheckError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** When each host's last check started, in this process: one check a host a minute, also while one still runs. */
const startedBy = new WeakMap<StateStore, Map<string, number>>();

/** Run the commands a plan allows, one after another; read them; keep the result. Throws CheckError when it may not run now. */
export async function runServerCheck(d: CheckDeps, plan: ReturnType<typeof checkPlan>): Promise<ServerCheck> {
  if (!plan.can || !plan.server || !plan.host) throw new CheckError(409, plan.why ?? 'no check on this server');
  const { server, host } = plan;
  const k = `${d.workspace}/${server}/${host}`;
  const started = startedBy.get(d.store) ?? new Map<string, number>();
  startedBy.set(d.store, started);
  const prev = Math.max(started.get(k) ?? 0, lastCheck(d.store, d.workspace, server, host, d.now())?.at ?? 0);
  if (prev && d.now() - prev < CHECK_EVERY_MS) throw new CheckError(429, `one check a minute on ${host}: again in ${Math.max(1, Math.ceil((prev + CHECK_EVERY_MS - d.now()) / 1000))} s`);
  started.set(k, d.now());
  if (started.size > 5000) started.delete(started.keys().next().value!);
  const at = d.now();
  // a scope of its own: the check counts against no task's or conversation's command limit, and none against it
  const deps = { servers: d.servers, runner: d.runner, key: d.key, redact: d.redact, store: d.store, workspace: d.workspace, actor: d.actor, usedFor: `check:${server}/${host}:${at}` };
  const out: ServerCheck = { at, by: d.actor, server, host, commands: [], notes: [], uptime: null, memory: null, disks: [], inodes: [], docker: null };
  for (const c of plan.commands) {
    const dec = plan.decisions.get(c.id);
    if (!c.run || !dec) { out.notes.push(`${c.argv.join(' ')}: not run, ${c.why}`); continue; }
    const t0 = d.now();
    const r = await runSshCommand(deps, server, dec, `Run check by ${d.actor}`);
    out.commands.push({ argv: c.argv, code: r.code, ms: d.now() - t0 });
    if (r.code !== 0) {
      if (c.id === 'docker') out.notes.push(r.code === 127 ? 'docker: not installed' : `docker system df: exit ${r.code ?? 'none'}`);
      else out.notes.push(`${c.argv.join(' ')}: exit ${r.code ?? 'none'}${r.code === null ? ` (${r.text.split('\n').pop()?.slice(0, 160) ?? ''})` : ''}`);
      if (r.code === null || /STOPPED/.test(r.text)) break;
      continue;
    }
    const s = r.out ?? '';
    if (c.id === 'uptime') out.uptime = parseUptime(s);
    else if (c.id === 'memory') out.memory = parseFree(s);
    else if (c.id === 'disk') out.disks = parseDf(s);
    else if (c.id === 'inodes') out.inodes = parseDfInodes(s);
    else if (c.id === 'docker') out.docker = parseDockerDf(s);
  }
  // inodes only of the filesystems the disk list has (df -i lists the pseudo ones of every type)
  if (out.disks.length) { const m = new Set(out.disks.map((x) => x.mount)); out.inodes = out.inodes.filter((x) => m.has(x.mount)); }
  d.store.audit({ actor: d.actor, kind: 'server.check', data: { workspace: d.workspace, ...out } });
  return out;
}

/** The newest check of a host (from the audit, the last 90 days), or undefined. */
export function lastCheck(store: StateStore, workspace: string, server: string, host: string, now = Date.now()): ServerCheck | undefined {
  const rows: AuditRow[] = store.auditOf(['server.check'], { sinceMs: now - KEEP_MS });
  for (let i = rows.length - 1; i >= 0; i--) {
    const x = rows[i]!.data as Record<string, unknown>;
    if (x.workspace === workspace && x.server === server && x.host === host) { const { workspace: _w, ...rest } = x; return rest as unknown as ServerCheck; }
  }
  return undefined;
}
