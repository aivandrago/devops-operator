/**
 * Permission rules for server commands (SPEC §5.10.17), the core side: who approved what once, how often a rule was
 * used, a rule made from an approval card ("Allow always…"), the Policy with rules added or removed (always a
 * proposal: a Policy change is W1), and "what would happen to this command" for Settings → Permissions.
 * The matching itself is the policy engine's (policy/permissions.ts).
 */
import { decide, permissionCovers, permissionExpired, permissionMatch, permissionProblems, splitCommand, sshReadOnly, STARTER_PERMISSIONS, type Decision } from '@devops-operator/policy';
import type { Agent, PermissionRule, Policy, SshSpec, ToolServer } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { sameWorkspace } from './profile-rename.js';

/** An "ask once per task" approval counts this long at most (a task or conversation rarely lasts longer). */
export const GRANT_MS = 7 * 24 * 3_600_000;

/** The scope a grant holds for: the task, else the conversation. */
export const grantScope = (task: string | undefined, chat: string | undefined): string => (task ? `task:${task}` : `chat:${chat ?? ''}`);

/** Has a person approved a command under rule `rule` in this task or conversation (`scope`) already? */
export function permissionGranted(store: StateStore, workspace: string, rule: string, scope: string): boolean {
  return store.auditOf(['permission.granted'], { sinceMs: Date.now() - GRANT_MS })
    .some((r) => { const d = r.data as { workspace?: string; rule?: string; scope?: string }; return d.rule === rule && d.scope === scope && sameWorkspace(workspace, d.workspace); });
}

/** Uses of each rule: commands that ran under it, and when the last one did. */
export function permissionHits(store: StateStore, workspace: string): Map<string, { hits: number; last: number }> {
  const out = new Map<string, { hits: number; last: number }>();
  for (const r of store.auditOf(['ssh.ran'])) {
    const d = r.data as { workspace?: string; permission?: string };
    if (!d.permission || !sameWorkspace(workspace, d.workspace)) continue;
    const x = out.get(d.permission) ?? { hits: 0, last: 0 };
    x.hits++;
    x.last = Math.max(x.last, r.at);
    out.set(d.permission, x);
  }
  return out;
}

export class PermissionError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** A rule id from its command: `du-xh`, `journalctl-disk-usage`; unique among `taken`. */
export function ruleId(command: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = command.toLowerCase().replace(/<[a-z]+>|\.\.\.|\*/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'rule';
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) { const id = `${base.slice(0, 36)}-${i}`; if (!used.has(id)) return id; }
}

/** The first words of a command for "commands starting with": the program and its options or sub-commands, before a value. */
export function prefixOf(argv: string[]): string[] {
  const out: string[] = [];
  for (const a of argv) {
    if (out.length >= 3 || /[=/]/.test(a) || /^\d/.test(a) || !/^-{0,2}[A-Za-z][A-Za-z0-9-]*$/.test(a)) break;
    out.push(a);
  }
  if (out.length === argv.length && out.length > 1) out.pop();
  return out.length ? out : argv.slice(0, 1);
}

/** What "Allow always…" offers for a card: the command, a prefix, the host, its environment, the account, read-only or not. */
export interface AllowOptions { exact: string; prefix: string; host: string; env: string | null; user: string; readOnly: boolean; why: string }

const q = (a: string) => (/^[A-Za-z0-9@%_+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
export function allowOptions(spec: SshSpec | undefined, card: { argv: string[]; host: string; env: string | null; user: string }): AllowOptions {
  const ro = sshReadOnly(spec, card.argv);
  return { exact: card.argv.map(q).join(' '), prefix: `${prefixOf(card.argv).map(q).join(' ')} *`, host: card.host, env: card.env, user: card.user, readOnly: ro.readOnly, why: ro.why };
}

/** A choice made in "Allow always…" on a card. */
export interface AllowChoice {
  match: 'exact' | 'prefix';
  scope: 'host' | 'env' | 'all';
  run: 'auto' | 'once';
  /** auto for a command that changes something: only when the person picked it explicitly. */
  writes?: boolean;
  /** Only when dop signs in as the card's account (default true). */
  sameUser?: boolean;
  /** Not in force after this many days (unset: never expires). */
  expiresDays?: number;
}

const DAY = 86_400_000;
/** The expiry a rule gets from "expires in N days" (30 or 90; anything else: never). */
export function expiryFrom(days: unknown, now: number): string | undefined {
  return days === 30 || days === 90 ? new Date(now + (days as number) * DAY).toISOString() : undefined;
}

/** The rule "Allow always…" makes of a card. Refuses auto for a change unless `writes` was picked. */
export function ruleFromCard(spec: SshSpec | undefined, card: { argv: string[]; host: string; env: string | null; user: string }, c: AllowChoice, by: string, taken: Iterable<string>, now = new Date()): PermissionRule {
  const o = allowOptions(spec, card);
  if (c.match !== 'exact' && c.match !== 'prefix') throw new PermissionError(400, 'match is exact or prefix');
  if (!['host', 'env', 'all'].includes(c.scope)) throw new PermissionError(400, 'scope is host, env or all');
  if (c.run !== 'auto' && c.run !== 'once') throw new PermissionError(400, 'run is auto or once');
  if (c.scope === 'env' && !o.env) throw new PermissionError(400, `${card.host} has no environment: pick this host or all hosts`);
  if (c.run === 'auto' && !o.readOnly && c.writes !== true) throw new PermissionError(400, `${o.exact} changes something (${o.why}): it can be asked once per task, or run at once only when you pick "also writes" explicitly`);
  const command = c.match === 'exact' ? o.exact : o.prefix;
  const rule: PermissionRule = {
    id: ruleId(command, taken), effect: 'allow', command, match: c.match, run: c.run,
    ...(c.scope === 'host' ? { hosts: [card.host] } : c.scope === 'env' ? { env: o.env! } : {}),
    ...(c.sameUser !== false ? { user: card.user } : {}),
    ...(c.run === 'auto' && !o.readOnly ? { writes: true } : {}),
    by, at: now.toISOString(),
    ...(expiryFrom(c.expiresDays, now.getTime()) ? { expires: expiryFrom(c.expiresDays, now.getTime())! } : {}),
  };
  const bad = permissionProblems(rule);
  if (bad.length) throw new PermissionError(400, bad.join('; '));
  return rule;
}

/** Check rules as a person wrote them (Settings → Permissions): ids unique, each one sound. */
export function checkRules(rules: PermissionRule[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of rules) {
    if (seen.has(r.id)) out.push(`rule ${r.id} is there twice`);
    seen.add(r.id);
    for (const p of permissionProblems(r)) out.push(`rule ${r.id}: ${p}`);
  }
  return out;
}

/** The Policy spec with rules added (or replaced, by id) and removed. */
export function withRules(spec: Policy['spec'], change: { add?: PermissionRule[]; remove?: string[] }): Policy['spec'] {
  const add = change.add ?? [];
  const remove = new Set(change.remove ?? []);
  const byId = new Map(add.map((r) => [r.id, r]));
  // a replaced rule keeps its place in the list; new ones go at the end
  const next = (spec.permissions ?? []).filter((r) => !remove.has(r.id)).map((r) => byId.get(r.id) ?? r);
  for (const r of add) if (!remove.has(r.id) && !next.some((x) => x.id === r.id)) next.push(r);
  // the list keeps its place among the Policy's fields, so the proposal's diff shows only the rules that changed
  if (!next.length) { const { permissions: _p, ...rest } = spec; return rest; }
  if (!('permissions' in spec)) return { ...spec, permissions: next };
  return Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, k === 'permissions' ? next : v])) as Policy['spec'];
}

/** What a rule does, as one word the list groups by: runs at once, asks once per task, always asks, never. */
export type RuleKind = 'auto' | 'once' | 'ask' | 'deny';
export const ruleKind = (r: PermissionRule): RuleKind => (r.effect === 'allow' ? (r.run === 'auto' ? 'auto' : 'once') : r.effect);

/** Where a rule holds, in words: "hosts db-1", "hosts of prod", "all hosts". */
export const ruleScope = (r: PermissionRule): string => (r.hosts?.length ? `hosts ${r.hosts.join(', ')}` : r.env ? `hosts of ${r.env}` : 'all hosts');

/** A rule nobody used for this long gets the "unused" badge; this long, a clean-up proposes removing it. */
export const UNUSED_BADGE_MS = 30 * DAY;
export const UNUSED_REMOVE_MS = 60 * DAY;

/** When a rule was last useful: its last use, else when it was added (unknown for a rule written without `at`). */
function lastUseful(r: PermissionRule, hits: Map<string, { hits: number; last: number }>): number | undefined {
  const h = hits.get(r.id);
  if (h?.last) return h.last;
  const at = r.at ? Date.parse(r.at) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** One rule as the Permissions list shows it: its Policy, kind, scope, use, the unused badge and its expiry. */
export function ruleView(r: PermissionRule, hits: Map<string, { hits: number; last: number }>, policy?: string, now = Date.now()) {
  const h = hits.get(r.id);
  const last = lastUseful(r, hits);
  return {
    ...r, ...(policy ? { policy } : {}), kind: ruleKind(r), match: permissionMatch(r), scope: ruleScope(r), hits: h?.hits ?? 0, lastUsed: h?.last ?? null,
    // a deny rule that never fires is doing its job
    unused: r.effect !== 'deny' && last !== undefined && now - last >= UNUSED_BADGE_MS,
    expired: permissionExpired(r, now), problems: permissionProblems(r),
  };
}

/** One clean-up the Permissions list suggests: rules to remove and maybe one rule to add instead (SPEC §5.10.17). */
export interface CleanupSuggestion {
  /** Stable while the rules do not change: the kind and the rules it removes. */
  id: string;
  kind: 'merge' | 'unused' | 'covered' | 'expired';
  why: string;
  remove: string[];
  add?: PermissionRule;
}

const sameScope = (a: PermissionRule, b: PermissionRule) => (a.hosts ?? []).slice().sort().join(',') === (b.hosts ?? []).slice().sort().join(',') && (a.env ?? '') === (b.env ?? '') && (a.user ?? '') === (b.user ?? '');
const sameDoing = (a: PermissionRule, b: PermissionRule) => a.effect === b.effect && (a.run ?? 'once') === (b.run ?? 'once') && !!a.writes === !!b.writes;

/** Does rule a's scope hold everywhere rule b's does (a host list, an environment, all hosts; the account)? */
function scopeCovers(a: PermissionRule, b: PermissionRule): boolean {
  if (a.user && a.user !== b.user) return false;
  if (!a.hosts?.length && !a.env) return true;
  if (a.hosts?.length) return !!b.hosts?.length && b.hosts.every((h) => a.hosts!.includes(h));
  return !b.hosts?.length && b.env === a.env;
}

/** Does rule a's command cover every command rule b's does? Exact rules by their argv; prefixes by their words. */
function commandCovers(a: PermissionRule, b: PermissionRule): boolean {
  const ma = permissionMatch(a), mb = permissionMatch(b);
  try {
    if (mb === 'exact') return permissionCovers(a, splitCommand(b.command.trim()));
    if (mb === 'prefix' && ma === 'prefix') { const ta = splitCommand(a.command.trim().replace(/\s\*$/, '')), tb = splitCommand(b.command.trim().replace(/\s\*$/, '')); return ta.length <= tb.length && ta.every((x, i) => x === tb[i]); }
  } catch { return false; }
  return ma === mb && a.command.trim().replace(/\s+/g, ' ') === b.command.trim().replace(/\s+/g, ' ');
}

/**
 * Clean-up suggestions for rules that pile up: (a) several exact rules with the same first words, effect and scope →
 * one prefix rule instead (never for rules that let a write run by itself: a prefix would widen that); (b) a rule
 * unused for 60 days (counted from when it was added if it never ran; deny rules are kept) → remove; (c) a rule a
 * broader one with the same effect already covers, or a duplicate → remove the narrower (the later of two duplicates);
 * expired rules → remove. A person picks some and proposes them as one Policy change.
 */
export function cleanupSuggestions(rules: readonly PermissionRule[], hits: Map<string, { hits: number; last: number }>, now = Date.now()): CleanupSuggestion[] {
  const out: CleanupSuggestion[] = [];
  const live = rules.filter((r) => !permissionProblems(r).length);
  const flagged = new Set<string>();
  for (const r of live) if (permissionExpired(r, now)) { out.push({ id: `expired:${r.id}`, kind: 'expired', why: `${r.id} (${r.command}) expired ${r.expires}`, remove: [r.id] }); flagged.add(r.id); }
  const alive = live.filter((r) => !flagged.has(r.id));
  // (c) covered by a broader rule, or a duplicate
  alive.forEach((b, j) => {
    const a = alive.find((x, i) => x.id !== b.id && sameDoing(x, b) && scopeCovers(x, b) && commandCovers(x, b) && !(scopeCovers(b, x) && commandCovers(b, x) && i > j));
    if (!a) return;
    const dup = scopeCovers(b, a) && commandCovers(b, a);
    out.push({ id: `covered:${b.id}`, kind: 'covered', why: dup ? `${b.id} repeats ${a.id} (${a.command}, ${ruleScope(a)})` : `${a.id} (${a.command}, ${ruleScope(a)}) already covers ${b.id} (${b.command}, ${ruleScope(b)})`, remove: [b.id] });
    flagged.add(b.id);
  });
  // (a) exact rules that share their first words
  const groups = new Map<string, PermissionRule[]>();
  for (const r of alive) {
    if (flagged.has(r.id) || permissionMatch(r) !== 'exact' || r.writes) continue;
    let argv: string[];
    try { argv = splitCommand(r.command.trim()); } catch { continue; }
    const pre = prefixOf(argv);
    if (pre.length >= argv.length) continue;
    const key = JSON.stringify([pre, r.effect, r.run ?? 'once', r.hosts?.slice().sort() ?? [], r.env ?? '', r.user ?? '']);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const taken = rules.map((r) => r.id);
  for (const [key, rs] of groups) {
    if (rs.length < 2) continue;
    const pre = (JSON.parse(key) as [string[]])[0];
    const command = `${pre.map(q).join(' ')} *`;
    const first = rs[0]!;
    const add: PermissionRule = {
      id: ruleId(command, taken), effect: first.effect, command, match: 'prefix',
      ...(first.effect === 'allow' ? { run: first.run ?? 'once' } : {}),
      ...(first.hosts ? { hosts: first.hosts } : {}), ...(first.env ? { env: first.env } : {}), ...(first.user ? { user: first.user } : {}),
      at: new Date(now).toISOString(), note: `replaces ${rs.map((r) => r.id).join(', ')}`,
    };
    if (permissionProblems(add).length) continue;
    taken.push(add.id);
    out.push({ id: `merge:${rs.map((r) => r.id).join(',')}`, kind: 'merge', why: `${rs.length} exact rules start with ${pre.join(' ')} (${ruleScope(first)}): one prefix rule instead, which also covers other ${pre.join(' ')} commands`, remove: rs.map((r) => r.id), add });
    for (const r of rs) flagged.add(r.id);
  }
  // (b) unused for 60 days
  for (const r of alive) {
    if (flagged.has(r.id) || r.effect === 'deny') continue;
    const last = lastUseful(r, hits);
    if (last === undefined || now - last < UNUSED_REMOVE_MS) continue;
    const h = hits.get(r.id);
    out.push({ id: `unused:${r.id}`, kind: 'unused', why: `${r.id} (${r.command}) ${h?.last ? `was last used ${Math.floor((now - h.last) / DAY)} days ago` : `has not been used since it was added ${Math.floor((now - last) / DAY)} days ago`}`, remove: [r.id] });
  }
  return out;
}

/** The change a picked set of clean-up suggestions makes: one Policy proposal. */
export function cleanupChange(all: readonly CleanupSuggestion[], picked: readonly string[]): { add: PermissionRule[]; remove: string[]; why: string } {
  const chosen = all.filter((x) => picked.includes(x.id));
  if (!chosen.length) throw new PermissionError(400, 'pick at least one clean-up suggestion (they may have changed: reload)');
  const remove = [...new Set(chosen.flatMap((x) => x.remove))];
  const add = chosen.flatMap((x) => (x.add ? [x.add] : []));
  return { add, remove, why: `clean up permission rules: ${chosen.map((x) => (x.add ? `${x.remove.join(', ')} → ${x.add.id}` : `remove ${x.remove.join(', ')} (${x.kind})`)).join('; ')}` };
}

/** What would happen to `argv` on `host` now: would run, would ask, or denied, and by which rule. */
export function testCommand(input: { policy: Policy['spec']; agent: Agent['spec'] | undefined; servers: Record<string, ToolServer['spec']>; server?: string; host: string; argv: string[]; twoPerson: boolean }): { outcome: 'run' | 'ask' | 'denied'; decision: Decision } {
  const agent: Agent['spec'] = input.agent ?? ({ tools: Object.entries(input.servers).filter(([, s]) => s.type === 'ssh').map(([n]) => ({ server: n, allow: ['run'] })) } as unknown as Agent['spec']);
  const d = decide({ policy: input.policy, agent, servers: input.servers, call: { server: input.server ?? '', kind: 'ssh', host: input.host, argv: input.argv }, twoPerson: input.twoPerson });
  return { outcome: d.verdict === 'allow' ? 'run' : d.verdict === 'ask' ? 'ask' : 'denied', decision: d };
}

export { STARTER_PERMISSIONS };
