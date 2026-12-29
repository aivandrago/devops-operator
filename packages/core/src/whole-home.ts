/**
 * `dop local up --native --whole-home` (docs/laptop.md §A dedicated dop user): the whole home of the user dop runs as,
 * with its sign-ins, read-only in every worker. That user is the trust boundary; the person's own (main) user stays
 * out of reach. Nothing waits for a person by default:
 *
 * - the usual scan of that home (cli-creds.ts, discover.ts; names only) lists what agents get: GitHub (account,
 *   scopes), AWS profiles, kube contexts, ssh keys (count and fingerprints)… as an Inbox card (information, Got it)
 *   and in Health;
 * - warnings, as notes, when the user looks like the machine's first or admin user (uid 1000 or 501, in
 *   sudo/admin/wheel) or its home has browser profiles;
 * - a later scan that finds a different set logs a line, shows it in Health and brings the card back;
 * - opt-in, Policy spec.wholeHome.confirm: true: the old gate. A person signed in with a one-time code confirms the
 *   list by typing the user's name (never a token, MCP or an agent), and workers wait until it is confirmed, again
 *   after each change.
 *
 * What a command read inside the home is not observable (the files are mounted, not handed out): the audit records
 * that the whole home was on for each task, not which file a worker opened.
 *
 * State (names and a hash, no value): <data>/whole-home.json, 0600.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { StateStore } from '@devops-operator/state';
import { scanCliSignIns, type CliExec, type CliScan } from './cli-creds.js';
import { scanHost } from './discover.js';
import { BROWSER_PROFILES } from './local-mounts.js';
import { refuseSeat } from './seats.js';

export interface HomeItem { id: string; kind: 'sign-in' | 'cloud' | 'kubernetes' | 'ssh-key' | 'containers' | 'other'; title: string; detail?: string }
export interface HomeInventory { at: number; home: string; user: string; uid?: number; items: HomeItem[]; warnings: string[]; hash: string }

/** sha256 fingerprint of an OpenSSH public key line, as ssh-keygen -l prints it. */
export function sshFingerprint(line: string): string | undefined {
  const [type, b64] = line.trim().split(/\s+/);
  if (!type || !b64 || !/^(ssh-|ecdsa-|sk-)/.test(type)) return undefined;
  const blob = Buffer.from(b64, 'base64');
  if (!blob.length) return undefined;
  return `${type} SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** The ssh keys of a home: the public halves' fingerprints, and private keys without one (counted, never read). */
export function sshKeys(home: string): HomeItem[] {
  const d = join(home, '.ssh');
  let names: string[];
  try { names = readdirSync(d); } catch { return []; }
  const out: HomeItem[] = [];
  for (const n of names.filter((x) => x.endsWith('.pub'))) {
    let fp: string | undefined;
    try { fp = sshFingerprint(readFileSync(join(d, n), 'utf8').split('\n')[0] ?? ''); } catch { /* unreadable */ }
    out.push({ id: `ssh:${n.slice(0, -4)}`, kind: 'ssh-key', title: `ssh key ~/.ssh/${n.slice(0, -4)}`, ...(fp ? { detail: fp } : {}) });
  }
  for (const n of names.filter((x) => /^id_[a-z0-9_-]+$/.test(x) && !names.includes(`${x}.pub`))) out.push({ id: `ssh:${n}`, kind: 'ssh-key', title: `ssh key ~/.ssh/${n}`, detail: 'private key without its .pub (fingerprint not shown)' });
  return out;
}

/** The groups of this user (id -Gn); none when it cannot be asked. */
export function userGroups(): string[] {
  try { return execFileSync('id', ['-Gn'], { encoding: 'utf8', timeout: 5000 }).trim().split(/\s+/).filter(Boolean); } catch { return []; }
}

/** The warnings of the card: the machine's first or admin user, browser profiles in the home. */
export function homeWarnings(o: { home: string; uid?: number; platform: NodeJS.Platform; groups: string[]; exists?: (p: string) => boolean }): string[] {
  const exists = o.exists ?? existsSync;
  const w: string[] = [];
  if (o.uid === 0) w.push('dop runs as root: its home is root\'s. Run it as a dedicated user instead');
  if ((o.platform === 'linux' && o.uid === 1000) || (o.platform === 'darwin' && o.uid === 501)) w.push(`uid ${o.uid} is usually the first user of this ${o.platform === 'darwin' ? 'Mac' : 'machine'}, often the person's own main account: use a dedicated user for dop`);
  const admin = o.groups.filter((g) => ['sudo', 'admin', 'wheel'].includes(g));
  if (admin.length) w.push(`this user is in ${admin.join(', ')}: it can become root, so the boundary is weaker; a dedicated user without admin rights is safer`);
  const browsers = BROWSER_PROFILES.filter((p) => exists(join(o.home, p)));
  if (browsers.length) w.push(`browser profiles in this home (${browsers.map((p) => `~/${p}`).join(', ')}): their cookies and saved passwords reach the agents too`);
  return w;
}

/** What the agents get with the whole home: the scan of #402 (sign-ins), the config files (names only), the ssh keys. */
export async function homeInventory(o: { home: string; user: string; uid?: number; platform: NodeJS.Platform; groups?: string[]; exec?: CliExec; path?: string; now?: number; cli?: () => Promise<CliScan>; exists?: (p: string) => boolean }): Promise<HomeInventory> {
  const at = o.now ?? Date.now();
  const items: HomeItem[] = [];
  let cli: CliScan | undefined;
  try { cli = o.cli ? await o.cli() : await scanCliSignIns({ layout: { root: '', home: o.home }, ...(o.exec ? { exec: o.exec } : {}), ...(o.path ? { path: o.path } : {}), now: at }); } catch { /* the rest still */ }
  for (const i of cli?.items ?? []) items.push({ id: `cli:${i.id}`, kind: 'sign-in', title: i.title, detail: [i.scopes?.length ? `scopes ${i.scopes.join(', ')}` : '', i.expires ? `until ${i.expires.slice(0, 10)}` : ''].filter(Boolean).join('; ') || undefined } as HomeItem);
  try {
    for (const f of scanHost({ root: '', home: o.home }, at).findings) {
      const kind: HomeItem['kind'] = f.group === 'cloud' ? 'cloud' : f.group === 'kubernetes' ? 'kubernetes' : f.group === 'containers' ? 'containers' : 'other';
      if (items.some((x) => x.id === `file:${f.id}`)) continue;
      items.push({ id: `file:${f.id}`, kind, title: f.title, ...(f.facts.length ? { detail: f.facts.slice(0, 3).join('; ') } : {}) });
    }
  } catch { /* names only; a broken file is left out */ }
  items.push(...sshKeys(o.home));
  for (const i of items) if (i.detail === undefined) delete i.detail;
  const warnings = homeWarnings({ home: o.home, ...(o.uid !== undefined ? { uid: o.uid } : {}), platform: o.platform, groups: o.groups ?? userGroups(), ...(o.exists ? { exists: o.exists } : {}) });
  const hash = createHash('sha256').update(JSON.stringify(items.map((i) => [i.id, i.detail ?? '']).sort())).digest('hex').slice(0, 32);
  return { at, home: o.home, user: o.user, ...(o.uid !== undefined ? { uid: o.uid } : {}), items, warnings, hash };
}

export class WholeHomeError extends Error { constructor(readonly status: number, message: string) { super(message); } }

interface GateState {
  /** The typed confirmation (only asked with Policy spec.wholeHome.confirm: true). */
  confirmed?: { hash: string; at: number; by: string; items: string[] };
  /** The set a person marked as read (Got it): information only, it never holds a worker back. */
  seen?: { hash: string; at: number; by: string; items: string[] };
  /** The set of the last scan, and when it last changed: the Health line and the log say so. */
  last?: { hash: string; at: number; items: string[] };
  changed?: { at: number; added: string[]; gone: string[] };
}

/**
 * The transparency of --whole-home: the inventory, its changes, and (opt-in, Policy spec.wholeHome.confirm: true) the
 * person's typed confirmation as the gate of the workers. By default nothing waits: the Inbox and Health show what
 * agents get, as information.
 */
export class WholeHomeGate {
  private inv: HomeInventory | undefined;
  private mem: GateState = {};
  private timer: NodeJS.Timeout | undefined;
  private scanning: Promise<HomeInventory> | undefined;
  private readonly asks = new Map<string, () => boolean>();
  constructor(private readonly o: { scan: () => Promise<HomeInventory>; statePath?: string; now?: () => number; log?: (s: string) => void; confirm?: () => boolean }) {}
  private state(): GateState {
    if (!this.o.statePath) return this.mem;
    try { return JSON.parse(readFileSync(this.o.statePath, 'utf8')) as GateState; } catch { return {}; }
  }
  private save(s: GateState): void {
    if (!this.o.statePath) { this.mem = s; return; }
    mkdirSync(dirname(this.o.statePath), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.o.statePath}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(`${this.o.statePath}.tmp`, this.o.statePath);
  }
  private nowMs(): number { return (this.o.now ?? Date.now)(); }

  /** A profile's Policy asks for the typed confirmation (spec.wholeHome.confirm); one key per profile, the last call wins. */
  confirmWhen(key: string, f: () => boolean): void { this.asks.set(key, f); }
  /** Whether workers wait for a typed confirmation: when any profile's Policy asks for it (default: no). */
  confirmRequired(): boolean {
    if (this.o.confirm?.()) return true;
    for (const f of this.asks.values()) { try { if (f()) return true; } catch { /* a broken catalogue asks nothing */ } }
    return false;
  }

  /** Scan the home again (at start, every 10 minutes, and Scan again). */
  async refresh(): Promise<HomeInventory> {
    this.scanning ??= this.o.scan().then((x) => {
      this.inv = x;
      const s = this.state(), ids = x.items.map((i) => i.id);
      if (!s.last || s.last.hash !== x.hash) {
        const before = s.last?.items;
        const next: GateState = { ...s, last: { hash: x.hash, at: x.at, items: ids } };
        if (before) {
          const ch = { at: x.at, added: ids.filter((i) => !before.includes(i)), gone: before.filter((i) => !ids.includes(i)) };
          next.changed = ch;
          const wait = this.confirmRequired() && s.confirmed && s.confirmed.hash !== x.hash;
          this.o.log?.(`whole home: what agents get changed (${x.items.length} items${ch.added.length ? `, new: ${ch.added.join(', ')}` : ''}${ch.gone.length ? `, gone: ${ch.gone.join(', ')}` : ''})${wait ? ': workers wait for a person to confirm again (Policy spec.wholeHome.confirm)' : ': shown in the Inbox and Health, workers do not wait'}`);
        }
        try { this.save(next); } catch (e) { this.o.log?.(`whole home: state not saved (${(e as Error).message.slice(0, 200)})`); }
      }
      return x;
    }).finally(() => { this.scanning = undefined; });
    return this.scanning;
  }
  start(): void {
    void this.refresh().catch((e) => this.o.log?.(`whole home: not scanned (${(e as Error).message.slice(0, 200)})`));
    this.timer = setInterval(() => { void this.refresh().catch(() => undefined); }, 10 * 60_000);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }
  inventory(): HomeInventory | undefined { return this.inv; }

  /** Why workers may not start now, or undefined. Only with Policy spec.wholeHome.confirm: true. */
  gate(): string | undefined {
    if (!this.confirmRequired()) return undefined;
    if (!this.inv) return 'whole home: the scan of what agents would get has not finished yet';
    const c = this.state().confirmed;
    if (!c) return `whole home: a person confirms in the Inbox what agents get (${this.inv.items.length} item${this.inv.items.length === 1 ? '' : 's'}) before sandbox agents start (Policy spec.wholeHome.confirm)`;
    if (c.hash !== this.inv.hash) return 'whole home: what agents would get changed (a new sign-in, key or profile); a person confirms it again in the Inbox (Policy spec.wholeHome.confirm)';
    return undefined;
  }

  /** What changed since the set a person confirmed (or, without the gate, marked as read): the ids added and gone. */
  changes(): { added: string[]; gone: string[] } {
    const s = this.state(), base = this.confirmRequired() ? s.confirmed : (s.seen ?? s.confirmed), now = this.inv?.items.map((i) => i.id) ?? [];
    if (!base) return { added: now, gone: [] };
    return { added: now.filter((x) => !base.items.includes(x)), gone: base.items.filter((x) => !now.includes(x)) };
  }

  view() {
    const s = this.state(), c = s.confirmed, required = this.confirmRequired(), why = this.gate();
    const base = required ? c : (s.seen ?? c);
    return {
      on: true, confirm: required, ...(this.inv ? { inventory: this.inv } : {}), confirmed: !why,
      ...(c ? { confirmedAt: c.at, confirmedBy: c.by } : {}), ...(s.seen ? { seenAt: s.seen.at, seenBy: s.seen.by } : {}),
      ...(s.changed ? { lastChange: s.changed } : {}),
      ...(base && this.inv && base.hash !== this.inv.hash ? { changed: this.changes() } : {}), ...(why ? { waiting: why } : {}),
    };
  }

  /** The Health line: what agents get (names only), the last change, and why workers wait (only with the opt-in). */
  health(): { waiting: string | null; confirm: boolean; items?: HomeItem[]; warnings?: string[]; user?: string; home?: string; lastChange?: { at: number; added: string[]; gone: string[] } } {
    const s = this.state();
    return { waiting: this.gate() ?? null, confirm: this.confirmRequired(), ...(this.inv ? { items: this.inv.items, warnings: this.inv.warnings, user: this.inv.user, home: this.inv.home } : {}), ...(s.changed ? { lastChange: s.changed } : {}) };
  }

  /** The person's typed confirmation (Policy spec.wholeHome.confirm: true): the user's name exactly, and the hash of the list they saw. */
  confirm(by: string, roles: string[], typed: unknown, hash: unknown, store?: StateStore, workspace?: string): ReturnType<WholeHomeGate['view']> {
    refuseSeat(by, 'confirm what agents get', roles);
    if (!this.inv) throw new WholeHomeError(409, 'the scan of the home has not finished: try again in a moment');
    if (hash !== this.inv.hash) throw new WholeHomeError(409, 'what agents would get changed while you read it: read the new list and confirm again');
    if (typeof typed !== 'string' || typed.trim() !== this.inv.user) throw new WholeHomeError(400, `type the name of the user dop runs as (${this.inv.user}) to confirm`);
    const at = this.nowMs(), items = this.inv.items.map((i) => i.id);
    this.save({ ...this.state(), confirmed: { hash: this.inv.hash, at, by, items }, seen: { hash: this.inv.hash, at, by, items } });
    store?.audit({ actor: by, kind: 'whole-home.confirmed', data: { ...(workspace ? { workspace } : {}), home: this.inv.home, user: this.inv.user, items: this.inv.items.length, warnings: this.inv.warnings.length } });
    this.o.log?.(`whole home: confirmed by ${by} (${this.inv.items.length} items): sandbox agents may start`);
    return this.view();
  }

  /** Got it: a person read the list (information only, nothing waits for it); the Inbox card goes until the set changes. */
  seen(by: string, roles: string[], hash: unknown, store?: StateStore, workspace?: string): ReturnType<WholeHomeGate['view']> {
    refuseSeat(by, 'mark what agents get as read', roles);
    if (!this.inv) throw new WholeHomeError(409, 'the scan of the home has not finished: try again in a moment');
    if (hash !== this.inv.hash) throw new WholeHomeError(409, 'what agents get changed while you read it: read the new list');
    this.save({ ...this.state(), seen: { hash: this.inv.hash, at: this.nowMs(), by, items: this.inv.items.map((i) => i.id) } });
    store?.audit({ actor: by, kind: 'whole-home.seen', data: { ...(workspace ? { workspace } : {}), home: this.inv.home, user: this.inv.user, items: this.inv.items.length } });
    return this.view();
  }

  /**
   * The Inbox card: with the opt-in, while it waits for the typed confirmation; without it, as information while the
   * set is new or changed and nobody marked it as read (nothing waits for it).
   */
  inbox(canConfirm: boolean): Record<string, unknown>[] {
    if (!this.inv) return [];
    const s = this.state(), required = this.confirmRequired();
    if (required ? !this.gate() : (s.seen ?? s.confirmed)?.hash === this.inv.hash) return [];
    const ch = (required ? s.confirmed : (s.seen ?? s.confirmed)) ? this.changes() : undefined;
    return [{ id: 'whole-home', wholeHome: true, confirm: required, ...(required ? {} : { info: true }), at: this.inv.at, user: this.inv.user, home: this.inv.home, items: this.inv.items, warnings: this.inv.warnings, hash: this.inv.hash, ...(ch ? { changed: ch } : {}), canConfirm }];
  }
}
