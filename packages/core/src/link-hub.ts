/**
 * dop link, core's side (SPEC §9.1.9, docs/link.md): the links of one profile's people, and the commands of their
 * tasks that run on their laptops.
 *
 * - A link belongs to one person in one profile, made by `dop link` signed in as that person (a device session, never
 *   an API or MCP token). It offers credentials by NAME (`kubectl:prod`, `aws:dev`): dop never gets a value.
 * - `hello` registers the link with a fresh Ed25519 session key the laptop holds in memory only; `poll` (the laptop's
 *   long poll, outbound, no port on the laptop), `report` and `bye` are signed with it (the Cluster Agent's scheme,
 *   tag `dl1`: time ± 5 min, a nonce once). A second `dop link` of the same person replaces the first.
 * - Online while the laptop polls: Ctrl+C or closing the terminal says `bye`, or drops the poll's connection, and the
 *   link is offline at once; a laptop that just vanished is offline after 40 s. Offline, every command for it is
 *   refused and the ones waiting fail.
 * - The registry (who, which laptop, which credential NAMES, which device session, online or not, last seen) is kept in
 *   the profile's `links.json`, never a key or a value. After a restart of core a link that was online shows
 *   "reconnecting" for 90 s: its laptop says hello again by itself, and a task waits for that instead of failing.
 * - A W1 or higher command waits on the laptop for the person's yes in the terminal (after the policy allowed it:
 *   an extra check by the person, never instead of the policy's approvers). Audited as link.approved / link.refused.
 * - An admin (or the person) ends a link in Settings → People: the laptop stops, audited as link.ended.
 * - `run`: a command (or an ssh_run to a pinned host) of a task of person X with a credential X's link offers. Only X's
 *   link, never another person's, unless X's colleague delegated that credential to X (below). Audited without
 *   values: who, which credential, which task and step, the command (redacted), the exit code and the size of the result.
 * - `copy`: a short-lived copy of a credential for ONE step of a worker (AWS STS, a kube exec-plugin or TokenRequest
 *   token, an SSH certificate of the person's CA), minted on the laptop after the person's yes in the terminal.
 *   Returned to the caller only, never kept here; audited as link.copied (kind, expiry: no value).
 * - Delegation (off by default, Policy links.delegation): a person lets named colleagues' tasks use one of their link
 *   credentials for at most 24 h. Every use asks the owner's terminal, whatever the tier; revocable; audited
 *   (link.delegated, link.revoked, and link.run / link.copied with `for`).
 */
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { profileFile } from '@devops-operator/state';
import {
  checkLinkArgv, checkLinkSsh, isLinkTool, linkCanonical, linkNeedsApproval, LINK_APPROVE_MS, LINK_DEFAULT_TIMEOUT_MS, LINK_MAX_CREDENTIALS, LINK_MAX_STDERR, LINK_MAX_STDIN,
  LINK_MAX_STDOUT, LINK_MAX_TIMEOUT_MS, LINK_OFFLINE_MS, LINK_POLL_MS, LINK_RECONNECT_MS, LINK_SESSION_MS, parseLinkId, capText,
  checkLinkCopy, linkCopyOk, LINK_SERVICE_ACCOUNT,
  type LinkCopy, type LinkCredential, type LinkJob, type LinkResult, type LinkSshTarget,
} from './link-kit.js';
import { makeRedactor, type Redactor } from './redact.js';
import type { RunResult } from './run.js';

const SKEW_MS = 5 * 60_000;
const LAPTOP = /^[\p{L}\p{N}][\p{L}\p{N} ._@'’()-]{0,62}$/u;

export class LinkError extends Error {
  constructor(readonly status: number, message: string, readonly code: 'offline' | 'not-offered' | 'refused' | 'unknown' | 'bad' = 'refused') { super(message); }
}

interface Waiting { job: LinkJob; person: string; at: number; resolve: (r: LinkResult) => void; timer: ReturnType<typeof setTimeout> }

interface LinkRec {
  id: string;
  person: string;
  /** The device session that made it (Settings → Devices): the same session must poll. */
  session: string;
  device: string;
  laptop: string;
  key: string;
  until: number;
  since: number;
  lastPoll: number;
  polling: boolean;
  offline?: { at: number; why: string };
  /** Loaded after a restart of core: until then its laptop may say hello again (nothing waits on it before that). */
  reconnecting?: number;
  /** Ended in dop by a person (Settings → People): the laptop stops instead of linking again. */
  endedBy?: string;
  credentials: LinkCredential[];
  clis: { name: string; version?: string }[];
  queue: LinkJob[];
  wake?: () => void;
  runs: number;
}

export interface LinkView {
  laptop: string;
  device: string;
  state: 'online' | 'offline' | 'reconnecting';
  since: number;
  lastSeen: number;
  why?: string;
  credentials: { id: string; tool: string; name: string; detail?: string }[];
  clis: { name: string; version?: string }[];
  runs: number;
}

export interface LinkHubOptions {
  workspace: string;
  audit: (actor: string, kind: string, data: Record<string, unknown>) => void;
  now?: () => number;
  log?: (s: string) => void;
  /** The long poll's wait (tests). */
  pollMs?: number;
  /** Is the device session that made a link still live (Settings → Devices can end it)? Without it: yes. */
  alive?: (person: string, session: string) => boolean;
  /** The registry file of the profile (`links.json`: names only, no key); without it the links live in memory only. */
  path?: string;
  /** May people delegate their link credentials (Policy links.delegation)? Without it: no. */
  delegation?: () => boolean;
}

/** The longest a delegation lasts. */
export const LINK_DELEGATION_MAX_H = 24;

/** A person lets named colleagues' tasks use one of their link credentials for a while; each use asks them. */
export interface LinkDelegation {
  id: string;
  /** The person whose laptop holds the credential. */
  owner: string;
  credential: string;
  to: string[];
  at: number;
  until: number;
  why?: string;
  revoked?: { at: number; by: string };
}

/** One link in links.json: what dop shows of it, never its session key. */
interface StoredLink {
  id: string; person: string; session: string; device: string; laptop: string; since: number; lastSeen: number; until: number;
  credentials: LinkCredential[]; clis: { name: string; version?: string }[]; runs: number;
  offline?: { at: number; why: string }; endedBy?: string;
}

/** Who asks for a command, for the audit and the laptop's terminal. */
export interface LinkAsk {
  task?: string; step?: string; tier?: string; stdin?: string; timeoutMs?: number; signal?: AbortSignal; redact?: Redactor;
  /** Asked from a conversation (chat id), for the audit. */
  chat?: string;
  /** ssh_run: the host of the ToolServer, its pinned keys (and its jump host); `argv` is the command on the host. */
  ssh?: LinkSshTarget;
}

/** What the operator needs of the links (tests give their own). */
export interface LinkRunner {
  /** The link of `person` is online and offers `credential`. */
  offers(person: string, credential: string): boolean;
  run(person: string, credential: string, argv: string[], ask?: LinkAsk): Promise<LinkRunResult>;
  /** A short-lived copy of `credential` for one step (never kept); refused (LinkError) when it cannot be one. */
  copy?(person: string, credential: string, ask?: LinkAsk & { serviceAccount?: string }): Promise<LinkCopy>;
}

/** A command's result, and where it ran: the laptop, and whose it is when a colleague delegated the credential. */
export type LinkRunResult = RunResult & { laptop?: string; owner?: string };

/** The links of one profile. */
export class LinkHub implements LinkRunner {
  private readonly links = new Map<string, LinkRec>();
  private readonly nonces = new Map<string, number>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly redact = makeRedactor();
  /** Set by serve once the device sessions are known (LinkHubOptions.alive). */
  alive?: (person: string, session: string) => boolean;
  /** Told when a person's link says hello (a task waiting for a reconnecting link). */
  private readonly comers = new Set<(person: string) => void>();
  private savedAt = 0;
  private dels: LinkDelegation[] = [];

  constructor(private readonly o: LinkHubOptions) {
    if (o.alive) this.alive = o.alive;
    this.load();
  }

  // ---------------------------------------------------------------- the registry (links.json)
  /** After a restart: every link as it was; one that was online is "reconnecting" until its laptop says hello. */
  private load(): void {
    if (!this.o.path) return;
    let list: StoredLink[] = [];
    try {
      const t = profileFile(this.o.path).read();
      const j = t ? (JSON.parse(t) as { links?: StoredLink[]; delegations?: LinkDelegation[] }) : {};
      list = j.links ?? [];
      this.dels = (j.delegations ?? []).filter((d) => d && typeof d.id === 'string' && typeof d.owner === 'string' && typeof d.credential === 'string' && Array.isArray(d.to) && typeof d.until === 'number');
    } catch (e) { this.o.log?.(`link: ${this.o.path} not read: ${(e as Error).message}`); return; }
    for (const x of list) {
      if (!x || typeof x.person !== 'string' || typeof x.id !== 'string') continue;
      const l: LinkRec = { id: x.id, person: x.person, session: x.session, device: x.device, laptop: x.laptop, key: '', until: x.until, since: x.since, lastPoll: x.lastSeen,
        polling: false, credentials: Array.isArray(x.credentials) ? x.credentials : [], clis: Array.isArray(x.clis) ? x.clis : [], queue: [], runs: x.runs ?? 0,
        ...(x.offline ? { offline: x.offline } : { reconnecting: this.now + LINK_RECONNECT_MS }), ...(x.endedBy ? { endedBy: x.endedBy } : {}) };
      this.links.set(l.person, l);
    }
  }
  private save(): void {
    if (!this.o.path) return;
    const links: StoredLink[] = [...this.links.values()].map((l) => ({
      id: l.id, person: l.person, session: l.session, device: l.device, laptop: l.laptop, since: l.since, lastSeen: l.lastPoll, until: l.until,
      credentials: l.credentials, clis: l.clis, runs: l.runs, ...(l.offline ? { offline: l.offline } : {}), ...(l.endedBy ? { endedBy: l.endedBy } : {}),
    }));
    // a delegation that ended more than a week ago is forgotten (the audit keeps it)
    this.dels = this.dels.filter((d) => Math.max(d.until, d.revoked?.at ?? 0) > this.now - 7 * 86_400_000);
    try { profileFile(this.o.path).write(JSON.stringify({ v: 1, links, delegations: this.dels }, null, 2)); this.savedAt = this.now; } catch (e) { this.o.log?.(`link: ${this.o.path} not written: ${(e as Error).message}`); }
  }

  private get now(): number { return (this.o.now ?? Date.now)(); }
  private audit(actor: string, kind: string, data: Record<string, unknown>): void {
    try { this.o.audit(actor, kind, { workspace: this.o.workspace, ...data }); } catch (e) { this.o.log?.(`link: audit ${kind} not written: ${(e as Error).message}`); }
  }

  private online(l: LinkRec): boolean { return !l.offline && !l.reconnecting && l.until > this.now && (l.polling || this.now - l.lastPoll < LINK_OFFLINE_MS); }
  private stateOf(l: LinkRec): LinkView['state'] { return this.online(l) ? 'online' : !l.offline && l.reconnecting ? 'reconnecting' : 'offline'; }
  /** A link silent too long is offline: said once, its waiting commands fail. */
  private sweep(l: LinkRec): void {
    if (!l.offline && this.alive && !this.alive(l.person, l.session)) { this.down(l, 'its terminal session was ended in dop (Settings → Devices)'); return; }
    if (!l.offline && l.reconnecting) {
      if (this.now >= l.reconnecting) this.down(l, `dop restarted, and the laptop did not link again in ${Math.round(LINK_RECONNECT_MS / 1000)} s`);
      return;
    }
    if (!l.offline && !this.online(l)) this.down(l, l.until <= this.now ? 'its session ended' : `no call from the laptop for ${Math.round(LINK_OFFLINE_MS / 1000)} s`);
  }
  private down(l: LinkRec, why: string, o: { keep?: boolean } = {}): void {
    if (l.offline) return;
    l.offline = { at: this.now, why };
    delete l.reconnecting;
    l.wake?.();
    for (const j of l.queue) this.finish(j.id, { id: j.id, code: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 0, refused: `the link went offline: ${why}` });
    l.queue = [];
    for (const [id, w] of this.waiting) if (w.person === l.person && id.startsWith(`${l.id}:`)) this.finish(id, { id, code: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: this.now - w.at, refused: `the link went offline: ${why}` });
    this.audit(l.person, 'link.offline', { person: l.person, laptop: l.laptop, why, runs: l.runs });
    // core stopping keeps the registry as it was: the next core shows the link reconnecting
    if (!o.keep) this.save();
  }
  private finish(id: string, r: LinkResult): void {
    const w = this.waiting.get(id);
    if (!w) return;
    clearTimeout(w.timer);
    this.waiting.delete(id);
    w.resolve(r);
  }

  // ---------------------------------------------------------------- the laptop's calls
  /** `dop link` signed in as `person` on device session `session`: the link of this person, new or replacing theirs. */
  hello(who: { person: string; session: string; device: string }, b: Record<string, unknown>): { link: string; until: number; pollSec: number; credentials: number } {
    const key = typeof b.sessionKey === 'string' ? b.sessionKey : '';
    if (Buffer.from(key, 'base64url').length !== 32) throw new LinkError(400, 'hello brings sessionKey: 32 bytes of Ed25519, base64url', 'bad');
    const laptop = typeof b.laptop === 'string' && LAPTOP.test(b.laptop.trim()) ? b.laptop.trim() : who.device;
    if (!Array.isArray(b.credentials)) throw new LinkError(400, 'hello brings credentials: the list the person selected (names only)', 'bad');
    if (b.credentials.length > LINK_MAX_CREDENTIALS) throw new LinkError(400, `at most ${LINK_MAX_CREDENTIALS} credentials on one link`, 'bad');
    const credentials: LinkCredential[] = [];
    for (const c of b.credentials as unknown[]) {
      const x = (c && typeof c === 'object' ? c : {}) as Partial<LinkCredential>;
      const p = typeof x.id === 'string' ? parseLinkId(x.id) : undefined;
      if (!p || !isLinkTool(x.tool) || x.tool !== p.tool) throw new LinkError(400, `credential ${String(JSON.stringify(x.id ?? c)).slice(0, 80)}: <tool>:<name> of ${['kubectl', 'aws', 'gcloud', 'gh', 'glab', 'ssh'].join(', ')}`, 'bad');
      if (credentials.some((y) => y.id === x.id)) continue;
      // a detail is a description; anything in it that looks like a secret is cut
      const detail = typeof x.detail === 'string' ? this.redact(x.detail).slice(0, 160) : undefined;
      credentials.push({ id: x.id as string, tool: p.tool, name: p.name, ...(detail ? { detail } : {}) });
    }
    const clis = (Array.isArray(b.clis) ? b.clis : []).slice(0, 20).flatMap((c: unknown) => {
      const x = c as { name?: unknown; version?: unknown } | null;
      return typeof x?.name === 'string' && /^[a-z][a-z0-9-]{0,20}$/.test(x.name) ? [{ name: x.name, ...(typeof x.version === 'string' ? { version: this.redact(x.version).slice(0, 60) } : {}) }] : [];
    });
    const old = this.links.get(who.person);
    // back after a restart of core: the same link again, not a replacement
    const back = !!old && !old.offline && !!old.reconnecting;
    if (old && !old.offline && !back) this.down(old, `replaced by a new dop link from ${laptop}`);
    const id = `l_${randomBytes(9).toString('base64url')}`;
    const l: LinkRec = { id, person: who.person, session: who.session, device: who.device, laptop, key, until: this.now + LINK_SESSION_MS, since: back ? old!.since : this.now, lastPoll: this.now, polling: false, credentials, clis, queue: [], runs: back ? old!.runs : 0 };
    this.links.set(who.person, l);
    this.audit(who.person, 'link.online', { person: who.person, laptop, device: who.device, credentials: credentials.map((c) => c.id), clis: clis.map((c) => c.name), ...(back ? { reconnected: true } : {}) });
    this.save();
    for (const f of this.comers) f(who.person);
    return { link: id, until: l.until, pollSec: Math.round(LINK_POLL_MS / 1000), credentials: credentials.length };
  }

  /** A signed call of a link (poll, report, bye): its link, or why not. The device session must be the link's. */
  verify(call: 'poll' | 'report' | 'bye', who: { person: string; session: string }, headers: Record<string, string | string[] | undefined>, body: Buffer): LinkRec {
    const hv = (k: string) => { const v = headers[k]; return typeof v === 'string' ? v : undefined; };
    const id = hv('x-dl-link'), at = hv('x-dl-time'), nonce = hv('x-dl-nonce'), sig = hv('x-dl-sig');
    if (!id || !at || !nonce || !sig) throw new LinkError(400, 'a link call is signed (X-DL-Link, -Time, -Nonce, -Sig)', 'bad');
    const l = this.links.get(who.person);
    // another person's link id, an old link of this person, a link core forgot (restarted): say hello again
    if (!l || l.id !== id || l.reconnecting) throw new LinkError(404, 'no such link here (core restarted, or a newer dop link replaced it): say hello again', 'unknown');
    if (l.session !== who.session) throw new LinkError(403, 'this link belongs to another terminal session of yours', 'refused');
    if (l.offline && call !== 'poll') throw new LinkError(410, `this link is offline: ${l.offline.why}`, 'offline');
    if (l.until <= this.now) throw new LinkError(404, 'the session of this link ended: say hello again', 'unknown');
    const t = Number(at);
    if (!Number.isFinite(t) || Math.abs(this.now - t) > SKEW_MS) throw new LinkError(400, 'the time of the call is more than 5 minutes off', 'bad');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw new LinkError(400, 'a nonce of 16 to 64 base64url characters', 'bad');
    for (const [k, until] of this.nonces) if (until < this.now) this.nonces.delete(k);
    if (this.nonces.has(`${id}:${nonce}`)) throw new LinkError(400, 'this nonce was used already', 'bad');
    const pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(l.key, 'base64url')]), format: 'der', type: 'spki' });
    if (!verify(null, linkCanonical('POST', call, at, nonce, body), pub, Buffer.from(sig, 'base64url'))) {
      this.audit(who.person, 'link.refused', { person: who.person, why: `bad signature on ${call}` });
      throw new LinkError(403, 'the signature does not verify with this link\'s session key', 'bad');
    }
    this.nonces.set(`${id}:${nonce}`, this.now + 2 * SKEW_MS);
    return l;
  }

  /**
   * The laptop's long poll: the commands waiting for it, or none after 25 s. A poll whose connection drops before
   * that (the process ended, the terminal closed) takes the link offline at once.
   */
  async poll(l: LinkRec, signal?: AbortSignal, waitMs = this.o.pollMs ?? LINK_POLL_MS): Promise<{ jobs: LinkJob[]; end?: string; stop?: true }> {
    if (l.offline) return { jobs: [], end: l.offline.why, ...(l.endedBy ? { stop: true as const } : {}) };
    l.lastPoll = this.now;
    if (this.now - this.savedAt > 60_000) this.save(); // last seen, at most once a minute
    const take = () => { const q = l.queue; l.queue = []; return q; };
    let jobs = take();
    if (!jobs.length) {
      let dropped = false;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(t); signal?.removeEventListener('abort', gone); if (l.wake === done) delete l.wake; l.polling = false; resolve(); };
        const gone = () => { dropped = true; done(); };
        const t = setTimeout(done, waitMs);
        l.wake?.(); // one poll at a time: an older one returns empty
        l.wake = done;
        l.polling = true;
        signal?.addEventListener('abort', gone, { once: true });
        if (signal?.aborted) gone();
      });
      const off = (): LinkRec['offline'] => l.offline; // set meanwhile by bye or down
      if (dropped) { this.down(l, 'the laptop closed the connection (dop link ended)'); return { jobs: [], end: off()?.why ?? 'offline' }; }
      jobs = take();
      l.lastPoll = this.now;
      const o = off();
      if (o) return { jobs: [], end: o.why, ...(l.endedBy ? { stop: true as const } : {}) };
      return { jobs };
    }
    l.lastPoll = this.now;
    return { jobs };
  }

  /** The results of commands, from the laptop. A result of a command this link was not given is dropped. */
  report(l: LinkRec, b: Record<string, unknown>): { ok: true; taken: number } {
    l.lastPoll = this.now;
    let taken = 0;
    for (const r of Array.isArray(b.results) ? (b.results as Partial<LinkResult>[]) : []) {
      if (!r || typeof r.id !== 'string' || !r.id.startsWith(`${l.id}:`) || !this.waiting.has(r.id)) continue;
      const out = capText(typeof r.stdout === 'string' ? r.stdout : '', LINK_MAX_STDOUT), err = capText(typeof r.stderr === 'string' ? r.stderr : '', LINK_MAX_STDERR);
      this.finish(r.id, {
        id: r.id, code: typeof r.code === 'number' && Number.isInteger(r.code) ? r.code : null, stdout: out.text, stderr: err.text,
        truncated: !!r.truncated || out.cut || err.cut, timedOut: !!r.timedOut, ms: typeof r.ms === 'number' && r.ms >= 0 ? Math.round(r.ms) : 0,
        ...(typeof r.refused === 'string' ? { refused: r.refused.slice(0, 300) } : {}),
        ...(r.approval && ['yes', 'no', 'timeout', 'no-terminal'].includes(r.approval.answer) ? { approval: { answer: r.approval.answer, ms: typeof r.approval.ms === 'number' && r.approval.ms >= 0 ? Math.round(r.approval.ms) : 0 } } : {}),
        // a copy only for a copy job, and only one that lives no longer than a copy may
        ...(this.waiting.get(r.id)!.job.copy && linkCopyOk(r.copy, this.now) ? { copy: r.copy } : {}),
      });
      taken++;
    }
    return { ok: true, taken };
  }

  /** Ctrl+C on the laptop: the link is offline now. */
  bye(l: LinkRec, b: Record<string, unknown>): { ok: true } {
    this.down(l, typeof b.why === 'string' && b.why.trim() ? `ended on the laptop: ${b.why.trim().slice(0, 120)}` : 'ended on the laptop');
    return { ok: true };
  }

  // ---------------------------------------------------------------- dop's side
  /** The link of `person` (Settings → My sign-ins), or none. */
  view(person: string): LinkView | undefined {
    const l = this.links.get(person);
    if (!l) return undefined;
    this.sweep(l);
    return { laptop: l.laptop, device: l.device, state: this.stateOf(l), since: l.since, lastSeen: l.lastPoll, ...(l.offline ? { why: l.offline.why } : {}),
      credentials: l.credentials.map((c) => ({ id: c.id, tool: c.tool, name: c.name, ...(c.detail ? { detail: c.detail } : {}) })), clis: l.clis, runs: l.runs };
  }

  /** Every person's link, without the names of their credentials: the count only (Settings → People, admins). */
  list(): { person: string; laptop: string; state: LinkView['state']; credentials: number; lastSeen: number; since: number; why?: string }[] {
    return [...this.links.values()].map((l) => {
      this.sweep(l);
      return { person: l.person, laptop: l.laptop, state: this.stateOf(l), credentials: l.credentials.length, lastSeen: l.lastPoll, since: l.since, ...(l.offline ? { why: l.offline.why } : {}) };
    });
  }

  /**
   * End `person`'s link from dop (Settings → People: an admin, or the person): offline at once, its laptop stops (it
   * does not link again by itself), audited. False when there is no link up.
   */
  end(person: string, by: string): boolean {
    const l = this.links.get(person);
    if (!l) return false;
    this.sweep(l);
    if (l.offline) return false;
    l.endedBy = by;
    this.audit(by, 'link.ended', { person, by, laptop: l.laptop, credentials: l.credentials.length });
    this.down(l, by === person ? 'ended in dop by you' : `ended in dop by ${by}`);
    return true;
  }

  offers(person: string, credential: string): boolean {
    const l = this.links.get(person);
    if (!l) return false;
    this.sweep(l);
    return this.online(l) && l.credentials.some((c) => c.id === credential);
  }

  /** Why `person`'s tasks may not use `credential` now, or undefined when they may. */
  private refusal(person: string, credential: string, argv: string[], ssh?: LinkSshTarget, copy?: boolean, owner?: string): { why: string; code: LinkError['code'] } | undefined {
    if (!person) return { why: 'the task has no person (requester), so no link can be used for it', code: 'refused' };
    const who = owner ?? person;
    const whose = owner ? `${owner} (who delegated ${credential} to ${person})` : person;
    const l = this.links.get(who);
    if (!l) return { why: `${whose} has no dop link: ${credential} stays on their laptop and is used only while they run dop link`, code: 'offline' };
    this.sweep(l);
    if (!this.online(l)) return { why: l.reconnecting && !l.offline ? `the dop link of ${whose} (${l.laptop}) is reconnecting after a restart of dop, and did not come back in time` : `the dop link of ${whose} (${l.laptop}) is offline${l.offline ? `: ${l.offline.why}` : ''}`, code: 'offline' };
    if (!l.credentials.some((c) => c.id === credential)) return { why: `the dop link of ${whose} does not offer ${credential} (it offers ${l.credentials.map((c) => c.id).join(', ') || 'nothing'})`, code: 'not-offered' };
    const chk = copy ? checkLinkCopy(credential) : ssh ? checkLinkSsh(credential, argv, ssh, (id) => l.credentials.some((c) => c.id === id)) : checkLinkArgv(credential, argv);
    if (!chk.ok) return { why: chk.why, code: 'refused' };
    return undefined;
  }

  /**
   * Whose laptop runs `person`'s use of `credential`: their own link when it offers it online; else a colleague who
   * delegated it to them (delegation on, the window open, their link online and offering it); else their own (refused).
   */
  private route(person: string, credential: string): { owner?: string; delegation?: LinkDelegation } {
    const own = this.links.get(person);
    if (own) this.sweep(own);
    if (own && this.online(own) && own.credentials.some((c) => c.id === credential)) return {};
    const d = this.delegatedTo(person, credential);
    return d ? { owner: d.owner, delegation: d } : {};
  }

  /**
   * Run `argv` on the laptop of `person` with `credential`. Refused (LinkError) when the link is not online, does not
   * offer it, or the command may not run through a link; then nothing is sent. The result is redacted again here.
   */
  async run(person: string, credential: string, argv: string[], ask: LinkAsk = {}): Promise<LinkRunResult> {
    const red = ask.redact ?? this.redact;
    const r = await this.send(person, credential, argv, ask, undefined);
    const stdout = red(r.r.stdout), stderr = red(r.r.stderr);
    this.audit(person, 'link.run', { ...r.base, laptop: r.l.laptop, code: r.r.code, ms: r.r.ms, bytes: Buffer.byteLength(r.r.stdout) + Buffer.byteLength(r.r.stderr), ...(r.r.truncated ? { truncated: true } : {}), ...(r.r.timedOut ? { timedOut: true } : {}) });
    return { code: r.r.code, signal: null, stdout, stderr, truncated: r.r.truncated, timedOut: r.r.timedOut, ms: r.r.ms, laptop: r.l.laptop, ...(r.owner ? { owner: r.owner } : {}) };
  }

  /**
   * A short-lived copy of `credential` for one step of a worker (aws, kubectl, ssh only): the laptop mints it after the
   * person's yes in the terminal (always asked: it leaves the laptop). Never kept here: the caller drops it when the
   * step ends. A long-lived secret is never a copy: the laptop refuses a static one (it runs here only).
   */
  async copy(person: string, credential: string, ask: LinkAsk & { serviceAccount?: string } = {}): Promise<LinkCopy> {
    if (ask.serviceAccount && !LINK_SERVICE_ACCOUNT.test(ask.serviceAccount)) throw new LinkError(400, 'serviceAccount is <namespace>/<name>', 'bad');
    const r = await this.send(person, credential, [], ask, { ...(ask.serviceAccount ? { serviceAccount: ask.serviceAccount } : {}) });
    const c = r.r.copy;
    if (!c) {
      const why = r.r.code === 0 ? 'the laptop sent no usable copy (or one that lives too long)' : `the laptop could not mint a copy: ${(ask.redact ?? this.redact)(r.r.stderr || `exit ${r.r.code}`).slice(0, 300)}`;
      this.audit(person, 'link.refused', { ...r.base, why });
      throw new LinkError(502, why, 'refused');
    }
    this.audit(person, 'link.copied', { ...r.base, laptop: r.l.laptop, kind: c.kind, expiresAt: c.expiresAt, env: Object.keys(c.env), files: Object.keys(c.files) });
    // every value in it is redacted, whatever the laptop listed (a path such as ~/.dop/kube/config is no secret)
    const values = [...c.secrets, ...Object.values(c.files), ...Object.values(c.env).filter((v) => v.length >= 8 && !v.startsWith('~/') && !v.startsWith('/'))];
    return { ...c, secrets: [...new Set(values.filter((v) => v.length >= 6))] };
  }

  private async send(person: string, credential: string, argv: string[], ask: LinkAsk, copy: LinkJob['copy']): Promise<{ r: LinkResult; l: LinkRec; base: Record<string, unknown>; owner?: string }> {
    const red = ask.redact ?? this.redact;
    // after a restart of core: wait a little for the laptop to link again, instead of failing at once
    const l0 = person ? this.links.get(person) : undefined;
    if (l0 && !l0.offline && l0.reconnecting && this.now < l0.reconnecting) await this.comeBack(person, l0.reconnecting - this.now, ask.signal);
    const { owner, delegation } = person ? this.route(person, credential) : {};
    if (owner) {
      const lo = this.links.get(owner);
      if (lo && !lo.offline && lo.reconnecting && this.now < lo.reconnecting) await this.comeBack(owner, lo.reconnecting - this.now, ask.signal);
    }
    const base = {
      person, credential, ...(ask.task ? { task: ask.task } : {}), ...(ask.step ? { step: ask.step } : {}), ...(ask.chat ? { chat: ask.chat } : {}), ...(ask.tier ? { tier: ask.tier } : {}),
      argv: argv.map((a) => red(a)), ...(ask.ssh ? { host: ask.ssh.host.name } : {}), ...(copy ? { copy: true } : {}), ...(owner ? { owner, delegation: delegation!.id } : {}),
    };
    const no = this.refusal(person, credential, argv, ask.ssh, !!copy, owner);
    if (no) {
      this.audit(person || 'core', 'link.refused', { ...base, why: no.why });
      throw new LinkError(no.code === 'offline' ? 409 : 403, no.why, no.code);
    }
    if (ask.stdin && Buffer.byteLength(ask.stdin) > LINK_MAX_STDIN) throw new LinkError(413, `stdin through a link is at most ${LINK_MAX_STDIN / 1024} KiB`, 'bad');
    const who = owner ?? person;
    const l = this.links.get(who)!;
    const timeoutMs = Math.min(Math.max(ask.timeoutMs ?? LINK_DEFAULT_TIMEOUT_MS, 1000), LINK_MAX_TIMEOUT_MS);
    const id = `${l.id}:${randomBytes(6).toString('hex')}`;
    const job: LinkJob = {
      id, credential, argv, timeoutMs, ...(ask.stdin ? { stdin: ask.stdin } : {}), ...(ask.task ? { task: ask.task } : {}), ...(ask.step ? { step: ask.step } : {}), ...(ask.tier ? { tier: ask.tier } : {}),
      ...(ask.ssh ? { ssh: ask.ssh } : {}), ...(copy ? { copy } : {}), ...(owner ? { for: person } : {}),
    };
    const t0 = this.now;
    // a W1 or higher command, a copy, a delegated use: waits for the person's yes in the terminal first
    const asks = linkNeedsApproval(ask.tier) || !!copy || !!owner;
    const budget = timeoutMs + 15_000 + (asks ? LINK_APPROVE_MS : 0);
    const r = await new Promise<LinkResult>((resolve) => {
      const timer = setTimeout(() => this.finish(id, { id, code: null, stdout: '', stderr: '', truncated: false, timedOut: true, ms: this.now - t0, refused: `the laptop gave no result in ${Math.round(budget / 1000)} s` }), budget);
      this.waiting.set(id, { job, person: who, at: t0, resolve, timer });
      const stop = () => { l.queue = l.queue.filter((j) => j.id !== id); this.finish(id, { id, code: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: this.now - t0, refused: 'stopped in dop' }); };
      if (ask.signal) { if (ask.signal.aborted) { stop(); return; } ask.signal.addEventListener('abort', stop, { once: true }); }
      l.queue.push(job);
      l.wake?.();
    });
    l.runs++;
    if (r.approval?.answer === 'yes') this.audit(person, 'link.approved', { ...base, laptop: l.laptop, by: who, ms: r.approval.ms });
    if (r.refused && r.code === null) {
      this.audit(person, 'link.refused', { ...base, why: r.refused, by: r.approval && r.approval.answer !== 'yes' ? `${who} in the terminal` : 'laptop', ms: r.ms, ...(r.approval ? { approval: r.approval.answer } : {}) });
      const off = r.refused.startsWith('the link went offline');
      throw new LinkError(off ? 409 : 403, r.refused, off ? 'offline' : 'refused');
    }
    return { r, l, base, ...(owner ? { owner } : {}) };
  }

  // ---------------------------------------------------------------- delegation
  private delegationOn(): boolean { return !!this.o.delegation?.(); }
  /** Is delegation on in this profile (Policy links.delegation)? */
  delegationAllowed(): boolean { return this.delegationOn(); }

  /** The delegations `owner` made that are still open (all of them for an admin's view: owner undefined). */
  delegations(owner?: string): LinkDelegation[] {
    return this.dels.filter((d) => (!owner || d.owner === owner) && !d.revoked && d.until > this.now).map((d) => ({ ...d, to: [...d.to] }));
  }
  /** The open delegations to `person` (what their tasks may use of colleagues). */
  delegatedToMe(person: string): LinkDelegation[] { return this.delegationOn() ? this.delegations().filter((d) => d.to.includes(person)) : []; }
  private delegatedTo(person: string, credential: string): LinkDelegation | undefined {
    if (!this.delegationOn()) return undefined;
    return this.delegations().find((d) => d.credential === credential && d.to.includes(person) && d.owner !== person && this.offers(d.owner, credential));
  }

  /**
   * `owner` lets `to`'s tasks use their link credential `credential` for `hours` (1 to 24). Off unless the policy turns
   * delegation on. Each use still asks the owner's terminal. Audited as link.delegated.
   */
  delegate(owner: string, x: { credential: string; to: string[]; hours: number; why?: string }, known?: (person: string) => boolean): LinkDelegation {
    if (!this.delegationOn()) throw new LinkError(403, 'delegation of link credentials is off in this profile (Policy links.delegation)', 'refused');
    const p = parseLinkId(x.credential);
    if (!p) throw new LinkError(400, `credential ${String(x.credential).slice(0, 80)}: <tool>:<name>`, 'bad');
    const to = [...new Set((Array.isArray(x.to) ? x.to : []).map((t) => String(t).trim()).filter(Boolean))];
    if (!to.length) throw new LinkError(400, 'to: the colleagues, by name', 'bad');
    if (to.length > 20) throw new LinkError(400, 'at most 20 colleagues in one delegation', 'bad');
    if (to.includes(owner)) throw new LinkError(400, 'a delegation is to colleagues, not to yourself', 'bad');
    const unknown = known ? to.filter((t) => !known(t)) : [];
    if (unknown.length) throw new LinkError(400, `not people of this profile: ${unknown.join(', ')}`, 'bad');
    const hours = Number(x.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > LINK_DELEGATION_MAX_H) throw new LinkError(400, `hours: more than 0, at most ${LINK_DELEGATION_MAX_H}`, 'bad');
    const why = typeof x.why === 'string' && x.why.trim() ? this.redact(x.why.trim()).slice(0, 200) : undefined;
    const d: LinkDelegation = { id: `ld_${randomBytes(6).toString('base64url')}`, owner, credential: x.credential, to, at: this.now, until: this.now + Math.round(hours * 3_600_000), ...(why ? { why } : {}) };
    this.dels.push(d);
    this.audit(owner, 'link.delegated', { owner, credential: d.credential, to, until: d.until, delegation: d.id, ...(why ? { why } : {}) });
    this.save();
    return { ...d, to: [...to] };
  }

  /** End a delegation now (its owner, or an admin): its colleagues' tasks are refused from the next use. */
  revoke(id: string, by: string, mayAny = false): boolean {
    const d = this.dels.find((x) => x.id === id);
    if (!d || d.revoked || d.until <= this.now) return false;
    if (d.owner !== by && !mayAny) throw new LinkError(403, 'only the person who delegated it, or an admin, ends a delegation', 'refused');
    d.revoked = { at: this.now, by };
    this.audit(by, 'link.revoked', { owner: d.owner, credential: d.credential, to: d.to, delegation: d.id, by });
    this.save();
    return true;
  }

  /** Wait until `person`'s link says hello again (after a restart of core), at most `ms`. */
  private comeBack(person: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.comers.delete(f); signal?.removeEventListener('abort', done); resolve(); };
      const f = (p: string) => { if (p === person) done(); };
      const t = setTimeout(done, ms);
      this.comers.add(f);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /** Core stops: its waiting commands fail; the registry stays as it was, so the next core shows the links reconnecting. */
  close(): void { for (const l of this.links.values()) if (!l.offline) this.down(l, 'dop stopped', { keep: true }); }
}
