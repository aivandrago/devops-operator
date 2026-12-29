/**
 * The encrypted credentials file in core (docs/cli-credentials.md §An encrypted credentials file, creds-file.ts).
 *
 * - `dop local up --creds-file <file>` mounts the file read-only and sets DOP_CREDS_FILE. Core starts **locked**: a
 *   banner on every page and an Inbox card "Credentials file locked — enter password".
 * - Unlock: a person signed in with a one-time code (the dashboard or their terminal), never an API token, MCP or an
 *   agent (the API checks it); over loopback or TLS only. Attempts are spaced (one per 2 s) and after 5 wrong ones the
 *   file stays locked for 15 minutes (kept over a restart). The password is never compared: the AEAD tag decides.
 * - Unlocked, the values are in this process's memory only: never written to the data folder, a log, the audit or a
 *   backup. Lock now, the idle lock (a setting, off by default) and a restart forget them.
 * - The items become Credentials `source: { file: <name>, item: <id> }` in the profile where it was unlocked (the person
 *   picked them at export; unlocking is their act). A value refused by its service (401/403 at a check) or past its end
 *   date makes an Inbox card: export again with `dop connect --export --update <file>`.
 *
 * State (no value in it): <data>/creds-file.json, 0600: wrong tries, the lock-out, the idle setting, the credentials
 * made per profile, the stale items.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileSource, type Credential } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { credentialCheck, type ReachFetch } from './cli-creds.js';
import { CredsFileError, decryptCredsFile, readCredsHeader, type CredsHeader, type CredsItem } from './creds-file.js';
import { refuseSeat } from './seats.js';
import type { Settings } from './settings.js';

export class CredsFileLockedError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter?: number) { super(message); }
}

export const MAX_TRIES = 5;
export const LOCKOUT_MS = 15 * 60_000;
export const TRY_GAP_MS = 2_000;
const CHECK_EVERY = 6 * 3600_000;
const ANN = 'dop.hypersurgery.dev/from-file';

interface FileState {
  fails: number;
  lockedUntil?: number;
  /** Lock by itself after this many minutes without a use of a value; 0: never (the default). */
  idleMinutes: number;
  /** Per profile: item id → the Credential made for it. */
  made: Record<string, Record<string, string>>;
  stale: Record<string, { at: number; why: string }>;
  checked: Record<string, number>;
}
const emptyState = (): FileState => ({ fails: 0, idleMinutes: 0, made: {}, stale: {}, checked: {} });

/** What a profile gives the service for its own part: its credentials, settings and audit. */
export interface ProfileCtx { workspace: string; settings: () => Settings; store: StateStore }

export interface CredsFileOptions {
  /** The file as core sees it (read-only mount). */
  path: string;
  /** <data>/creds-file.json; none: in memory (tests). */
  statePath?: string;
  fetch?: ReachFetch;
  now?: () => number;
  log?: (s: string) => void;
  /** Every value unlocked is added here at once (the redactor of the log and the pages). */
  redact?: (v: string) => void;
}

export interface CredsFileView {
  name: string;
  /** The file is there and its header reads. */
  readable: boolean;
  problem?: string;
  locked: boolean;
  count: number;
  created?: string;
  updated?: string;
  unlockedAt?: number;
  unlockedBy?: string;
  lockedUntil?: number;
  triesLeft: number;
  idleMinutes: number;
  /** Item names: always once unlocked; before only when the header lists them (the person allowed it at export). */
  items?: { id: string; title: string; type: string; expires?: string; credential?: string }[];
  stale: { item: string; credential?: string; at: number; why: string }[];
}

export class CredsFileService {
  private open: { items: Map<string, CredsItem>; at: number; by: string; used: number } | undefined;
  private mem: FileState = emptyState();
  private lastTry = 0;
  private timer: NodeJS.Timeout | undefined;
  readonly name: string;
  private readonly o: CredsFileOptions;
  get path(): string { return this.o.path; }
  /** The state file and the log, given later by serve (the broker makes this first). */
  configure(x: { statePath?: string; log?: (s: string) => void; redact?: (v: string) => void }): void {
    if (x.statePath && !this.o.statePath) this.o.statePath = x.statePath;
    if (x.log) this.o.log = x.log;
    if (x.redact) this.o.redact = x.redact;
  }
  constructor(o: CredsFileOptions) {
    this.o = { ...o };
    this.name = basename(o.path).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'credentials'; }
  private now(): number { return (this.o.now ?? Date.now)(); }
  private state(): FileState {
    if (!this.o.statePath) return this.mem;
    try { return { ...emptyState(), ...JSON.parse(readFileSync(this.o.statePath, 'utf8')) as Partial<FileState> }; } catch { return emptyState(); }
  }
  private save(s: FileState): void {
    if (!this.o.statePath) { this.mem = s; return; }
    mkdirSync(dirname(this.o.statePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.o.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(tmp, this.o.statePath);
  }
  private header(): { h?: CredsHeader; problem?: string } {
    try { return { h: readCredsHeader(readFileSync(this.o.path, 'utf8')) }; } catch (e) {
      return { problem: e instanceof CredsFileError ? e.message : existsSync(this.o.path) ? `cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` : 'is not there (is it mounted?)' };
    }
  }
  isLocked(): boolean { return !this.open; }

  /** The idle lock and the end dates, every 30 s while core runs. */
  start(): void {
    this.timer = setInterval(() => { this.tick(); }, 30_000);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  tick(): void {
    const s = this.state();
    if (this.open && s.idleMinutes > 0 && this.now() - this.open.used >= s.idleMinutes * 60_000) this.lock('dop', `idle for ${s.idleMinutes} minutes`);
    if (this.open) for (const i of this.open.items.values()) if (i.expires && Date.parse(i.expires) <= this.now()) this.markStale(i.id, `it ended on ${i.expires.slice(0, 10)}`);
  }

  view(ctx?: ProfileCtx): CredsFileView {
    const { h, problem } = this.header();
    const s = this.state();
    const made = ctx ? s.made[ctx.workspace] ?? {} : {};
    const lockedUntil = s.lockedUntil && s.lockedUntil > this.now() ? s.lockedUntil : undefined;
    const items = this.open
      ? [...this.open.items.values()].map((i) => ({ id: i.id, title: i.title, type: i.type, ...(i.expires ? { expires: i.expires } : {}), ...(made[i.id] ? { credential: made[i.id] } : {}) }))
      : h?.items?.map((i) => ({ ...i, ...(made[i.id] ? { credential: made[i.id] } : {}) }));
    return {
      name: this.name, readable: !!h, ...(problem ? { problem: `${this.name} ${problem}` } : {}), locked: !this.open, count: this.open ? this.open.items.size : h?.count ?? 0,
      ...(h?.created ? { created: h.created } : {}), ...(h?.updated ? { updated: h.updated } : {}),
      ...(this.open ? { unlockedAt: this.open.at, unlockedBy: this.open.by } : {}), ...(lockedUntil ? { lockedUntil } : {}),
      triesLeft: lockedUntil ? 0 : MAX_TRIES - s.fails, idleMinutes: s.idleMinutes, ...(items ? { items } : {}),
      stale: Object.entries(s.stale).map(([item, x]) => ({ item, ...(made[item] ? { credential: made[item] } : {}), ...x })),
    };
  }

  /**
   * Unlock with the password. Throws 429 while locked out or too soon after the last try, 403 for a wrong password
   * (and counts it), 409 when the file cannot be read. On success the items become Credentials of this profile.
   */
  async unlock(by: string, roles: string[], password: unknown, ctx: ProfileCtx): Promise<CredsFileView & { made: string[] }> {
    refuseSeat(by, 'unlock the credentials file', roles);
    if (typeof password !== 'string' || !password || password.length > 1024) throw new CredsFileLockedError(400, 'password: the password of the credentials file');
    const now = this.now();
    let s = this.state();
    if (s.lockedUntil && s.lockedUntil > now) throw new CredsFileLockedError(429, `too many wrong passwords: the file stays locked until ${new Date(s.lockedUntil).toISOString().slice(11, 16)} UTC`, Math.ceil((s.lockedUntil - now) / 1000));
    if (now - this.lastTry < TRY_GAP_MS) throw new CredsFileLockedError(429, 'one try every 2 seconds', Math.ceil((TRY_GAP_MS - (now - this.lastTry)) / 1000));
    this.lastTry = now;
    let text: string;
    try { text = readFileSync(this.o.path, 'utf8'); } catch (e) { throw new CredsFileLockedError(409, `${this.name} cannot be read here (${(e as NodeJS.ErrnoException).code ?? 'error'}): is it mounted? (dop local up --creds-file)`); }
    let items: CredsItem[];
    try { items = (await decryptCredsFile(text, password)).payload.items; } catch (e) {
      if (!(e instanceof CredsFileError) || e.code !== 'wrong') throw new CredsFileLockedError(409, (e as Error).message);
      s = this.state();
      s.fails += 1;
      const out = s.fails >= MAX_TRIES;
      if (out) { s.lockedUntil = this.now() + LOCKOUT_MS; s.fails = 0; }
      this.save(s);
      ctx.store.audit({ actor: by, kind: 'creds-file.unlock-failed', data: { workspace: ctx.workspace, file: this.name, lockedOut: out } });
      this.o.log?.(`credentials file ${this.name}: a wrong password from ${by}${out ? `; locked for ${LOCKOUT_MS / 60_000} minutes` : ''}`);
      throw new CredsFileLockedError(out ? 429 : 403, out ? `wrong password, ${MAX_TRIES} times: the file stays locked for ${LOCKOUT_MS / 60_000} minutes` : `wrong password, or the file was changed (${MAX_TRIES - s.fails} ${MAX_TRIES - s.fails === 1 ? 'try' : 'tries'} left)`);
    }
    // the value, and the token inside a git-https value (JSON of host, user, token): either may reach a log
    for (const i of items) { this.o.redact?.(i.value); try { const t = (JSON.parse(i.value) as { token?: unknown }).token; if (typeof t === 'string' && t) this.o.redact?.(t); } catch { /* a plain token */ } }
    this.open = { items: new Map(items.map((i) => [i.id, i])), at: this.now(), by, used: this.now() };
    s = this.state();
    s.fails = 0;
    delete s.lockedUntil;
    // an item that is in the file again (a re-export) is not stale any more
    for (const id of Object.keys(s.stale)) if (this.open.items.has(id)) delete s.stale[id];
    this.save(s);
    const made = this.sync(by, ctx);
    ctx.store.audit({ actor: by, kind: 'creds-file.unlocked', data: { workspace: ctx.workspace, file: this.name, items: items.length, made } });
    this.o.log?.(`credentials file ${this.name}: unlocked by ${by} (${items.length} item${items.length === 1 ? '' : 's'}, in memory only)`);
    void this.verify(true).catch(() => undefined);
    return { ...this.view(ctx), made };
  }

  /** Each item a Credential of this profile (`source: { file, item }`), made once; the name it had is kept. */
  private sync(by: string, ctx: ProfileCtx): string[] {
    if (!this.open) return [];
    const s = this.state();
    const mine = s.made[ctx.workspace] ?? {};
    const cat = () => ctx.settings().catalogue;
    const made: string[] = [];
    for (const i of this.open.items.values()) {
      if (mine[i.id] && cat().find('Credential', mine[i.id]!, ctx.workspace)?.resource) continue;
      // a credential with this file and item already (made by hand, or another profile's name): keep it
      const has = cat().ofKind('Credential').find((e) => e.workspace === ctx.workspace && e.resource && fileSource((e.resource as Credential).spec.source)?.item === i.id && (e.resource as Credential).spec.source?.file === this.name);
      if (has) { mine[i.id] = has.name; continue; }
      if (!['github-token', 'git-https', 'bitbucket-token'].includes(i.type)) continue;
      const base = (i.credential ?? `${i.type}-${i.id}`).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || i.id;
      let name = base;
      for (let n = 2; cat().find('Credential', name, ctx.workspace) && n < 100; n++) name = `${base.slice(0, 58)}-${n}`;
      const doc = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name, workspace: ctx.workspace, annotations: { [ANN]: `${this.name} · ${i.title}`.slice(0, 200) } }, spec: { type: i.type, source: { file: this.name, item: i.id } } };
      try { ctx.settings().save({ doc }, by, `from the credentials file ${this.name} (${i.title}), unlocked by ${by}: read-only in git until repositories are allowed`); mine[i.id] = name; made.push(name); } catch (e) { this.o.log?.(`credentials file ${this.name}: ${i.title} not made a credential (${(e as Error).message.slice(0, 200)})`); }
    }
    const t = this.state();
    t.made[ctx.workspace] = mine;
    this.save(t);
    return made;
  }

  /** Lock now: the values are forgotten (a person, or dop itself when idle). */
  lock(by: string, why = 'Lock now', ctx?: ProfileCtx): CredsFileView {
    const was = !!this.open;
    if (this.open) for (const i of this.open.items.values()) i.value = '';
    this.open = undefined;
    if (was) { ctx?.store.audit({ actor: by, kind: 'creds-file.locked', data: { workspace: ctx.workspace, file: this.name, why } }); this.o.log?.(`credentials file ${this.name}: locked (${why})`); }
    return this.view(ctx);
  }

  /** The idle lock: 0 (off, the default) or 5 to 1440 minutes. */
  setIdle(by: string, roles: string[], minutes: unknown, ctx: ProfileCtx): CredsFileView {
    refuseSeat(by, 'change the credentials file lock', roles);
    const m = Number(minutes);
    if (!Number.isInteger(m) || (m !== 0 && (m < 5 || m > 1440))) throw new CredsFileLockedError(400, 'idleMinutes: 0 (off) or 5 to 1440');
    const s = this.state();
    s.idleMinutes = m;
    this.save(s);
    ctx.store.audit({ actor: by, kind: 'creds-file.idle', data: { workspace: ctx.workspace, file: this.name, minutes: m } });
    return this.view(ctx);
  }

  /** The value of an item at use time (the broker); throws while locked. */
  async secret(src: NonNullable<Credential['spec']['source']>): Promise<{ value: string }> {
    const f = fileSource(src);
    if (!f) throw new Error('not a credentials file source');
    if (f.file !== this.name) throw new Error(`credentials file ${f.file} is not mounted here (core reads ${this.name})`);
    if (!this.open) throw new Error(`credentials file ${this.name} is locked: a person enters its password in the Inbox`);
    const i = this.open.items.get(f.item);
    if (!i || !i.value) throw new Error(`credentials file ${this.name} has no item ${f.item} any more: export again (dop connect --export --update)`);
    this.open.used = this.now();
    return { value: i.value };
  }

  private markStale(item: string, why: string): void {
    const s = this.state();
    if (s.stale[item]) return;
    s.stale[item] = { at: this.now(), why };
    this.save(s);
    this.o.log?.(`credentials file ${this.name}: ${item} no longer works (${why}): an Inbox card asks to export again`);
  }

  /** Each unlocked value checked (one GET of the account, at most every 6 hours; `force`: now): 401/403 makes it stale. */
  async verify(force = false): Promise<string[]> {
    if (!this.open) return [];
    const fetchFn: ReachFetch = this.o.fetch ?? ((url, init) => fetch(url, init) as ReturnType<ReachFetch>);
    const out: string[] = [];
    for (const i of [...this.open.items.values()]) {
      const s = this.state();
      if (s.stale[i.id]) continue;
      if (i.expires && Date.parse(i.expires) <= this.now()) { this.markStale(i.id, `it ended on ${i.expires.slice(0, 10)}`); out.push(i.id); continue; }
      if (!force && (s.checked[i.id] ?? 0) + CHECK_EVERY > this.now()) continue;
      if (!i.value) continue;
      const r = await credentialCheck(i.type as Credential['spec']['type'], i.value, i.from as never, fetchFn);
      const t = this.state();
      t.checked[i.id] = this.now();
      this.save(t);
      if (!r.ok) { this.markStale(i.id, `${r.service ?? 'the service'} answered ${r.status}`); out.push(i.id); }
    }
    return out;
  }

  /** The cards of the Inbox: locked (enter the password), and each item that no longer works (export again). */
  inbox(o: { canUnlock: boolean; ctx: ProfileCtx }) {
    const v = this.view(o.ctx);
    const cards: Record<string, unknown>[] = [];
    if (v.locked) cards.push({ id: `creds-file:${this.name}`, locked: true, name: this.name, count: v.count, ...(v.created ? { created: v.created } : {}), ...(v.lockedUntil ? { lockedUntil: v.lockedUntil } : {}), triesLeft: v.triesLeft, ...(v.problem ? { problem: v.problem } : {}), ...(v.items ? { items: v.items } : {}), canUnlock: o.canUnlock });
    for (const x of v.stale) cards.push({ id: `creds-file:stale:${x.item}`, stale: true, name: this.name, item: x.item, ...(x.credential ? { credential: x.credential } : {}), at: x.at, why: x.why, fix: `dop connect --export --update ${this.name}` });
    return cards;
  }

  /** Health lines: while locked, each credential of this profile from the file is unavailable; a stale item fails. */
  health(ctx: ProfileCtx): { credential: string; at: number; why: string; kind: 'locked' | 'stale' }[] {
    const out: { credential: string; at: number; why: string; kind: 'locked' | 'stale' }[] = [];
    const s = this.state();
    for (const e of ctx.settings().catalogue.ofKind('Credential')) {
      if (e.workspace !== ctx.workspace || !e.resource) continue;
      const f = fileSource((e.resource as Credential).spec.source);
      if (!f || f.file !== this.name) continue;
      if (!this.open) out.push({ credential: e.name, at: this.now(), why: `credentials file ${this.name} is locked: enter its password in the Inbox`, kind: 'locked' });
      else if (!this.open.items.has(f.item)) out.push({ credential: e.name, at: this.now(), why: `credentials file ${this.name} has no item ${f.item} any more`, kind: 'stale' });
      else if (s.stale[f.item]) out.push({ credential: e.name, at: s.stale[f.item]!.at, why: `${s.stale[f.item]!.why}: export again (dop connect --export --update ${this.name})`, kind: 'stale' });
    }
    return out;
  }
}

/** The credentials file of this process, from DOP_CREDS_FILE (one per core; every profile of the serve shares it). */
let shared: CredsFileService | undefined;
export function credsFileFromEnv(o: { env?: NodeJS.ProcessEnv; statePath?: string; log?: (s: string) => void } = {}): CredsFileService | undefined {
  const p = (o.env ?? process.env).DOP_CREDS_FILE?.trim();
  if (!p || p === 'off') return undefined;
  if (!shared || shared.path !== p) shared = new CredsFileService({ path: p, ...(o.statePath ? { statePath: o.statePath } : {}), ...(o.log ? { log: o.log } : {}) });
  else shared.configure({ ...(o.statePath ? { statePath: o.statePath } : {}), ...(o.log ? { log: o.log } : {}) });
  return shared;
}
