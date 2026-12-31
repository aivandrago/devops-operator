/**
 * Requests that wait for a second person (SPEC §9.1.8, §11.1): an export of the profile WITH its secrets, and a new
 * invite link for a person who already signs in (it would let the admin sign in as them).
 *
 * - A request names its kind, its subject (the profile, the person) and who asked; one request per kind, subject and
 *   asker waits at a time (asking again gives the same one back, or replaces it when its details changed).
 * - The API decides who may approve (roles, the two-person rule, the solo owner): this module keeps the state, refuses
 *   an approval by the asker unless the API allows it, and records every step in the audit.
 * - An approval is good once, for SECOND_TTL, and only for the person who asked: `take` uses it up.
 * - Kept in the profile's file `second-approvals.json` (profile-files.ts: a record of the store), no secret in it.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { profileFile, type StateStore } from '@devops-operator/state';

export type SecondKind = 'export-secrets' | 'reinvite';
export const SECOND_KINDS: readonly SecondKind[] = ['export-secrets', 'reinvite'];
/** An approval is used within this time, or it ends. */
export const SECOND_TTL = 60 * 60_000;
/** A request nobody decided ends after this time. */
export const SECOND_WAIT = 7 * 24 * 3600_000;
/** Decided requests kept for the history. */
const KEEP = 200;

export interface SecondRequest {
  id: number;
  kind: SecondKind;
  subject: string;
  by: string;
  at: number;
  status: 'waiting' | 'approved' | 'rejected' | 'used' | 'expired';
  /** What exactly is asked (never a secret): an export's target, an invite's person state. */
  detail: Record<string, string | boolean>;
  decidedBy?: string;
  decidedAt?: number;
  comment?: string;
  /** Approved by its own asker (the solo owner, or the two-person rule off). */
  self?: boolean;
  usedAt?: number;
}

export class SecondError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface FileShape { next: number; list: SecondRequest[] }

const same = (a: Record<string, unknown>, b: Record<string, unknown>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

export class SecondApprovals {
  private readonly now: () => number;
  private mem: FileShape = { next: 1, list: [] };

  constructor(private readonly o: { workspace: string; store: Pick<StateStore, 'audit'>; path?: string; now?: () => number }) {
    this.now = o.now ?? Date.now;
  }

  private read(): FileShape {
    if (!this.o.path) return this.mem;
    try { const t = profileFile(this.o.path).read(); return t !== undefined ? JSON.parse(t) as FileShape : { next: 1, list: [] }; } catch { return { next: 1, list: [] }; }
  }

  private save(f: FileShape): void {
    const done = f.list.filter((r) => r.status !== 'waiting' && r.status !== 'approved');
    if (done.length > KEEP) { const drop = new Set(done.slice(0, done.length - KEEP).map((r) => r.id)); f.list = f.list.filter((r) => !drop.has(r.id)); }
    if (!this.o.path) { this.mem = f; return; }
    mkdirSync(dirname(this.o.path), { recursive: true, mode: 0o700 });
    profileFile(this.o.path).write(JSON.stringify(f, null, 2));
  }

  /** The file, with requests past their time marked expired (and written back when any was). */
  private file(): FileShape {
    const f = this.read();
    const t = this.now();
    let changed = false;
    for (const r of f.list) {
      if ((r.status === 'waiting' && t - r.at > SECOND_WAIT) || (r.status === 'approved' && t - (r.decidedAt ?? r.at) > SECOND_TTL)) {
        r.status = 'expired';
        changed = true;
        this.o.store.audit({ actor: 'core', kind: 'second.expired', data: { workspace: this.o.workspace, id: r.id, kind: r.kind, subject: r.subject, by: r.by } });
      }
    }
    if (changed) this.save(f);
    return f;
  }

  list(o: { open?: boolean; kind?: SecondKind } = {}): SecondRequest[] {
    return this.file().list.filter((r) => (!o.open || r.status === 'waiting') && (!o.kind || r.kind === o.kind));
  }

  get(id: number): SecondRequest | undefined { return this.file().list.find((r) => r.id === id); }

  /** The approved, unused request of this asker for this kind and subject, if any (not used up). */
  approved(kind: SecondKind, subject: string, by: string): SecondRequest | undefined {
    return this.file().list.find((r) => r.kind === kind && r.subject === subject && r.by === by && r.status === 'approved');
  }

  /**
   * Ask (or ask again): the waiting or approved request with the same details, else a new one; a waiting or approved one
   * with other details is replaced (it ends as expired, with the reason).
   */
  ask(kind: SecondKind, subject: string, by: string, detail: SecondRequest['detail']): { request: SecondRequest; created: boolean } {
    const f = this.file();
    const open = f.list.filter((r) => r.kind === kind && r.subject === subject && r.by === by && (r.status === 'waiting' || r.status === 'approved'));
    const hit = open.find((r) => same(r.detail, detail));
    if (hit) return { request: hit, created: false };
    for (const r of open) Object.assign(r, { status: 'expired', comment: 'replaced by a new request' });
    const r: SecondRequest = { id: f.next++, kind, subject, by, at: this.now(), status: 'waiting', detail };
    f.list.push(r);
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'second.asked', data: { workspace: this.o.workspace, id: r.id, kind, subject, detail } });
    return { request: r, created: true };
  }

  /**
   * Approve or reject. `self`: the API allows the asker to approve their own (the solo owner, or the two-person rule
   * off); else the asker never approves. Who else may is the API's check, made before this.
   */
  decide(id: number, by: string, decision: 'approved' | 'rejected', o: { self?: boolean; comment?: string; how?: string } = {}): SecondRequest {
    const f = this.file();
    const r = f.list.find((x) => x.id === id);
    if (!r || r.status !== 'waiting') throw new SecondError(404, `no request #${id} waits`);
    const own = r.by === by;
    if (decision === 'approved' && own && !o.self) throw new SecondError(403, `${by} asked for #${id}: a second person approves it (four eyes)`);
    Object.assign(r, { status: decision, decidedBy: by, decidedAt: this.now(), ...(o.comment ? { comment: o.comment.slice(0, 500) } : {}), ...(decision === 'approved' && own ? { self: true } : {}) });
    this.save(f);
    this.o.store.audit({ actor: by, kind: decision === 'approved' ? 'second.approved' : 'second.rejected', data: { workspace: this.o.workspace, id, kind: r.kind, subject: r.subject, by: r.by, ...(own ? { self: true } : {}), ...(o.how ? { how: o.how } : {}), ...(o.comment ? { comment: o.comment.slice(0, 500) } : {}) } });
    return r;
  }

  /** Use the approval once: the approved request of this asker with these details, now used; undefined when none. */
  take(kind: SecondKind, subject: string, by: string, detail: SecondRequest['detail']): SecondRequest | undefined {
    const f = this.file();
    const r = f.list.find((x) => x.kind === kind && x.subject === subject && x.by === by && x.status === 'approved' && same(x.detail, detail));
    if (!r) return undefined;
    Object.assign(r, { status: 'used', usedAt: this.now() });
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'second.used', data: { workspace: this.o.workspace, id: r.id, kind, subject } });
    return r;
  }
}
