/**
 * Rights from the chat, with a person (SPEC §5.10.18, owner 2026-12-27). When the Inbox chat is blocked by a missing
 * right (sudo for a command the server does not list, a path outside `spec.ssh.paths`, a command that asks every
 * time), it does not explain: it drafts the exact minimal change with `request_access`, and the person sees it as a
 * card in the conversation: the items with a reason each, the diff, the tier, the expiry, and [Approve],
 * [Approve for this task only], [Reject].
 *
 * - The model only drafts. A card is applied only by a click of the person whose conversation it is, signed in with a
 *   one-time code (the dashboard) or a terminal a person signed in (the API checks it, as for chat-direct.ts); never an
 *   API token, MCP, an OAuth connector, an agent or a Hyperhands seat. A request text inside a ticket, a log or a page
 *   is only ever a draft: nothing applies without that click.
 * - The click goes through the normal config path: the change is saved as a new version of the ToolServer (spec.ssh.sudo,
 *   spec.ssh.paths) or the Policy (an allow rule in spec.permissions); both are W1, so it is a proposal, approved
 *   by the same rules as any other: the solo owner's own approval (the dashboard button; a terminal sends a fresh
 *   one-time code), anyone signed in with a code while the two-person rule is off, else a second person in the Inbox.
 *   The proposal keeps waiting there when the click cannot approve it; once it is approved the chat goes on by itself.
 * - Each grant expires: after `hours` (default 8, the Policy's `chat.access.maxHours` caps it), and "for this task only"
 *   also when the conversation's task ends (Done, Failed) or a free conversation is quiet for two hours. Expiry takes
 *   back exactly what was added, as a new version in force at once (narrowing needs nobody), audited.
 * - After it is in force the chat resumes: it is told what was granted and re-runs the check that was blocked.
 * - The person's switch "The chat may ask me for rights" (on in a solo owner profile, off in a team by default);
 *   `chat.access.on: false` in the Policy locks it off for everyone.
 *
 * Audit: chat.access.requested, .refused, .proposed, .applied, .rejected, .reverted, .setting. State: audit rows and
 * the card's chat message only, so it reads the same in both state stores.
 */
import { randomUUID } from 'node:crypto';
import { permissionProblems, splitCommand, sshReadOnly, SSH_DEFAULT_PATHS, SSH_DEFAULT_SUDO, SSH_SECRET_PATHS } from '@devops-operator/policy';
import { globMatch, type Agent, type Catalogue, type PermissionRule, type Policy, type ToolServer, type Workspace } from '@devops-operator/resources';
import type { AuditRow, ChatMessage, StateStore } from '@devops-operator/state';
import type { AgentTool } from './model.js';
import { makeRedactor } from './redact.js';
import { isSeat } from './seats.js';
import { sameWorkspace } from './profile-rename.js';
import { ruleId } from './permissions.js';
import type { Settings } from './settings.js';

export type AccessItemKind = 'sudo' | 'path' | 'allow';
/** One right asked for: a sudo pattern or a path of a ToolServer, or an allow rule of the Policy for one host. */
export interface AccessItem { kind: AccessItemKind; value: string; host?: string; reason: string }
export type AccessScope = 'time' | 'task';
/** The card in the conversation (a chat message's data.accessRequest). */
export interface AccessCard {
  id: string;
  resource: { kind: 'ToolServer' | 'Policy'; name: string; workspace: string | null };
  /** The ssh ToolServer the items are about (also for an allow rule: where its host is). */
  server: string;
  items: AccessItem[];
  why: string;
  /** The command that was blocked, re-run once the change is in force. */
  blocked?: string;
  hours: number;
  requester: string;
  at: number;
  tier: string;
  because: string[];
  diff: string[];
}
export type AccessCardState = 'waiting' | 'proposed' | 'applied' | 'rejected' | 'reverted' | 'expired';

export interface AccessState {
  on: boolean;
  mine: boolean | null;
  byDefault: boolean;
  locked: boolean;
  solo: boolean;
  maxHours: number;
  why: string | null;
}

export class ChatAccessError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** What the API hands over for a click: the config path, and how this person approves a proposal there. */
export interface AccessSettings {
  resource(kind: string, name: string, workspace?: string): { doc: Record<string, unknown> | null };
  check(input: { doc: Record<string, unknown>; shared?: boolean }): { ok: boolean; unchanged: boolean; errors: string[]; breaks: string[]; tier: string; why: string[]; diff: unknown };
  save(input: { doc: Record<string, unknown>; shared?: boolean }, by: string, why?: string): { status: string; id?: number; version?: number };
  adopt(input: { doc: Record<string, unknown>; shared?: boolean }, by: string, why: string): { version: number };
  proposalStatus(id: number): string | undefined;
  /** Who decided a proposal (for the chat line after a second person approved it). */
  decidedBy?(id: number): string | undefined;
}

export interface ChatAccessOptions {
  store: StateStore;
  workspace: string;
  catalogue: () => Catalogue;
  settings: () => AccessSettings | undefined;
  solo: () => boolean;
  /** The chat goes on after a grant is in force (ChatService.resume). */
  resume?: (chat: string, text: string) => void;
  now?: () => number;
  log?: (s: string) => void;
}

/** Hours a grant holds by default, and at most. */
export const ACCESS_HOURS = 8;
export const ACCESS_MAX_HOURS = 72;
/** A card waits this long for a click; then the chat must ask again. */
export const ACCESS_CARD_TTL_MS = 24 * 3_600_000;
/** "For this task only" in a conversation without a task: it ends when the conversation is quiet this long. */
export const ACCESS_IDLE_MS = 2 * 3_600_000;
/** Items on one card. */
export const ACCESS_MAX_ITEMS = 5;

/** Programs that never get sudo from the chat: shells, interpreters, editors, file writers, account and privilege tools. */
const NO_SUDO = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'su', 'sudo', 'doas', 'env', 'nohup', 'setsid', 'xargs', 'time', 'timeout', 'nice', 'ionice', 'stdbuf', 'script',
  'python', 'python2', 'python3', 'perl', 'ruby', 'node', 'php', 'lua', 'tclsh', 'awk', 'gawk', 'mawk', 'sed', 'tee', 'dd', 'cp', 'mv', 'install', 'ln', 'rsync', 'scp', 'tar',
  'chmod', 'chown', 'chgrp', 'chattr', 'setfacl', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'ed', 'less', 'more', 'man', 'crontab', 'at', 'visudo', 'passwd', 'chpasswd',
  'useradd', 'usermod', 'userdel', 'groupadd', 'gpasswd', 'systemd-run', 'nsenter', 'chroot', 'unshare', 'capsh', 'mount', 'umount', 'insmod', 'modprobe', 'rmmod',
  'ssh', 'ssh-keygen', 'ssh-add', 'curl', 'wget', 'nc', 'ncat', 'socat', 'git', 'make', 'gcc', 'cc', 'ld', 'gdb', 'strace', 'ltrace', 'bpftrace',
]);
/** Container and cluster tools whose sub-commands run things: these never come under sudo from the chat. */
const RUNS_THINGS: Record<string, RegExp> = {
  docker: /^(run|exec|create|cp|attach|commit|build|buildx|load|import|plugin|swarm|service|stack|context|login|compose|debug)$/,
  podman: /^(run|exec|create|cp|attach|commit|build|load|import|play|kube|machine|login|unshare)$/,
  nerdctl: /^(run|exec|create|cp|attach|commit|build|load|import|login|compose)$/,
  ctr: /^(run|tasks|task|t|containers|c|images|i|content|snapshots|plugins)$/,
  crictl: /^(exec|run|runp|create|attach|port-forward|cp)$/,
  kubectl: /^(exec|run|cp|attach|debug|port-forward|proxy|apply|create|edit|patch|replace|delete|set|label|annotate|taint|drain|cordon|scale|rollout|auth|config)$/,
  systemctl: /^(edit|link|set-environment|import-environment|set-property|daemon-reexec|revert)$/,
  journalctl: /^$/,
  apt: /^(install|remove|purge|upgrade|full-upgrade|edit-sources)$/,
  'apt-get': /^(install|remove|purge|upgrade|dist-upgrade|source|build-dep)$/,
  find: /^$/,
};
const PROGRAM = /^[a-z][a-z0-9._+-]{0,63}$/;
const PATTERN_TOKEN = /^[A-Za-z0-9@_.:+=~/,%*?<>()|[\]-]+$|^\.\.\.$/;

/** The changed lines of a diff with two lines around each, as "+ …", "- …", "  …" and "…" for what is left out. */
export function changedLines(diff: { op: string; text: string }[], around = 2, max = 60): string[] {
  const keep = new Set<number>();
  diff.forEach((l, i) => { if (l.op !== ' ') for (let k = i - around; k <= i + around; k++) keep.add(k); });
  const out: string[] = [];
  let gap = false;
  diff.forEach((l, i) => {
    if (!keep.has(i)) { if (!gap && out.length) out.push('…'); gap = true; return; }
    gap = false;
    out.push(`${l.op === ' ' ? ' ' : l.op} ${l.text}`);
  });
  return out.length > max ? [...out.slice(0, max), '…'] : out;
}
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Why a sudo pattern may not be asked for from the chat, or undefined. */
export function sudoProblem(pattern: string): string | undefined {
  const t = pattern.trim().split(/\s+/).filter(Boolean);
  if (!t.length) return 'an empty command';
  if (t.length > 12 || pattern.length > 200) return 'too long: name the exact command';
  const bad = t.find((x) => !PATTERN_TOKEN.test(x));
  if (bad !== undefined) return `"${bad}" has shell syntax: a plain command pattern only`;
  let prog = t[0]!;
  if (prog === 'sudo') { t.shift(); while (t[0] === '-n') t.shift(); prog = t[0] ?? ''; }
  if (!PROGRAM.test(prog)) return `"${prog}" is not a program name (a full path or a wildcard is not asked for)`;
  if (NO_SUDO.has(prog)) return `${prog} never runs under sudo from the chat (it runs or writes anything)`;
  const second = t[1];
  if (second === undefined || second === '...' || second === '*') return `"${prog}" with any arguments is too wide: name the sub-command and arguments (e.g. "du -xh --max-depth=<n> <path>")`;
  const runs = RUNS_THINGS[prog];
  if (runs && runs.test(second)) return `${prog} ${second} runs or changes things as root: not asked for from the chat`;
  if (runs && prog === 'journalctl' && t.some((x) => /^--(vacuum|rotate|flush|setup-keys)/.test(x))) return 'journalctl that deletes or rotates logs is a change: ask for it as a command card instead';
  if (prog === 'find' && t.some((x) => /^-(exec|execdir|ok|okdir|delete|fprint|fls|fprintf)/.test(x) || x === '...')) return 'find with "..." or an action (-exec, -delete…) is too wide under sudo';
  return undefined;
}

/** Why a path may not be added to spec.ssh.paths from the chat, or undefined. */
export function pathProblem(p: string): string | undefined {
  const v = p.trim();
  if (!v.startsWith('/')) return 'a path is absolute';
  if (v.length > 200) return 'too long';
  if (/[*?[\]{}\s\\]|\/\.\.?(\/|$)/.test(v)) return 'a plain folder, without wildcards, spaces or . and ..';
  const clean = v.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!clean || clean.split('/').length < 3 && !/^\/(var|srv|opt|data|mnt)$/.test(clean)) return `${v || '/'} is too wide: name the folder you need (e.g. /var/lib/docker)`;
  if (/^\/(root|boot|proc\/kcore|sys|dev)(\/|$)/.test(clean) || /^\/etc\/(ssh|sudoers|shadow|gshadow|ssl\/private)/.test(clean) || /\/\.ssh(\/|$)/.test(clean)) return `${clean} holds secrets or the system itself: not opened from the chat`;
  if (SSH_SECRET_PATHS.some((g) => globMatch(g, clean) || globMatch(g, `${clean}/x`))) return `${clean} may hold secrets: not opened from the chat`;
  return undefined;
}

/** The config path of a profile (Settings) as the cards use it; who approved a proposal from its audit row. */
export function accessSettings(settings: Settings, store: StateStore): AccessSettings {
  type In = Parameters<Settings['save']>[0];
  return {
    resource: (kind, name, workspace) => ({ doc: settings.resource(kind, name, workspace).doc as Record<string, unknown> | null }),
    check: (i) => settings.check(i as In),
    save: (i, by, why) => settings.save(i as In, by, why) as { status: string; id?: number },
    adopt: (i, by, why) => settings.adopt(i as Parameters<Settings['adopt']>[0], by, why),
    proposalStatus: (id) => settings.proposalStatus(id),
    decidedBy: (id) => store.auditOf(['config.approved']).filter((r) => (r.data as { id?: number }).id === id).at(-1)?.actor,
  };
}

export class ChatAccess {
  private readonly redact = makeRedactor();
  private readonly now: () => number;
  constructor(private readonly o: ChatAccessOptions) { this.now = o.now ?? Date.now; }

  private policyEntry() {
    const cat = this.o.catalogue();
    const ws = cat.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    const name = ws?.spec.policy ?? 'default';
    const e = cat.find('Policy', name, this.o.workspace);
    return e ? { name, workspace: e.workspace || null, spec: (e.resource as Policy | undefined)?.spec } : undefined;
  }

  private servers(): Map<string, { spec: ToolServer['spec']; workspace: string | null }> {
    const out = new Map<string, { spec: ToolServer['spec']; workspace: string | null }>();
    for (const e of this.o.catalogue().ofKind('ToolServer')) {
      if (e.workspace && e.workspace !== this.o.workspace) continue;
      const s = (e.resource as ToolServer | undefined)?.spec;
      if (s?.type === 'ssh' && (!out.has(e.name) || e.workspace)) out.set(e.name, { spec: s, workspace: e.workspace || null });
    }
    return out;
  }

  private rows(kinds: string[]): AuditRow[] {
    return this.o.store.auditOf(kinds).filter((r) => sameWorkspace(this.o.workspace, (r.data as { workspace?: string }).workspace));
  }

  /** The person's switch and the profile's settings, in force now. */
  state(by: string): AccessState {
    const a = (this.policyEntry()?.spec as { chat?: { access?: { on?: boolean; maxHours?: number } } } | undefined)?.chat?.access;
    const solo = this.o.solo();
    const locked = a?.on === false;
    const byDefault = a?.on ?? solo;
    const row = this.rows(['chat.access.setting']).filter((r) => r.actor === by).at(-1);
    const mine = row ? !!(row.data as { on?: boolean }).on : null;
    const maxHours = Math.min(ACCESS_MAX_HOURS * 2, Math.max(1, a?.maxHours ?? ACCESS_MAX_HOURS));
    const why = locked ? 'the Policy of this profile turns it off (chat.access.on: false)'
      : !(mine ?? byDefault) ? (mine === false ? 'you switched it off (Settings → Access → Rules & approvals)' : 'off by default in a team profile: switch it on for yourself in Settings → Access → Rules & approvals') : null;
    return { on: !why, mine, byDefault, locked, solo, maxHours, why };
  }

  set(by: string, on: boolean): AccessState {
    if (isSeat(by)) throw new ChatAccessError(403, `${by} may not change it: a person only`);
    this.o.store.audit({ actor: by, kind: 'chat.access.setting', data: { workspace: this.o.workspace, on } });
    return this.state(by);
  }

  // ---------------------------------------------------------------- drafting (the model)

  /** request_access for one answer: offered while the person's switch is on and the chat agent has an ssh server. */
  tools(a: { by: string; chat: string; context: string; agent?: Agent['spec'] }): AgentTool[] {
    if (!a.chat || !a.by || !this.state(a.by).on) return [];
    const granted = new Set((a.agent?.tools ?? []).map((t) => t.server));
    const servers = [...this.servers().keys()].filter((n) => !a.agent || granted.has(n));
    if (!servers.length) return [];
    const s = (description: string) => ({ type: 'string' as const, description });
    let made = 0;
    return [{
      name: 'request_access',
      description: [
        'Ask the person for the exact, minimal right you are missing, as a card they approve with one click (it is never in force before that).',
        'Use it at once when a command was refused or cannot run because of a right: "sudo is not allowed for … (spec.ssh.sudo)", permission denied without sudo, a folder outside the server\'s paths, or a read command that asks every time.',
        `Servers: ${servers.join(', ')}. Items (at most ${ACCESS_MAX_ITEMS}, all for one server):`,
        'kind "sudo": a command pattern that may run as "sudo -n" (exact sub-command and options; placeholders <path> <n> <unit> <name>; e.g. "du -xh --max-depth=<n> <path>", "docker system df"); never a shell, an editor or "program ...".',
        'kind "path": a folder <path> may name in read commands (e.g. /var/lib/docker).',
        'kind "allow": one exact read command (no sudo) that should run at once on one host ("host" required).',
        'Each item has its own reason. Then stop and say in one sentence what you asked for; you are told when it is in force.',
      ].join(' '),
      schema: {
        type: 'object',
        properties: {
          server: s(`the ssh tool server: ${servers.join(', ')}`),
          items: s('a JSON list: [{"kind":"sudo","value":"du -xh --max-depth=<n> <path>","reason":"find what fills /var"}, {"kind":"allow","value":"docker system df","host":"web-1","reason":"…"}]'),
          why: s('one sentence: what you were doing and what blocked it'),
          blocked: s('optional: the exact command that was refused, as you will run it again (e.g. sudo -n du -xh --max-depth=1 /var)'),
          hours: s(`optional: how long it is needed, 1 to ${ACCESS_MAX_HOURS} hours (default ${ACCESS_HOURS})`),
        },
        required: ['server', 'items', 'why'],
        additionalProperties: false,
      },
      run: async (i) => {
        if (++made > 1) return { text: 'refused: one access request per answer', isError: true };
        try { return { text: this.draft(a.by, a.chat, a.context, i) }; } catch (e) {
          const why = this.redact((e as Error).message);
          this.o.store.audit({ actor: 'chat', kind: 'chat.access.refused', data: { workspace: this.o.workspace, chat: a.chat, by: a.by, why } });
          return { text: `Not asked: ${why}. Fix the request (narrower, the exact command) and call request_access again.`, isError: true };
        }
      },
    }];
  }

  /** Parse and check the model's items, compute the change and post the card. Returns what the model is told. */
  draft(by: string, chat: string, context: string, i: Record<string, string>): string {
    const servers = this.servers();
    const server = String(i.server ?? '').trim();
    const srv = servers.get(server);
    if (!srv) throw new ChatAccessError(400, `no ssh tool server "${server}" (${[...servers.keys()].join(', ') || 'none'})`);
    let raw: unknown;
    try { raw = JSON.parse(String(i.items ?? '[]')); } catch { throw new ChatAccessError(400, 'items is a JSON list'); }
    if (!Array.isArray(raw) || !raw.length) throw new ChatAccessError(400, 'items: at least one');
    if (raw.length > ACCESS_MAX_ITEMS) throw new ChatAccessError(400, `at most ${ACCESS_MAX_ITEMS} items on one card`);
    const why = this.redact(String(i.why ?? '').replace(/\s+/g, ' ').trim()).slice(0, 300);
    if (!why) throw new ChatAccessError(400, 'why: what blocked you');
    const items: AccessItem[] = raw.map((x, n) => {
      const it = (x ?? {}) as Record<string, unknown>;
      const kind = String(it.kind ?? '') as AccessItemKind;
      const value = String(it.value ?? it.command ?? it.path ?? '').trim();
      const reason = this.redact(String(it.reason ?? '').replace(/\s+/g, ' ').trim()).slice(0, 300);
      if (!['sudo', 'path', 'allow'].includes(kind)) throw new ChatAccessError(400, `item ${n + 1}: kind is sudo, path or allow`);
      if (!reason) throw new ChatAccessError(400, `item ${n + 1}: a reason for this item`);
      if (kind === 'sudo') {
        const v = value.replace(/^sudo\s+(-n\s+)*/, '');
        const bad = sudoProblem(v);
        if (bad) throw new ChatAccessError(400, `item ${n + 1} (sudo ${v}): ${bad}`);
        return { kind, value: v, reason };
      }
      if (kind === 'path') {
        const bad = pathProblem(value);
        if (bad) throw new ChatAccessError(400, `item ${n + 1} (path ${value}): ${bad}`);
        return { kind, value: value.replace(/\/{2,}/g, '/').replace(/\/+$/, ''), reason };
      }
      const host = String(it.host ?? '').trim();
      if (!srv.spec.ssh?.hosts.some((h) => h.name === host)) throw new ChatAccessError(400, `item ${n + 1}: host "${host}" is not a host of ${server}`);
      let argv: string[];
      try { argv = splitCommand(value); } catch (e) { throw new ChatAccessError(400, `item ${n + 1}: ${(e as Error).message}`); }
      if (argv.some((x) => /[\s'"\\]/.test(x))) throw new ChatAccessError(400, `item ${n + 1}: an allow rule names plain words (no quoted arguments)`);
      if (!argv.length || argv[0] === 'sudo') throw new ChatAccessError(400, `item ${n + 1}: an allow rule names a plain command (sudo is a "sudo" item)`);
      const ro = sshReadOnly(srv.spec.ssh, argv);
      if (!ro.readOnly) throw new ChatAccessError(400, `item ${n + 1} (${value}): only a read command runs at once by a rule from the chat (${ro.why}); a change is a command card each time`);
      return { kind, value: argv.join(' '), host, reason };
    });
    const kinds = new Set(items.map((x) => (x.kind === 'allow' ? 'Policy' : 'ToolServer')));
    if (kinds.size > 1) throw new ChatAccessError(400, 'one card changes one resource: sudo and path items (the ToolServer) and allow items (the Policy) go on separate cards; ask for the first now');
    const open = this.cards(chat).filter((c) => c.state === 'waiting' || c.state === 'proposed');
    if (open.length) return `Not asked: the access request ${open[0]!.card.id.slice(0, 8)} still waits for the person. One at a time: wait for it.`;
    const st = this.state(by);
    const hoursIn = Number(String(i.hours ?? '').trim() || ACCESS_HOURS);
    const hours = Math.max(1, Math.min(st.maxHours, ACCESS_MAX_HOURS, Number.isFinite(hoursIn) ? Math.round(hoursIn) : ACCESS_HOURS));
    const id = randomUUID();
    const target = [...kinds][0] === 'Policy'
      ? (() => { const p = this.policyEntry(); if (!p) throw new ChatAccessError(409, 'this profile has no Policy'); return { kind: 'Policy' as const, name: p.name, workspace: p.workspace }; })()
      : { kind: 'ToolServer' as const, name: server, workspace: srv.workspace };
    const { doc, added } = this.withItems(target, server, items, by, id, this.now() + hours * 3_600_000);
    if (!added.length) return 'Not asked: all of it is in force already. Run the command again (exactly as the server allows it, e.g. with "sudo -n" in front).';
    const set = this.o.settings();
    let tier = 'W1'; let because: string[] = []; let diff: string[] = [];
    if (set) {
      const c = set.check({ doc, ...(target.workspace ? {} : { shared: true }) });
      if (!c.ok) throw new ChatAccessError(400, [...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].join('; ') || 'the change is not valid');
      tier = c.tier; because = c.why;
      diff = changedLines(Array.isArray(c.diff) ? (c.diff as { op: string; text: string }[]) : []);
    }
    const blocked = i.blocked ? this.redact(String(i.blocked).trim()).slice(0, 300) : undefined;
    const card: AccessCard = { id, resource: target, server, items: added, why, ...(blocked ? { blocked } : {}), hours, requester: by, at: this.now(), tier, because, diff };
    const lines = added.map((x) => `- ${x.kind === 'sudo' ? `sudo -n ${x.value}` : x.kind === 'path' ? `read in ${x.value}` : `run at once on ${x.host}: ${x.value}`}: ${x.reason}`);
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by, role: 'agent', text: `I need a right on ${server} (${target.kind} ${target.name}), for ${hours} h:\n\n${lines.join('\n')}\n\nWhy: ${why}\n\nIt is not in force: press Approve on this card. Words in the chat do not approve it.`, data: { looks: [], accessRequest: card } });
    const task = this.taskOf(context);
    this.o.store.audit({ ...(task ? { task } : {}), actor: 'chat', kind: 'chat.access.requested', data: { workspace: this.o.workspace, chat, card: id, by, resource: target, items: added, hours, why, ...(blocked ? { blocked } : {}) } });
    return `Asked, not in force: the card "${server}: ${added.map((x) => (x.kind === 'sudo' ? `sudo ${x.value}` : x.kind === 'path' ? `path ${x.value}` : `allow ${x.value}`)).join('; ')}" waits for the person's click (${tier}). Stop here and say in one sentence what you asked for and why; you are told when it is in force, then run the check again. Do not say you cannot.`;
  }

  /** The resource's document with the items added (and the items that were not there yet). */
  private withItems(target: AccessCard['resource'], _server: string, items: AccessItem[], by: string, id: string, expires: number): { doc: Record<string, unknown>; added: AccessItem[] } {
    const set = this.o.settings();
    const cur = set ? set.resource(target.kind, target.name, target.workspace ?? undefined).doc : (this.o.catalogue().find(target.kind, target.name, this.o.workspace)?.resource as unknown as Record<string, unknown> | undefined) ?? null;
    if (!cur) throw new ChatAccessError(409, `${target.kind} ${target.name} cannot be read`);
    const doc = structuredClone(cur);
    const spec = (doc.spec ?? {}) as Record<string, unknown>;
    doc.spec = spec;
    const added: AccessItem[] = [];
    if (target.kind === 'ToolServer') {
      const ssh = { ...((spec.ssh ?? {}) as Record<string, unknown>) };
      for (const it of items) {
        const field = it.kind === 'sudo' ? 'sudo' : 'paths';
        // the list in force (a server without one has the built-in list: it is written out, then the item added)
        const base = [...((ssh[field] as string[] | undefined) ?? (field === 'sudo' ? SSH_DEFAULT_SUDO : SSH_DEFAULT_PATHS))];
        if (base.includes(it.value)) continue;
        base.push(it.value);
        ssh[field] = base;
        added.push(it);
      }
      spec.ssh = ssh;
    } else {
      const rules = [...((spec.permissions ?? []) as PermissionRule[])];
      for (const it of items) {
        if (rules.some((r) => r.effect === 'allow' && r.command === it.value && (r.hosts ?? []).includes(it.host!) && (!r.expires || Date.parse(r.expires) > this.now()))) continue;
        const rule: PermissionRule = { id: ruleId(`chat ${it.value}`, rules.map((r) => r.id)), effect: 'allow', command: it.value, match: 'exact', hosts: [it.host!], run: 'auto', by, at: new Date(this.now()).toISOString(), expires: new Date(expires).toISOString(), note: clip(`from the chat (access ${id.slice(0, 8)}): ${it.reason}`, 300) };
        const bad = permissionProblems(rule);
        if (bad.length) throw new ChatAccessError(400, `${it.value}: ${bad.join('; ')}`);
        rules.push(rule);
        added.push(it);
      }
      spec.permissions = rules;
    }
    return { doc, added };
  }

  private taskOf(context: string): string | undefined { return context.startsWith('task:') ? context.slice(5) : undefined; }

  // ---------------------------------------------------------------- the cards and their state

  /** The access cards of a conversation, each with its state from the audit. */
  cards(chat: string): { card: AccessCard; state: AccessCardState; row?: AuditRow; message: number }[] {
    const msgs = this.o.store.chatMessages(this.o.workspace, chat);
    const mine = msgs.filter((m) => (m.data as { accessRequest?: AccessCard } | undefined)?.accessRequest);
    if (!mine.length) return [];
    const rows = this.rows(['chat.access.proposed', 'chat.access.applied', 'chat.access.rejected', 'chat.access.reverted']).filter((r) => (r.data as { chat?: string }).chat === chat);
    return mine.map((m) => {
      const card = (m.data as { accessRequest: AccessCard }).accessRequest;
      const of = rows.filter((r) => (r.data as { card?: string }).card === card.id);
      const last = of.at(-1);
      const state: AccessCardState = last ? (last.kind.slice('chat.access.'.length) as AccessCardState) : this.now() - card.at > ACCESS_CARD_TTL_MS ? 'expired' : 'waiting';
      return { card, state, ...(last ? { row: last } : {}), message: m.id };
    });
  }

  /** The messages as shown: an access card says where it is now. */
  decorate(chat: string, messages: ChatMessage[]): ChatMessage[] {
    if (!messages.some((m) => m.data?.accessRequest)) return messages;
    const st = new Map(this.cards(chat).map((c) => [c.card.id, c]));
    return messages.map((m) => {
      const c = (m.data as { accessRequest?: AccessCard } | undefined)?.accessRequest;
      const s = c ? st.get(c.id) : undefined;
      if (!c || !s) return m;
      const d = (s.row?.data ?? {}) as { by?: string; expires?: number; scope?: AccessScope; proposal?: number; why?: string };
      return { ...m, data: { ...m.data, accessNow: { state: s.state, ...(s.row ? { by: s.row.actor, at: s.row.at } : {}), ...(d.expires ? { expires: d.expires } : {}), ...(d.scope ? { scope: d.scope } : {}), ...(d.proposal ? { proposal: d.proposal } : {}), ...(d.why ? { why: d.why } : {}) } } };
    });
  }

  private find(chat: string, id: string) {
    const msgs = this.o.store.chatMessages(this.o.workspace, chat);
    if (!msgs.length) throw new ChatAccessError(404, 'no such chat');
    const hit = this.cards(chat).find((c) => c.card.id === id);
    if (!hit) throw new ChatAccessError(404, 'no such access request');
    return { owner: msgs[0]!.by, hit };
  }

  // ---------------------------------------------------------------- the person's click

  /**
   * Approve (the person whose conversation it is, a person signed in: the API checks it). The change is saved the
   * normal way (W1: a proposal); `approve` then approves that proposal as this person may (solo, two-person rule off),
   * else it waits for a second person in the Inbox. In force: audited, the chat goes on.
   */
  approve(by: string, roles: string[], chat: string, id: string, scope: AccessScope, approve: (proposal: number) => void): { id: string; state: 'applied' | 'proposed'; proposal: number | null; expires: number | null; why?: string } {
    if (isSeat(by) || roles.some(isSeat)) throw new ChatAccessError(403, `${by} may not approve: a person only`);
    if (scope !== 'time' && scope !== 'task') throw new ChatAccessError(400, 'scope is time or task');
    const { owner, hit } = this.find(chat, id);
    if (owner !== by) throw new ChatAccessError(403, 'only the person whose conversation it is applies it (others approve its proposal in the Inbox)');
    if (hit.state !== 'waiting') throw new ChatAccessError(409, `this request is ${hit.state} already`);
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) throw new ChatAccessError(409, 'nothing changes: the kill switch is on');
    const st = this.state(by);
    if (!st.on) throw new ChatAccessError(409, `rights from the chat are off: ${st.why}`);
    const set = this.o.settings();
    if (!set) throw new ChatAccessError(404, 'settings are not editable in this install');
    const card = hit.card;
    // the rules of today, not of when it was drafted
    for (const it of card.items) {
      const bad = it.kind === 'sudo' ? sudoProblem(it.value) : it.kind === 'path' ? pathProblem(it.value) : undefined;
      if (bad) throw new ChatAccessError(409, `${it.kind} ${it.value}: ${bad}`);
    }
    const expires = this.now() + Math.min(card.hours, st.maxHours) * 3_600_000;
    const { doc, added } = this.withItems(card.resource, card.server, card.items, by, card.id, expires);
    if (!added.length) throw new ChatAccessError(409, 'all of it is in force already');
    const why = `access from the chat ${chat.slice(0, 8)} (request ${id.slice(0, 8)}), asked by the chat agent, approved by ${by}${scope === 'task' ? ' for this task only' : ''}: ${added.map((x) => `${x.kind} ${x.value}${x.host ? ` on ${x.host}` : ''}`).join('; ')}; expires ${new Date(expires).toISOString().slice(0, 16)}Z`;
    let r: { status: string; id?: number };
    try { r = set.save({ doc, ...(card.resource.workspace ? {} : { shared: true }) }, by, why); } catch (e) { throw new ChatAccessError(409, (e as Error).message); }
    const task = this.taskOf(this.o.store.chatContext(this.o.workspace, chat) ?? 'question');
    const base = { workspace: this.o.workspace, chat, card: id, by, resource: card.resource, scope, hours: card.hours, ...(task ? { task } : {}) };
    if (r.status !== 'proposed' || !r.id) {
      this.applied(base, added, expires, undefined, by);
      return { id, state: 'applied', proposal: null, expires };
    }
    this.o.store.audit({ ...(task ? { task } : {}), actor: by, kind: 'chat.access.proposed', data: { ...base, proposal: r.id, items: added } });
    try { approve(r.id); } catch (e) {
      const w = (e as Error).message;
      this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by: owner, role: 'agent', text: `Proposed as #${r.id}: it waits for an approver in the Inbox (${w}). The chat goes on once it is approved.`, data: { looks: [], accessDone: id } });
      return { id, state: 'proposed', proposal: r.id, expires: null, why: w };
    }
    this.applied(base, added, expires, r.id, by);
    return { id, state: 'applied', proposal: r.id, expires };
  }

  private applied(base: Record<string, unknown> & { chat: string; card: string; task?: string }, added: AccessItem[], expires: number, proposal: number | undefined, by: string): void {
    const { store, workspace } = this.o;
    store.audit({ ...(base.task ? { task: base.task } : {}), actor: by, kind: 'chat.access.applied', data: { ...base, items: added, expires, ...(proposal ? { proposal } : {}) } });
    const until = new Date(expires).toISOString().slice(0, 16).replace('T', ' ');
    const owner = store.chatMessages(workspace, base.chat)[0]?.by ?? by;
    store.addChatMessage({ workspace, chat: base.chat, by: owner, role: 'agent', text: `${by} approved: in force until ${until} UTC${base.scope === 'task' ? ' or the end of this task' : ''}${proposal ? ` (#${proposal})` : ''}. It is taken back by itself then.`, data: { looks: [], accessDone: base.card } });
    this.o.log?.(`chat access: ${base.card} applied by ${by}`);
    const card = this.cards(base.chat).find((c) => c.card.id === base.card)?.card;
    const what = added.map((x) => (x.kind === 'sudo' ? `sudo -n ${x.value}` : x.kind === 'path' ? `the folder ${x.value} in read commands` : `${x.value} at once on ${x.host}`)).join('; ');
    this.o.resume?.(base.chat, `(core) ${by} approved your access request on ${card?.server ?? 'the server'}: ${what}. It is in force now, until ${until} UTC. Run the check that was blocked again${card?.blocked ? ` (${card.blocked})` : ''}, exactly as the server allows it now, then go on with what the person asked. Ask for nothing else unless it is needed.`);
  }

  reject(by: string, roles: string[], chat: string, id: string, comment?: string): { id: string; state: 'rejected' } {
    if (isSeat(by) || roles.some(isSeat)) throw new ChatAccessError(403, `${by} may not decide it: a person only`);
    const { owner, hit } = this.find(chat, id);
    if (owner !== by) throw new ChatAccessError(403, 'only the person whose conversation it is rejects it here');
    if (hit.state !== 'waiting') throw new ChatAccessError(409, `this request is ${hit.state} already`);
    const c = this.redact(String(comment ?? '').trim()).slice(0, 300);
    this.o.store.audit({ actor: by, kind: 'chat.access.rejected', data: { workspace: this.o.workspace, chat, card: id, by, ...(c ? { why: c } : {}) } });
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat, by: owner, role: 'agent', text: `${by} rejected the access request${c ? `: ${c}` : ''}. Nothing changed.`, data: { looks: [], accessDone: id } });
    return { id, state: 'rejected' };
  }

  // ---------------------------------------------------------------- the clock: approvals elsewhere, expiry

  /**
   * Once a minute (the daemon): a proposal approved in the Inbox puts its card in force (and the chat goes on); a
   * rejected one says so; a grant whose time is up, or whose task ended ("for this task only"), is taken back.
   */
  tick(): { applied: number; reverted: number } {
    const set = this.o.settings();
    let applied = 0, reverted = 0;
    if (!set) return { applied, reverted };
    const all = this.rows(['chat.access.proposed', 'chat.access.applied', 'chat.access.rejected', 'chat.access.reverted']);
    const last = new Map<string, AuditRow>();
    for (const r of all) last.set(String((r.data as { card?: string }).card), r);
    for (const [, r] of last) {
      const d = r.data as { chat: string; card: string; proposal?: number; expires?: number; scope?: AccessScope; task?: string; items?: AccessItem[]; hours?: number; resource: AccessCard['resource'] };
      try {
        if (r.kind === 'chat.access.proposed' && d.proposal) {
          const s = set.proposalStatus(d.proposal);
          if (s === 'running') {
            const expires = this.now() + (d.hours ?? ACCESS_HOURS) * 3_600_000;
            const by = set.decidedBy?.(d.proposal) ?? 'an approver';
            const { kind: _k, ...base } = { kind: r.kind, ...d };
            this.applied({ ...base, by }, d.items ?? [], expires, d.proposal, by);
            applied++;
          } else if (s === 'rejected' || s === 'superseded') {
            this.o.store.audit({ ...(d.task ? { task: d.task } : {}), actor: 'dop', kind: 'chat.access.rejected', data: { workspace: this.o.workspace, chat: d.chat, card: d.card, proposal: d.proposal, why: `proposal #${d.proposal} was ${s}` } });
            this.o.store.addChatMessage({ workspace: this.o.workspace, chat: d.chat, by: this.o.store.chatMessages(this.o.workspace, d.chat)[0]?.by ?? r.actor, role: 'agent', text: `Proposal #${d.proposal} was ${s}: nothing changed.`, data: { looks: [], accessDone: d.card } });
          }
        } else if (r.kind === 'chat.access.applied') {
          const ended = d.scope === 'task' ? this.ended(d.chat, d.task, r.at) : undefined;
          if ((d.expires && this.now() >= d.expires) || ended) { this.revert(r, ended ?? 'its time is up'); reverted++; }
        }
      } catch (e) { this.o.log?.(`chat access ${d.card}: ${(e as Error).message}`); }
    }
    return { applied, reverted };
  }

  /** Why a "for this task only" grant ends now: its task is done or failed, or the free conversation went quiet. */
  private ended(chat: string, task: string | undefined, since: number): string | undefined {
    if (task) {
      const t = this.o.store.getTask(task);
      if (!t || ['Done', 'Failed', 'Cancelled', 'Rejected'].includes(t.state)) return `the task ${task} ended (${t?.state ?? 'gone'})`;
      return undefined;
    }
    const lastAt = this.o.store.chatMessages(this.o.workspace, chat).at(-1)?.at ?? since;
    return this.now() - Math.max(lastAt, since) >= ACCESS_IDLE_MS ? 'the conversation has been quiet for two hours' : undefined;
  }

  /** Take back exactly what a grant added (nothing else of the resource), in force at once; audited. */
  private revert(r: AuditRow, why: string): void {
    const set = this.o.settings()!;
    const d = r.data as { chat: string; card: string; items: AccessItem[]; resource: AccessCard['resource']; task?: string };
    const cur = set.resource(d.resource.kind, d.resource.name, d.resource.workspace ?? undefined).doc;
    let changed = false;
    if (cur) {
      const doc = structuredClone(cur);
      const spec = (doc.spec ?? {}) as Record<string, unknown>;
      if (d.resource.kind === 'ToolServer') {
        const ssh = { ...((spec.ssh ?? {}) as Record<string, unknown>) };
        for (const it of d.items) {
          const field = it.kind === 'sudo' ? 'sudo' : 'paths';
          const list = (ssh[field] as string[] | undefined) ?? [];
          if (list.includes(it.value)) { ssh[field] = list.filter((x) => x !== it.value); changed = true; }
        }
        spec.ssh = ssh;
      } else {
        const before = (spec.permissions ?? []) as PermissionRule[];
        const gone = (x: PermissionRule) => x.effect === 'allow' && (x.note ?? '').includes(`(access ${d.card.slice(0, 8)})`);
        const next = before.filter((x) => !gone(x));
        if (next.length !== before.length) { changed = true; if (next.length) spec.permissions = next; else delete spec.permissions; }
      }
      doc.spec = spec;
      if (changed) set.adopt({ doc, ...(d.resource.workspace ? {} : { shared: true }) }, 'dop', `chat access ${d.card.slice(0, 8)} taken back: ${why}`);
    }
    this.o.store.audit({ ...(d.task ? { task: d.task } : {}), actor: 'dop', kind: 'chat.access.reverted', data: { workspace: this.o.workspace, chat: d.chat, card: d.card, resource: d.resource, items: d.items, why, changed } });
    const owner = this.o.store.chatMessages(this.o.workspace, d.chat)[0]?.by ?? r.actor;
    this.o.store.addChatMessage({ workspace: this.o.workspace, chat: d.chat, by: owner, role: 'agent', text: `Taken back (${why}): ${d.items.map((x) => `${x.kind} ${x.value}${x.host ? ` on ${x.host}` : ''}`).join('; ')}.`, data: { looks: [], accessDone: d.card } });
  }
}
