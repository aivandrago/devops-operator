/**
 * Credentials from the person's own CLIs, with consent (docs/cli-credentials.md, SPEC §5.19.6).
 *
 * - At start, on a person's own machine (a host helper runs: `dop local up --discover`, or core on the machine), the
 *   CLIs are asked who they are signed in as (cli-creds.ts): metadata only, with time limits, never a prompt.
 * - What is new becomes a card (Inbox → Needs you, and Connections → Found on this machine): Connect selected, Not now,
 *   or Never for one of them. Nothing is connected without a person who signed in to the dashboard with a code
 *   (the API checks it): no API token, MCP client or agent connects. A later scan that finds more makes a new card,
 *   never a connection.
 * - Connect makes a Credential whose `source` REFERS to the sign-in (`{ cli: gh, host }`, `{ git-credential: host }`,
 *   `{ netrc: host }`): the host helper asks for the value at use time, so a token the CLI rotated is the one used.
 *   "Store a copy" (per credential, said on purpose) puts the value into the stored connections instead, for a dop
 *   that cannot reach the source (a cluster, a container without the helper).
 * - A connected sign-in that a later scan does not find any more is "source gone": on the credential, on Health.
 * - Reach: the repositories and organisations the credential can reach (read-only API calls), kept as names; the
 *   person ticks the repositories git may push to (writeRepositories; none: read-only, the default).
 *
 * - dop under another user than the person (a service account, rootless Podman under it, a container without the
 *   host helper): dop never reads the person's home folder, never assumes its own user is the person, and says so on
 *   the card. The person runs `dop connect` in their own terminal: their sign-ins are shared through their own helper
 *   (`dop helper`, a unix socket dop's user may use: `personHelper`), or stored as a copy on purpose (`upload`). A
 *   copy that a check finds rejected (401/403) or past its expiry becomes an Inbox card: run dop connect again.
 *
 * State: data/<profile>/cli-creds.json (0600): the last scan (names only), each finding's decision, the cards, the
 * sources a keychain denied, the reach of each credential. No secret value is ever in it.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { referenceSource, type Credential } from '@devops-operator/resources';
import { profileFile, type StateStore } from '@devops-operator/state';
import { credentialCheck, credentialReach, describeSource, sameSource, type CliScan, type CliSignIn, type Reach, type ReachFetch, type RunContext } from './cli-creds.js';
import type { HostHelper } from './host-helper.js';
import { refuseSeat } from './seats.js';
import type { Settings } from './settings.js';

type Doc = Record<string, unknown>;
export class CliCredsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type Decision = 'connected' | 'later' | 'never';
interface Decided { state: Decision; at: number; by: string; credential?: string }
interface Card { id: number; at: number; items: string[] }
interface CliFile {
  scan?: CliScan;
  decisions: Record<string, Decided>;
  /** Sources a keychain denied: not asked again by the scan at start, only by Scan again. */
  denied: Record<string, number>;
  cards: Card[];
  next: number;
  reach: Record<string, Reach>;
  gone: Record<string, { at: number; why: string }>;
  /** Copies whose value no longer works (401/403 at a check, or past its expiry): an Inbox card until dop connect again. */
  stale?: Record<string, { at: number; why: string; service?: string }>;
  /** When a copy's sign-in ends, when its source said so. */
  expires?: Record<string, string>;
  /** The last check of each copy. */
  checked?: Record<string, number>;
  /** Why the last scan could not run (another user's home folder, a helper offline). */
  scanError?: { at: number; why: string };
}
const empty = (): CliFile => ({ decisions: {}, denied: {}, cards: [], next: 1, reach: {}, gone: {} });
const COPIED = 'dop.hypersurgery.dev/copied-from';
const CHECK_EVERY = 6 * 3600_000;

/** Where a copy of a value goes: the provider of the stored connection for each type, and its fields. */
function copyFields(type: Credential['spec']['type'], root: string, hints: { workspace?: string }): { provider: string; fields: Record<string, string> } {
  const j = (): Record<string, string> => { try { return JSON.parse(root) as Record<string, string>; } catch { return {}; } };
  if (type === 'github-token') return { provider: 'github', fields: { token: root.trim() } };
  if (type === 'git-https') { const x = j(); return { provider: 'git', fields: { host: x.host ?? '', username: x.username ?? '', token: x.token ?? '' } }; }
  if (type === 'bitbucket-token') { const x = j(); return { provider: 'bitbucket', fields: { workspace: hints.workspace ?? x.username ?? 'workspace', ...(x.username ? { username: x.username } : {}), token: x.token ?? root.trim() } }; }
  throw new CliCredsError(400, `a ${type} credential has no stored form here`);
}

export interface CliCredsOptions {
  workspace: string;
  store: StateStore;
  settings: () => Settings;
  helper: () => HostHelper | undefined;
  /** The helper of a person who ran `dop connect` (DOP_PERSON_HELPER): their sign-ins, when dop runs as another user. */
  personHelper?: () => HostHelper | undefined;
  /** Who dop runs as (runContext()): the words of the card when it is not the person. */
  runAs?: RunContext;
  /** The stored connections: Store a copy saves the value there; reach reads a stored credential's value. */
  connections?: {
    save(i: { name: string; provider: string; fields: Record<string, unknown> }, by: string, roles?: string[]): unknown;
    has(name: string): boolean;
    secret(name: string, type: Credential['spec']['type'], usedFor: string): string;
  };
  /** Every value read for reach or a copy is added here at once (the redactor of the log and the pages). */
  redact?: (v: string) => void;
  /** data/<profile>/cli-creds.json; none: in memory (tests). */
  statePath?: string;
  fetch?: ReachFetch;
  now?: () => number;
  log?: (s: string) => void;
}

export interface ItemView extends Omit<CliSignIn, 'credential'> {
  state: 'new' | Decision;
  /** The Credential it would be (or is) by name, and whether such a Credential is there now. */
  credentialName?: string;
  credentialType?: string;
  source?: string;
  exists: boolean;
  card?: number;
}

export class CliCredsService {
  private mem: CliFile = empty();
  private running: Promise<unknown> | undefined;
  /** The person's helper as last seen (in memory: it comes and goes). */
  private person: { at: number; online: boolean; user?: string; shared?: number; why?: string } | undefined;
  private timer: NodeJS.Timeout | undefined;
  constructor(private readonly o: CliCredsOptions) {}
  private now(): number { return (this.o.now ?? Date.now)(); }
  private file(): CliFile {
    if (!this.o.statePath) return this.mem;
    try { const t = profileFile(this.o.statePath).read(); return t !== undefined ? { ...empty(), ...JSON.parse(t) as Partial<CliFile> } : empty(); } catch { return empty(); }
  }
  private save(f: CliFile): void {
    if (!this.o.statePath) { this.mem = f; return; }
    mkdirSync(dirname(this.o.statePath), { recursive: true, mode: 0o700 });
    profileFile(this.o.statePath).write(JSON.stringify(f, null, 2));
  }
  private ws(): string { return this.o.workspace; }
  private credentials(): { name: string; spec: Credential['spec']; doc: Doc }[] {
    return this.o.settings().catalogue.ofKind('Credential').filter((e) => e.resource && e.workspace === this.ws())
      .map((e) => ({ name: e.name, spec: (e.resource as Credential).spec, doc: e.resource as unknown as Doc }));
  }
  private credential(name: string): { name: string; spec: Credential['spec']; doc: Doc } | undefined { return this.credentials().find((c) => c.name === name); }

  /**
   * Where sign-ins are read and values asked: the person's own helper when one is configured (dop runs as another
   * user), else the host helper (dop on the person's machine, as them). None: nothing is scanned, a reference unusable.
   */
  private src(): HostHelper | undefined { return this.o.personHelper?.() ?? this.o.helper(); }
  hasHelper(): boolean { return !!this.src(); }

  /** Ask the person's helper whether it runs (Health: "helper offline"). */
  async ping(): Promise<void> {
    const h = this.o.personHelper?.();
    if (!h) { this.person = undefined; return; }
    try { const x = h.hello ? await h.hello() : { user: '?' }; this.person = { at: this.now(), online: true, user: x.user, ...(x.shared !== undefined ? { shared: x.shared } : {}) }; }
    catch (e) { this.person = { at: this.now(), online: false, why: (e as Error).message.slice(0, 300) }; }
  }
  /** Before a read of the page: the person's helper asked again when the last answer is older than 15 s. */
  async fresh(now = false): Promise<void> { if (this.o.personHelper?.() && (now || !this.person || this.person.at + 15_000 < this.now())) await this.ping(); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  /** The scan at start: in the background, once; a failure is logged, never fatal. Then the person's helper and the copies, now and then. */
  start(): void {
    if (this.o.personHelper?.()) {
      this.timer = setInterval(() => { void this.ping().then(() => this.verify()).catch(() => undefined); }, 60_000);
      this.timer.unref?.();
    }
    if (!this.src()) { this.running = this.verify().catch(() => undefined); return; }
    this.running = this.ping().then(() => this.scan(false)).then((r) => this.o.log?.(`sign-ins found on this machine: ${r.items.length}${r.denied.length ? `, the keychain denied ${r.denied.join(', ')}` : ''}${r.passed.length ? `, not asked (denied before) ${r.passed.join(', ')}` : ''}`),
      (e: unknown) => this.o.log?.(`sign-ins of this machine: not scanned (${(e as Error).message.slice(0, 200)})`)).then(() => this.verify()).catch(() => undefined);
  }
  /** The scan at start, for tests and the API's first read: done when it is. */
  async ready(): Promise<void> { await this.running; }

  /** Same source as a connected credential: the same CLI, host and account, or the same git host or netrc machine. */
  private static sameSource(a: Credential['spec']['source'], b: Credential['spec']['source']): boolean { return sameSource(a, b); }
  private static sourceOf(i: CliSignIn): Credential['spec']['source'] | undefined { return (i.credential?.spec as Credential['spec'] | undefined)?.source; }
  /** The key of the scan step that would have found a source: denied or passed over, its absence says nothing. */
  private static stepKey(s: NonNullable<Credential['spec']['source']>): string { return s.cli ?? (s['git-credential'] ? `git-credential:${s['git-credential']}` : 'netrc'); }

  /**
   * Ask the CLIs again (`force`: also those a keychain denied before). New findings with no decision become a new card;
   * connected sign-ins that are not there any more are marked source gone.
   */
  async scan(force: boolean, by = 'dop'): Promise<CliScan> {
    const h = this.src();
    if (!h) throw new CliCredsError(404, `nothing to scan here: ${this.note() ?? 'dop reads the sign-ins of your CLIs when it runs on your machine (dop local up --discover)'}`);
    const f0 = this.file();
    let r: CliScan;
    try { r = await h.cliScan({ skip: force ? [] : Object.keys(f0.denied) }); } catch (e) {
      const why = (e as Error).message;
      const fe = this.file();
      fe.scanError = { at: this.now(), why };
      this.save(fe);
      throw new CliCredsError(/another user|offline/.test(why) ? 409 : 503, why);
    }
    const f = this.file();
    delete f.scanError;
    const now = this.now();
    if (force) f.denied = {};
    for (const d of r.denied) f.denied[d] = now;
    f.scan = r;
    // the cards: findings nobody decided on and that are not connected already; the new ones make a new card
    const creds = this.credentials();
    const connectedAlready = (i: CliSignIn) => creds.some((c) => CliCredsService.sameSource(c.spec.source, CliCredsService.sourceOf(i)) && !!CliCredsService.sourceOf(i));
    for (const i of r.items) if (!f.decisions[i.id] && connectedAlready(i)) f.decisions[i.id] = { state: 'connected', at: now, by: 'dop', credential: creds.find((c) => CliCredsService.sameSource(c.spec.source, CliCredsService.sourceOf(i)))!.name };
    const open = (id: string) => !f.decisions[id] && r.items.some((x) => x.id === id);
    for (const c of f.cards) c.items = c.items.filter(open);
    f.cards = f.cards.filter((c) => c.items.length);
    const carded = new Set(f.cards.flatMap((c) => c.items));
    const fresh = r.items.filter((i) => open(i.id) && !carded.has(i.id)).map((i) => i.id);
    if (fresh.length) f.cards.push({ id: f.next++, at: now, items: fresh });
    // source gone: a connected reference whose sign-in this scan asked for and did not find
    const asked = new Set([...r.denied, ...r.passed]);
    for (const c of creds) {
      if (!referenceSource(c.spec.source)) { delete f.gone[c.name]; continue; }
      const src = c.spec.source!;
      if (asked.has(CliCredsService.stepKey(src))) continue;
      const there = r.items.some((i) => CliCredsService.sameSource(src, CliCredsService.sourceOf(i)));
      if (there) delete f.gone[c.name];
      else if (!f.gone[c.name]) f.gone[c.name] = { at: now, why: `${describeSource(src)} was not found on this machine at the last scan (signed out, or removed)` };
    }
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'cli-creds.scanned', data: { workspace: this.ws(), found: r.items.length, new: fresh.length, denied: r.denied, passed: r.passed, gone: Object.keys(f.gone), force } });
    return r;
  }

  private itemView(f: CliFile, i: CliSignIn): ItemView {
    const { credential, ...rest } = i;
    const d = f.decisions[i.id];
    const name = d?.credential ?? (credential ? String((credential.metadata as Doc).name) : undefined);
    const spec = credential?.spec as Credential['spec'] | undefined;
    const card = f.cards.find((c) => c.items.includes(i.id))?.id;
    const src = describeSource(spec?.source) ?? (spec?.fromHostConfig ? `${spec.fromHostConfig.tool} · ${spec.fromHostConfig.context ?? spec.fromHostConfig.profile ?? ''}` : undefined);
    return { ...rest, state: d?.state ?? 'new', ...(name ? { credentialName: name } : {}), ...(spec ? { credentialType: spec.type } : {}), ...(src ? { source: src } : {}), exists: !!name && !!this.credential(name), ...(card ? { card } : {}) };
  }

  /** Everything for Connections → Found on this machine: the findings with their state, the open cards, what was skipped. */
  view(o: { canConnect: boolean }) {
    const f = this.file();
    const items = (f.scan?.items ?? []).map((i) => this.itemView(f, i));
    const note = this.note(f);
    return {
      helper: this.hasHelper(), at: f.scan?.at ?? null, items, cards: this.cardsOf(f, items), skipped: f.scan?.skipped ?? [],
      ...(note ? { note } : {}), ...(this.o.runAs ? { runAs: { user: this.o.runAs.user, container: this.o.runAs.container, service: this.o.runAs.service } } : {}),
      personHelper: this.o.personHelper?.() ? { configured: true, ...(this.person ?? { online: null }) } : { configured: false },
      ...(f.scanError ? { scanError: f.scanError } : {}),
      stale: Object.entries(f.stale ?? {}).map(([credential, x]) => ({ credential, ...x })),
      denied: Object.keys(f.denied), canConnect: o.canConnect, gone: Object.entries(f.gone).map(([credential, g]) => ({ credential, ...g })),
    };
  }
  /**
   * Plain words when dop cannot see the person's sign-ins: it runs as another user (a service account), in a
   * container without a host helper, or the person's helper is offline. Undefined when it reads them as the person.
   */
  note(f: CliFile = this.file()): string | undefined {
    const r = this.o.runAs;
    const who = r ? `dop runs as user ${r.user}${r.container ? ' in a container' : ''}` : 'dop runs as its own user';
    const connect = 'run dop connect in your own terminal, as yourself: it shares your sign-ins through your own helper (dop helper), or stores a copy if you choose';
    if (this.o.personHelper?.()) {
      if (this.person && !this.person.online) return `${who}; your sign-ins come from your own helper, and it is offline: start it again (dop helper, or dop helper --install), or ${connect}`;
      return undefined;
    }
    if (f.scanError && /another user/.test(f.scanError.why)) return `${who}; ${f.scanError.why}`;
    if (!this.o.helper()) return `${who}${r?.container ? ', without a host helper' : ''}; your gh, git, glab and ~/.netrc sign-ins are in your own account, which dop does not read: ${connect}`;
    if (r?.service) return `${who}, a service account: what it finds here are the sign-ins of ${r.user}, not yours. Your own are in your account: ${connect}`;
    return undefined;
  }

  private cardsOf(f: CliFile, items: ItemView[]) {
    return f.cards.map((c) => ({ id: c.id, at: c.at, items: c.items.map((id) => items.find((x) => x.id === id)).filter((x): x is ItemView => !!x && x.state === 'new') })).filter((c) => c.items.length);
  }
  /** The cards of the Inbox (Needs you): each with its findings, names only. */
  inbox(o: { canConnect: boolean }) {
    const f = this.file();
    const stale = Object.entries(f.stale ?? {}).filter(([n]) => this.credential(n)).map(([credential, x]) => ({ id: `stale:${credential}`, at: x.at, stale: true as const, credential, service: x.service ?? 'The', why: x.why, fix: 'run dop connect again in your terminal (as yourself): it stores the new sign-in in place of this one', items: [] as ItemView[], canConnect: o.canConnect }));
    if (!f.cards.length) return stale;
    const items = (f.scan?.items ?? []).map((i) => this.itemView(f, i));
    return [...this.cardsOf(f, items).map((c) => ({ ...c, canConnect: o.canConnect, ...(this.note(f) ? { note: this.note(f) } : {}) })), ...stale];
  }

  private pick(f: CliFile, ids: unknown): CliSignIn[] {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every((x) => typeof x === 'string')) throw new CliCredsError(400, 'ids: the findings to act on');
    const all = f.scan?.items ?? [];
    return (ids as string[]).map((id) => { const i = all.find((x) => x.id === id); if (!i) throw new CliCredsError(404, `${id}: not in the last scan (Scan again)`); return i; });
  }
  private dropFromCards(f: CliFile, ids: string[]): void {
    for (const c of f.cards) c.items = c.items.filter((x) => !ids.includes(x));
    f.cards = f.cards.filter((c) => c.items.length);
  }

  /** A free name for a new credential: the proposed one, or with -2, -3 … when another credential has it. */
  private freeName(name: string): string {
    if (!this.o.settings().catalogue.find('Credential', name, this.ws())) return name;
    for (let n = 2; n < 100; n++) { const x = `${name.slice(0, 60)}-${n}`; if (!this.o.settings().catalogue.find('Credential', x, this.ws())) return x; }
    throw new CliCredsError(409, `${name}: no free name`);
  }

  /** Put a value into the stored connections, for a credential that cannot reach its source here. */
  private async storeCopy(name: string, spec: Credential['spec'], by: string, roles: string[], hints: { workspace?: string }, given?: string, replace = false): Promise<string> {
    if (!this.o.connections) throw new CliCredsError(409, 'this install has no credential store');
    let v: string;
    if (given !== undefined) v = given;
    else {
      const h = this.src();
      if (!h) throw new CliCredsError(409, 'Store a copy reads the value from your machine once: it needs dop running there (a host helper), or dop connect in your terminal');
      try { v = (await h.secret(spec.source!, spec.type)).value; } catch (e) { throw new CliCredsError(502, (e as Error).message); }
    }
    this.o.redact?.(v);
    const c = copyFields(spec.type, v, hints);
    for (const x of Object.values(c.fields)) if (x.length >= 6) this.o.redact?.(x);
    let conn = name;
    if (!replace) for (let n = 2; this.o.connections.has(conn) && n < 100; n++) conn = `${name.slice(0, 58)}-copy${n > 2 ? n : ''}`;
    this.o.connections.save({ name: conn, provider: c.provider, fields: c.fields }, by, roles);
    return conn;
  }

  /**
   * Connect the picked findings: a Credential by reference each (in force at once: a Credential is saved by anyone
   * signed in; giving it to an agent still waits for a second person). `copy`: those whose value is stored instead.
   */
  async connect(by: string, roles: string[], ids: unknown, copy: unknown = []): Promise<{ connected: { id: string; credential: string; status: string; proposal?: number; copy?: string }[]; failed: string[] }> {
    refuseSeat(by, 'connect a sign-in', roles);
    const f = this.file();
    const picked = this.pick(f, ids);
    const copies = new Set(Array.isArray(copy) ? copy.filter((x): x is string => typeof x === 'string') : []);
    const connected: { id: string; credential: string; status: string; proposal?: number; copy?: string }[] = [];
    const failed: string[] = [];
    for (const i of picked) {
      if (!i.credential) { failed.push(`${i.title}: ${i.cannot ?? 'nothing to connect'}`); continue; }
      if (f.decisions[i.id]?.state === 'connected' && f.decisions[i.id]?.credential && this.credential(f.decisions[i.id]!.credential!)) { failed.push(`${i.title}: connected already as ${f.decisions[i.id]!.credential}`); continue; }
      const doc = structuredClone(i.credential);
      const name = this.freeName(String((doc.metadata as Doc).name));
      doc.metadata = { ...(doc.metadata as Doc), name, workspace: this.ws() };
      const spec = doc.spec as Credential['spec'];
      let stored: string | undefined;
      try {
        if (copies.has(i.id) && referenceSource(spec.source)) {
          stored = await this.storeCopy(name, spec, by, roles, i.workspace ? { workspace: i.workspace } : {});
          const from = describeSource(spec.source)!;
          doc.spec = { ...spec, source: { store: stored } };
          doc.metadata = { ...(doc.metadata as Doc), annotations: { ...((doc.metadata as Doc).annotations as Doc ?? {}), 'dop.hypersurgery.dev/copied-from': from } };
        }
        const res = this.o.settings().save({ doc }, by, `connected ${i.title}, found on ${by}'s machine (${stored ? 'a stored copy' : 'by reference: nothing copied'})`);
        f.decisions[i.id] = { state: 'connected', at: this.now(), by, credential: name };
        connected.push({ id: i.id, credential: name, status: res.status, ...(res.status === 'proposed' ? { proposal: res.id } : {}), ...(stored ? { copy: stored } : {}) });
      } catch (e) { failed.push(`${i.title}: ${(e as Error).message}`); }
    }
    this.dropFromCards(f, connected.map((x) => x.id));
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'cli-creds.connected', data: { workspace: this.ws(), credentials: connected.map((x) => x.credential), copies: connected.filter((x) => x.copy).length, failed: failed.length } });
    return { connected, failed };
  }

  /** Not now (out of the Inbox, still listed here) or Never (hidden, never offered again until undone). */
  dismiss(by: string, roles: string[], ids: unknown, how: unknown): { dismissed: string[] } {
    refuseSeat(by, 'dismiss a sign-in', roles);
    if (how !== 'later' && how !== 'never') throw new CliCredsError(400, 'how: later or never');
    const f = this.file();
    const picked = this.pick(f, ids).filter((i) => f.decisions[i.id]?.state !== 'connected');
    for (const i of picked) f.decisions[i.id] = { state: how, at: this.now(), by };
    this.dropFromCards(f, picked.map((x) => x.id));
    this.save(f);
    this.o.store.audit({ actor: by, kind: `cli-creds.${how === 'later' ? 'not-now' : 'never'}`, data: { workspace: this.ws(), ids: picked.map((x) => x.id) } });
    return { dismissed: picked.map((x) => x.id) };
  }

  /** Undo Not now or Never: offered again (Connect here; the next scan puts it on a card). */
  undo(by: string, roles: string[], ids: unknown): { undone: string[] } {
    refuseSeat(by, 'change a sign-in decision', roles);
    const f = this.file();
    const picked = this.pick(f, ids).filter((i) => f.decisions[i.id] && f.decisions[i.id]!.state !== 'connected');
    for (const i of picked) delete f.decisions[i.id];
    if (picked.length) f.cards.push({ id: f.next++, at: this.now(), items: picked.map((x) => x.id) });
    this.save(f);
    return { undone: picked.map((x) => x.id) };
  }

  /** Store a copy of a connected reference: its value into the stored connections, the credential's source to it. */
  async copy(by: string, roles: string[], credential: string): Promise<{ credential: string; connection: string; status: string }> {
    refuseSeat(by, 'store a copy', roles);
    const c = this.credential(credential);
    if (!c) throw new CliCredsError(404, `no credential ${credential}`);
    if (!referenceSource(c.spec.source)) throw new CliCredsError(409, `${credential} is not a reference to a sign-in of your machine`);
    const from = describeSource(c.spec.source)!;
    const conn = await this.storeCopy(credential, c.spec, by, roles, {});
    const doc = structuredClone(c.doc);
    const { writeRepositories: _w, ...spec } = c.spec;
    doc.spec = { ...spec, source: { store: conn } };
    const meta = doc.metadata as Doc;
    doc.metadata = { ...meta, annotations: { ...((meta.annotations as Doc) ?? {}), 'dop.hypersurgery.dev/copied-from': from } };
    const res = this.o.settings().save({ doc }, by, `stored a copy of ${from}: the copy is used from now on, a rotation there is not followed`);
    const f = this.file();
    delete f.gone[credential];
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'cli-creds.copied', data: { workspace: this.ws(), credential, connection: conn, from } });
    return { credential, connection: conn, status: res.status };
  }

  /** The value of a credential for a read-only call of ours (reach): from its source now, added to the redactor. */
  private async value(c: { name: string; spec: Credential['spec'] }): Promise<string> {
    let v: string;
    if (referenceSource(c.spec.source)) {
      const h = this.src();
      if (!h) throw new CliCredsError(409, `source not reachable here: ${describeSource(c.spec.source)} is a sign-in of your machine and no host helper runs here`);
      try { v = (await h.secret(c.spec.source!, c.spec.type)).value; } catch (e) { throw new CliCredsError(502, (e as Error).message); }
    } else if (c.spec.source?.store && this.o.connections) {
      try { v = this.o.connections.secret(c.spec.source.store, c.spec.type, `reach:${c.name}`); } catch (e) { throw new CliCredsError(409, (e as Error).message); }
    } else throw new CliCredsError(409, `${c.name}: its value is not where dop can read it for a check`);
    this.o.redact?.(v);
    return v;
  }

  /** The repositories and organisations a git credential reaches: GET calls only; names kept, no value. */
  async reach(by: string, credential: string, fresh = false): Promise<Reach & { write: string[] }> {
    const c = this.credential(credential);
    if (!c) throw new CliCredsError(404, `no credential ${credential}`);
    if (!['github-token', 'git-https', 'bitbucket-token'].includes(c.spec.type)) throw new CliCredsError(400, `${credential}: only git credentials (github-token, git-https, bitbucket-token) list what they reach`);
    const f = this.file();
    const write = c.spec.writeRepositories ?? [];
    if (!fresh && f.reach[credential]) return { ...f.reach[credential]!, write };
    const v = await this.value(c);
    const fetchFn: ReachFetch = this.o.fetch ?? ((url, init) => fetch(url, init) as ReturnType<ReachFetch>);
    const r = await credentialReach(c.spec.type, v, c.spec.source, fetchFn, this.now());
    if (r.note && /did not accept/.test(r.note) && this.copiedFrom(c)) this.markStale(c.name, `${r.service} did not accept the stored copy (checked just now)`, r.service);
    const g = this.file();
    g.reach[credential] = r;
    this.save(g);
    this.o.store.audit({ actor: by, kind: 'cli-creds.reach', data: { workspace: this.ws(), credential, service: r.service, repos: r.repos.length, orgs: r.orgs.length } });
    return { ...r, write };
  }

  /** The repositories git may push to with this credential (a reference): none = read-only. */
  setWrite(by: string, roles: string[], credential: string, repos: unknown): { credential: string; write: string[]; status: string; proposal?: number } {
    refuseSeat(by, 'change what a credential may write', roles);
    const c = this.credential(credential);
    if (!c) throw new CliCredsError(404, `no credential ${credential}`);
    if (!referenceSource(c.spec.source)) throw new CliCredsError(409, `${credential}: write per repository is for credentials by reference (a stored token is limited by its own scopes)`);
    if (!Array.isArray(repos) || repos.length > 500 || !repos.every((x) => typeof x === 'string')) throw new CliCredsError(400, 'repos: owner/name each');
    const write = [...new Set((repos as string[]).map((x) => x.trim()).filter(Boolean))].sort();
    const doc = structuredClone(c.doc);
    const { writeRepositories: _w, ...spec } = c.spec;
    doc.spec = write.length ? { ...spec, writeRepositories: write } : spec;
    const res = this.o.settings().save({ doc }, by, write.length ? `git may push to ${write.length} repositor${write.length === 1 ? 'y' : 'ies'} with ${credential}` : `${credential} is read-only again`);
    return { credential, write, status: res.status, ...(res.status === 'proposed' ? { proposal: res.id } : {}) };
  }

  /** For the Credentials page: where each credential's value comes from, whether that source is gone, what it reaches. */
  states(): Record<string, { source?: string; reference: boolean; gone?: { at: number; why: string }; copiedFrom?: string; write: number; reach?: { at: number; repos: number; orgs: number; service: string }; offline?: string; stale?: { at: number; why: string }; expires?: string }> {
    const f = this.file();
    const out: ReturnType<CliCredsService['states']> = {};
    for (const c of this.credentials()) {
      const ref = !!referenceSource(c.spec.source);
      const ann = ((c.doc.metadata as Doc).annotations as Record<string, string> | undefined) ?? {};
      const copied = ann['dop.hypersurgery.dev/copied-from'];
      if (!ref && !copied) continue;
      const r = f.reach[c.name];
      const src = describeSource(c.spec.source);
      const offline = ref && this.o.personHelper?.() && this.person && !this.person.online ? this.person.why ?? 'helper offline' : undefined;
      const stale = !ref ? f.stale?.[c.name] : undefined;
      const exp = !ref ? f.expires?.[c.name] : undefined;
      out[c.name] = { ...(src ? { source: src } : {}), reference: ref, ...(f.gone[c.name] && ref ? { gone: f.gone[c.name] } : {}), ...(copied ? { copiedFrom: copied } : {}), write: (c.spec.writeRepositories ?? []).length,
        ...(r ? { reach: { at: r.at, repos: r.repos.length, orgs: r.orgs.length, service: r.service } } : {}), ...(offline ? { offline } : {}), ...(stale ? { stale: { at: stale.at, why: stale.why } } : {}), ...(exp ? { expires: exp } : {}) };
    }
    return out;
  }

  /** Health lines: each credential whose source is gone, whose helper is offline, or whose copy no longer works. */
  health(): { credential: string; at: number; why: string; kind?: 'gone' | 'offline' | 'stale' }[] {
    const st = this.states();
    const out: { credential: string; at: number; why: string; kind?: 'gone' | 'offline' | 'stale' }[] = [];
    for (const [credential, s] of Object.entries(st)) {
      if (s.offline) out.push({ credential, at: this.person?.at ?? this.now(), why: `helper offline → ${s.source ?? credential} unavailable: ${s.offline}`, kind: 'offline' });
      else if (s.gone) out.push({ credential, at: s.gone.at, why: s.gone.why, kind: 'gone' });
      if (s.stale) out.push({ credential, at: s.stale.at, why: `sign-in no longer works: ${s.stale.why}; run dop connect again`, kind: 'stale' });
    }
    return out;
  }

  private copiedFrom(c: { doc: Doc }): string | undefined { return (((c.doc.metadata as Doc).annotations as Record<string, string> | undefined) ?? {})[COPIED]; }
  private markStale(credential: string, why: string, service?: string): void {
    const f = this.file();
    if (f.stale?.[credential]) return;
    f.stale = { ...(f.stale ?? {}), [credential]: { at: this.now(), why, ...(service ? { service } : {}) } };
    this.save(f);
    this.o.store.audit({ actor: 'dop', kind: 'cli-creds.stale', data: { workspace: this.ws(), credential, why } });
    this.o.log?.(`${credential}: the stored copy no longer works (${why}): an Inbox card asks for dop connect again`);
  }

  /**
   * Check the stored copies (each at most every 6 hours, `force`: now): one GET of the account; 401/403 or a known
   * expiry in the past makes it stale (Inbox: "… sign-in no longer works: run dop connect again").
   */
  async verify(force = false): Promise<string[]> {
    if (!this.o.connections) return [];
    const marked: string[] = [];
    const fetchFn: ReachFetch = this.o.fetch ?? ((url, init) => fetch(url, init) as ReturnType<ReachFetch>);
    for (const c of this.credentials()) {
      if (referenceSource(c.spec.source) || !c.spec.source?.store || !this.copiedFrom(c)) continue;
      const f = this.file();
      if (f.stale?.[c.name]) continue;
      const exp = f.expires?.[c.name];
      if (exp && Date.parse(exp) <= this.now()) { this.markStale(c.name, `it ended on ${exp.slice(0, 10)}`); marked.push(c.name); continue; }
      if (!force && (f.checked?.[c.name] ?? 0) + CHECK_EVERY > this.now()) continue;
      let v: string;
      try { v = this.o.connections.secret(c.spec.source.store, c.spec.type, `check:${c.name}`); } catch { continue; }
      this.o.redact?.(v);
      const r = await credentialCheck(c.spec.type, v, undefined, fetchFn);
      const g = this.file();
      g.checked = { ...(g.checked ?? {}), [c.name]: this.now() };
      this.save(g);
      if (!r.ok) { this.markStale(c.name, `${r.service ?? 'the service'} answered ${r.status} to the stored copy`, r.service); marked.push(c.name); }
    }
    return marked;
  }

  /**
   * `dop connect` in the person's own terminal chose "Store a copy in dop": the findings of their scan (names only)
   * and the value of each, read there by them. Each becomes a Credential with a stored copy (encrypted in dop's
   * store); one that exists from an earlier dop connect gets the new value (and is not stale any more).
   */
  async upload(by: string, roles: string[], items: unknown, values: unknown): Promise<{ connected: { id: string; credential: string; status: string; copy: string; replaced: boolean }[]; failed: string[] }> {
    refuseSeat(by, 'store a copy', roles);
    if (!Array.isArray(items) || !items.length || items.length > 50) throw new CliCredsError(400, 'items: the findings of dop connect');
    if (!values || typeof values !== 'object') throw new CliCredsError(400, 'values: the value of each finding, by id');
    const vals = values as Record<string, unknown>;
    const connected: { id: string; credential: string; status: string; copy: string; replaced: boolean }[] = [];
    const failed: string[] = [];
    for (const raw of items as CliSignIn[]) {
      const id = typeof raw?.id === 'string' ? raw.id : '';
      const title = typeof raw?.title === 'string' ? raw.title.slice(0, 200) : id;
      const doc = raw?.credential;
      const spec = doc?.spec as Credential['spec'] | undefined;
      const v = vals[id];
      if (!id || !doc || !spec || !referenceSource(spec.source) || typeof v !== 'string' || !v) { failed.push(`${title || '?'}: not a sign-in dop connect can store`); continue; }
      if (!['github-token', 'git-https', 'bitbucket-token'].includes(spec.type)) { failed.push(`${title}: ${spec.type} is not stored this way`); continue; }
      this.o.redact?.(v);
      const from = describeSource(spec.source)!;
      try {
        const existing = this.credentials().find((c) => this.copiedFrom(c) === from && c.spec.source?.store);
        let name: string, conn: string, res: { status: string };
        if (existing) {
          name = existing.name;
          conn = await this.storeCopy(existing.spec.source!.store!, spec, by, roles, raw.workspace ? { workspace: raw.workspace } : {}, v, true);
          res = { status: 'running' };
        } else {
          name = this.freeName(String((doc.metadata as Doc)?.name ?? 'sign-in').replace(/[^a-z0-9-]/g, '-').slice(0, 60));
          conn = await this.storeCopy(name, spec, by, roles, raw.workspace ? { workspace: raw.workspace } : {}, v);
          const { writeRepositories: _w, ...rest } = spec;
          const d: Doc = { apiVersion: (doc as Doc).apiVersion ?? 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name, workspace: this.ws(), annotations: { [COPIED]: from, 'dop.hypersurgery.dev/found-on': `${by}'s own account (dop connect)` } }, spec: { ...rest, source: { store: conn } } };
          res = this.o.settings().save({ doc: d }, by, `stored a copy of ${from} from dop connect (${by}'s own terminal): the copy is used, a rotation there is not followed until dop connect again`);
        }
        const f = this.file();
        if (f.stale) delete f.stale[name];
        if (f.checked) delete f.checked[name];
        if (typeof raw.expires === 'string' && Number.isFinite(Date.parse(raw.expires))) f.expires = { ...(f.expires ?? {}), [name]: new Date(raw.expires).toISOString() };
        else if (f.expires) delete f.expires[name];
        this.save(f);
        connected.push({ id, credential: name, status: res.status, copy: conn, replaced: !!existing });
      } catch (e) { failed.push(`${title}: ${(e as Error).message}`); }
    }
    this.o.store.audit({ actor: by, kind: 'cli-creds.uploaded', data: { workspace: this.ws(), credentials: connected.map((x) => x.credential), replaced: connected.filter((x) => x.replaced).length, failed: failed.length } });
    return { connected, failed };
  }
}
