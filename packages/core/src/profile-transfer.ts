/**
 * Profile export and import (docs/profile-export.md, SPEC §9.1.8): a profile as one YAML file, without secrets, or as
 * an age-encrypted file with them.
 *
 * - The YAML (`kind: ProfileExport`) has the profile's own resources (its Workspace, Policy, models, credentials,
 *   agents, tools, intakes, sources, playbooks), its stored connections with their public fields and every secret
 *   field as the placeholder `<fill in>`, and optionally the confirmed knowledge facts.
 * - The encrypted file is the same YAML with the secret fields filled, in the age format (a passphrase or an age
 *   public key). Only the API decides who may make one: a person who holds the connections approver role, with a
 *   fresh one-time code, once a second person approved the request (second-approval.ts); this module never logs or
 *   audits a value.
 * - Import is never in force by itself: it first shows a plan (per resource: new, changed, the same, or invalid, its
 *   tier and diff), then every changed resource becomes a config proposal of the usual approval path, facts become
 *   proposed facts of the review list, and connections with secrets wait, encrypted under this install's store key,
 *   in one import request that needs W1 (a second person, the solo owner who types the profile name, or any person
 *   when the two-person rule is off). A placeholder still `<fill in>` is only listed to enter in Connections → All sign-ins.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { profileFile } from '@devops-operator/state';
import { dirname } from 'node:path';
import { parseOne, toYaml, type Entry } from '@devops-operator/resources';
import { canonicalJson, type KnowledgeStore, type StateStore } from '@devops-operator/state';
import { AgeError, decryptAsync, encryptAsync, isAge, parseRecipient, type AgeFrom } from './age.js';
import type { ConnectionService } from './connection-service.js';
import type { DiffLine } from './editor.js';
import type { Settings } from './settings.js';
import { checkSolo, type SoloApproval } from './solo.js';
import { refuseSeat } from './seats.js';

export const EXPORT_API = 'dop.export/v1';
export const PLACEHOLDER = '<fill in>';
/** The provider of a connection that waits in an import request: never listed, never used by an agent. */
export const STAGED_PROVIDER = 'import-staged';
const MAX_FACTS = 5000;

type Doc = Record<string, unknown>;

export class TransferError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface ExportConnection { name: string; provider: string; public: Record<string, string>; secret: Record<string, string> }
export interface ExportFact { node: string; text: string; always?: boolean }
export interface ProfileBundle {
  apiVersion: string;
  kind: 'ProfileExport';
  metadata: { profile: string; title?: string; exportedAt: string; exportedBy: string; secrets: boolean; facts: number; shared?: string[] };
  resources: Doc[];
  connections: ExportConnection[];
  facts?: ExportFact[];
  /** sha256 of the canonical JSON of resources, connections and facts: a hand edit shows as such. */
  digest: string;
}

export interface PlanItem { kind: string; name: string; status: 'new' | 'changed' | 'same' | 'invalid'; tier: 'now' | 'W1'; diff: DiffLine[]; changes: string[]; errors: string[] }
export interface PlanConnection { name: string; provider: string; secret: 'filled' | 'placeholder' | 'none'; fields: string[]; exists: boolean }
export interface ImportPlan { name: string; from: string; items: PlanItem[]; connections: PlanConnection[]; facts: number; secrets: boolean; encrypted: boolean; digest: 'ok' | 'edited' }

export interface ImportRequest {
  id: number;
  by: string;
  at: number;
  from: string;
  status: 'waiting' | 'approved' | 'rejected';
  /** name -> the row of the encrypted store it waits in. */
  connections: { name: string; provider: string; staged: string }[];
  proposals: number[];
  decidedBy?: string;
  decidedAt?: number;
  comment?: string;
}

export interface TransferOptions {
  workspace: string;
  store: StateStore;
  settings: () => Settings;
  connections?: ConnectionService;
  know?: KnowledgeStore;
  /** The import requests of this profile (JSON, 600; names only, the secrets wait in the encrypted store). */
  requestsPath?: string;
  now?: () => number;
}

const digestOf = (b: Pick<ProfileBundle, 'resources' | 'connections' | 'facts'>) => createHash('sha256').update(canonicalJson({ resources: b.resources, connections: b.connections, facts: b.facts ?? [] })).digest('hex');
const metaOf = (d: Doc) => (d.metadata ?? {}) as { name?: string; workspace?: string };

export class ProfileTransfer {
  private readonly now: () => number;
  private mem: { next: number; list: ImportRequest[] } = { next: 1, list: [] };

  constructor(private readonly o: TransferOptions) { this.now = o.now ?? Date.now; }

  // ---------------------------------------------------------------- export
  /** The profile as a bundle; `secrets`: the secret fields filled (only for the encrypted file). */
  bundle(o: { by: string; facts?: boolean; secrets?: boolean }): ProfileBundle {
    const s = this.o.settings();
    const ws = this.o.workspace;
    const entries = s.catalogue.entries.filter((e: Entry) => e.resource && (e.workspace === ws || (e.kind === 'Workspace' && e.name === ws)));
    const shared = s.catalogue.entries.filter((e: Entry) => e.resource && !e.workspace && e.kind !== 'Workspace').map((e) => `${e.kind}/${e.name}`);
    const order = ['Workspace', 'Policy', 'ModelProvider', 'ModelConfig', 'Credential', 'ToolServer', 'Agent', 'Playbook', 'Intake', 'Source'];
    const rank = (k: string) => { const i = order.indexOf(k); return i < 0 ? order.length : i; };
    const resources = entries.sort((a, b) => rank(a.kind) - rank(b.kind) || a.name.localeCompare(b.name)).map((e) => structuredClone(e.resource) as unknown as Doc);
    const connections: ExportConnection[] = (this.o.connections?.list() ?? []).map((c) => {
      let secret: Record<string, string> = Object.fromEntries(c.secretFields.map((f) => [f, PLACEHOLDER]));
      if (o.secrets) secret = { ...this.o.connections!.rawStore.open(c.name).secret };
      return { name: c.name, provider: c.provider, public: { ...c.public }, secret };
    });
    const facts = o.facts && this.o.know ? this.o.know.listFacts({ status: ['confirmed'], limit: MAX_FACTS }).filter((f) => !f.node.startsWith('task:')).map((f) => ({ node: f.node, text: f.text, ...(f.always ? { always: true } : {}) })) : undefined;
    const title = (entries.find((e) => e.kind === 'Workspace')?.resource?.spec as { title?: string } | undefined)?.title;
    const body = { resources, connections, ...(facts ? { facts } : {}) };
    return {
      apiVersion: EXPORT_API, kind: 'ProfileExport',
      metadata: { profile: ws, ...(title ? { title } : {}), exportedAt: new Date(this.now()).toISOString(), exportedBy: o.by, secrets: !!o.secrets, facts: facts?.length ?? 0, ...(shared.length ? { shared } : {}) },
      ...body, digest: digestOf(body),
    };
  }

  /** The YAML file without secrets. */
  exportYaml(o: { by: string; facts?: boolean }): { yaml: string; placeholders: number; facts: number } {
    const b = this.bundle({ ...o, secrets: false });
    this.o.store.audit({ actor: o.by, kind: 'profile.exported', data: { workspace: this.o.workspace, secrets: false, resources: b.resources.length, connections: b.connections.length, facts: b.metadata.facts } });
    return { yaml: yamlOf(b), placeholders: b.connections.reduce((n, c) => n + Object.keys(c.secret).length, 0), facts: b.metadata.facts };
  }

  /** Throws unless the target of an encrypted export is usable: one passphrase of 12 or more characters, or one age key. */
  checkTarget(o: { passphrase?: string; recipient?: string }): void {
    if (!!o.passphrase === !!o.recipient) throw new TransferError(400, 'either a passphrase or an age recipient (age1…), one of them');
    if (o.passphrase !== undefined && o.passphrase.length < 12) throw new TransferError(400, 'the passphrase is at least 12 characters (better: several words)');
    if (o.recipient) { try { parseRecipient(o.recipient); } catch (e) { throw new TransferError(400, (e as Error).message); } }
  }

  /**
   * The encrypted file with secrets: for a passphrase (scrypt) or an age public key. The caller checked who may: the
   * connections approver role, a fresh one-time code and a second person's approval (api.ts, second-approval.ts).
   */
  async exportEncrypted(o: { by: string; facts?: boolean; passphrase?: string; recipient?: string; logN?: number; via: string; request?: number; approvedBy?: string }): Promise<{ file: Buffer; sha256: string; connections: string[] }> {
    this.checkTarget(o);
    const b = this.bundle({ by: o.by, facts: !!o.facts, secrets: true });
    const file = await encryptAsync(Buffer.from(yamlOf(b)), o.passphrase ? { passphrase: o.passphrase, ...(o.logN ? { logN: o.logN } : {}) } : { recipients: [o.recipient!] });
    const sha256 = createHash('sha256').update(file).digest('hex');
    // names and counts only: never a value, never the passphrase
    this.o.store.audit({ actor: o.by, kind: 'profile.exported', data: { workspace: this.o.workspace, secrets: true, to: o.passphrase ? 'passphrase' : 'age-recipient', ...(o.recipient ? { recipient: o.recipient.trim() } : {}), via: o.via,
      ...(o.request !== undefined ? { request: o.request } : {}), ...(o.approvedBy ? { approvedBy: o.approvedBy } : {}),
      resources: b.resources.length, connections: b.connections.map((c) => c.name), facts: b.metadata.facts, sha256 } });
    return { file, sha256, connections: b.connections.map((c) => c.name) };
  }

  // ---------------------------------------------------------------- import
  /** The bundle of an uploaded file: YAML, or an age file opened with the passphrase or identity. */
  async read(input: { yaml?: unknown; file?: unknown; passphrase?: unknown; identity?: unknown }): Promise<{ bundle: ProfileBundle; encrypted: boolean }> {
    let text: string;
    let encrypted = false;
    if (typeof input.file === 'string') {
      const raw = Buffer.from(input.file, 'base64');
      if (isAge(raw)) {
        const from: AgeFrom | undefined = typeof input.passphrase === 'string' && input.passphrase ? { passphrase: input.passphrase } : typeof input.identity === 'string' && input.identity ? { identities: input.identity } : undefined;
        if (!from) throw new TransferError(400, 'the file is encrypted: give its passphrase or the identity (AGE-SECRET-KEY-1…) it was made for');
        try { text = (await decryptAsync(raw, from)).toString('utf8'); } catch (e) {
          if (e instanceof AgeError) throw new TransferError(e.code === 'no-match' ? 403 : 400, e.message);
          throw e;
        }
        encrypted = true;
      } else text = raw.toString('utf8');
    } else if (typeof input.yaml === 'string') text = input.yaml;
    else throw new TransferError(400, 'yaml (the exported text) or file (base64) is needed');
    const p = parseOne(text);
    if (p.error || !p.doc) throw new TransferError(400, `not a profile export: ${p.error ?? 'empty'}`);
    const b = p.doc as unknown as ProfileBundle;
    if (b.apiVersion !== EXPORT_API || b.kind !== 'ProfileExport') throw new TransferError(400, `not a profile export (apiVersion ${EXPORT_API}, kind ProfileExport)`);
    if (!Array.isArray(b.resources) || !b.resources.every((r) => r && typeof r === 'object' && !Array.isArray(r))) throw new TransferError(400, 'resources: a list of resources');
    b.connections = Array.isArray(b.connections) ? b.connections : [];
    for (const c of b.connections) {
      if (!c || typeof c.name !== 'string' || typeof c.provider !== 'string') throw new TransferError(400, 'connections: each has a name and a provider');
      c.public = isStrings(c.public) ? c.public : {};
      c.secret = isStrings(c.secret) ? c.secret : {};
    }
    if (b.facts !== undefined && (!Array.isArray(b.facts) || b.facts.length > MAX_FACTS || !b.facts.every((f) => f && typeof f.node === 'string' && typeof f.text === 'string'))) throw new TransferError(400, `facts: at most ${MAX_FACTS}, each with node and text`);
    if (!b.metadata || typeof b.metadata !== 'object') b.metadata = { profile: '?', exportedAt: '', exportedBy: '', secrets: false, facts: 0 };
    return { bundle: b, encrypted };
  }

  /** The bundle's resources as this profile would have them: its workspace renamed to this one, aliases dropped. */
  private docs(b: ProfileBundle): Doc[] {
    const from = String(b.metadata.profile ?? '');
    const ws = this.o.workspace;
    return b.resources.map((r) => {
      const d = structuredClone(r);
      const m = metaOf(d);
      if (d.kind === 'Workspace') {
        d.metadata = { ...m, name: ws };
        const spec = { ...((d.spec ?? {}) as Doc) };
        delete spec.aliases;
        d.spec = spec;
      } else if (m.workspace === undefined || m.workspace === from) d.metadata = { ...m, workspace: ws };
      return d;
    });
  }

  plan(b: ProfileBundle, encrypted: boolean): ImportPlan {
    const s = this.o.settings();
    const docs = this.docs(b);
    const items: PlanItem[] = docs.map((d) => {
      const c = s.check({ doc: d }, docs);
      const kind = String(d.kind ?? '?');
      const name = String(metaOf(d).name ?? '?');
      const status: PlanItem['status'] = !c.ok ? 'invalid' : c.unchanged ? 'same' : c.isNew ? 'new' : 'changed';
      return { kind, name, status, tier: c.tier, diff: status === 'same' ? [] : c.diff, changes: c.changes, errors: [...c.errors, ...c.breaks.map((x) => `breaks ${x}`)] };
    });
    const have = new Set((this.o.connections?.list() ?? []).map((c) => c.name));
    const connections = b.connections.map((c) => {
      const vals = Object.values(c.secret);
      const secret: PlanConnection['secret'] = !vals.length ? 'none' : vals.every((v) => v && v !== PLACEHOLDER) ? 'filled' : 'placeholder';
      return { name: c.name, provider: c.provider, secret, fields: [...Object.keys(c.public), ...Object.keys(c.secret)], exists: have.has(c.name) };
    });
    return {
      name: this.o.workspace, from: String(b.metadata.profile ?? '?'), items, connections, facts: b.facts?.length ?? 0,
      secrets: connections.some((c) => c.secret === 'filled'), encrypted, digest: b.digest === digestOf(b) ? 'ok' : 'edited',
    };
  }

  /** Propose it all: resources as config proposals, facts as proposed facts, connections with secrets in one W1 request. */
  propose(b: ProfileBundle, encrypted: boolean, by: string, roles: string[], why?: string): { proposals: number[]; request: number | null; facts: number; placeholders: string[]; failed: string[] } {
    refuseSeat(by, 'import a profile', roles);
    const pl = this.plan(b, encrypted);
    const s = this.o.settings();
    const docs = this.docs(b);
    const reason = why?.trim() || `imported from profile ${pl.from}${encrypted ? ' (encrypted file)' : ''}`;
    const proposals: number[] = [];
    const failed: string[] = [];
    docs.forEach((d, i) => {
      const it = pl.items[i]!;
      if (it.status === 'same') return;
      if (it.status === 'invalid') { failed.push(`${it.kind}/${it.name}: ${it.errors[0] ?? 'invalid'}`); return; }
      try { proposals.push(s.proposeAs(d, docs, by, reason).id); } catch (e) { failed.push(`${it.kind}/${it.name}: ${(e as Error).message}`); }
    });
    let facts = 0;
    if (b.facts?.length && this.o.know) {
      for (const f of b.facts) {
        if (this.o.know.duplicateOf(f.node, f.text)) continue;
        try { this.o.know.addFact({ node: f.node, text: f.text, status: 'proposed', source: { kind: 'import', by, note: `profile import from ${pl.from}` }, ...(f.always ? { always: true } : {}) }); facts++; } catch (e) { failed.push(`fact on ${f.node}: ${(e as Error).message}`); }
      }
    }
    const placeholders = pl.connections.filter((c) => c.secret === 'placeholder').map((c) => c.name);
    const filled = b.connections.filter((c) => pl.connections.find((x) => x.name === c.name)?.secret === 'filled');
    let request: number | null = null;
    if (filled.length) {
      const conn = this.o.connections;
      if (!conn) throw new TransferError(409, 'connections are not available on this server');
      conn.mayChange(by, roles);
      const f = this.file();
      const id = f.next++;
      const staged = filled.map((c, n) => {
        const row = `imp${id}-${n}`;
        conn.rawStore.put({ name: row, provider: STAGED_PROVIDER, public: { name: c.name, provider: c.provider, fields: JSON.stringify(c.public) }, secret: { ...c.secret }, by });
        return { name: c.name, provider: c.provider, staged: row };
      });
      f.list.push({ id, by, at: this.now(), from: pl.from, status: 'waiting', connections: staged, proposals });
      this.save(f);
      request = id;
    }
    this.o.store.audit({ actor: by, kind: 'profile.import.proposed', data: { workspace: this.o.workspace, from: pl.from, encrypted, proposals, facts, request, connections: filled.map((c) => c.name), placeholders, failed: failed.length, digest: pl.digest } });
    return { proposals, request, facts, placeholders, failed };
  }

  // ---------------------------------------------------------------- import requests (connections with secrets)
  private file(): { next: number; list: ImportRequest[] } {
    if (!this.o.requestsPath) return this.mem;
    try { const t = profileFile(this.o.requestsPath).read(); return t !== undefined ? JSON.parse(t) : { next: 1, list: [] }; } catch { return { next: 1, list: [] }; }
  }

  private save(f: { next: number; list: ImportRequest[] }): void {
    if (!this.o.requestsPath) { this.mem = f; return; }
    mkdirSync(dirname(this.o.requestsPath), { recursive: true, mode: 0o700 });
    profileFile(this.o.requestsPath).write(JSON.stringify(f, null, 2));
  }

  requests(o: { open?: boolean } = {}): (Omit<ImportRequest, 'connections'> & { connections: { name: string; provider: string }[]; tier: 'W1' })[] {
    return this.file().list.filter((r) => !o.open || r.status === 'waiting').map(({ connections, ...r }) => ({ ...r, connections: connections.map((c) => ({ name: c.name, provider: c.provider })), tier: 'W1' as const }));
  }

  /**
   * W1: a second person who may approve W1 here; the author only as the solo owner (typing the profile name) or when
   * `anyone` (the two-person rule is off and the API saw a person signed in with a code). Then the connections are stored.
   */
  approve(id: number, by: string, roles: string[], o: { comment?: string; solo?: SoloApproval; anyone?: boolean } = {}): ImportRequest {
    refuseSeat(by, `approve import #${id}`, roles);
    const f = this.file();
    const r = f.list.find((x) => x.id === id);
    if (!r || r.status !== 'waiting') throw new TransferError(404, `no import #${id} waits`);
    const own = r.by === by;
    if (!o.anyone) {
      const approvers = this.o.settings().approversW1();
      if (approvers.length && !roles.some((x) => approvers.includes(x))) throw new TransferError(403, `${by} may not approve a W1 change (${approvers.join(', ')})`);
      if (o.solo) { try { checkSolo(o.solo, by, own, this.o.workspace); } catch (e) { throw new TransferError(403, (e as Error).message); } }
      else if (own) throw new TransferError(403, 'connections with secrets from an import need a second person (four eyes): not its own author');
    }
    const conn = this.o.connections;
    if (!conn) throw new TransferError(409, 'connections are not available on this server');
    conn.mayChange(by, roles);
    const done: string[] = [];
    for (const c of r.connections) {
      const st = conn.rawStore.open(c.staged);
      let pub: Record<string, string> = {};
      try { pub = JSON.parse(st.public.fields ?? '{}') as Record<string, string>; } catch { /* none */ }
      conn.save({ name: c.name, provider: c.provider, fields: { ...pub, ...st.secret } }, by, roles);
      conn.rawStore.remove(c.staged);
      done.push(c.name);
    }
    Object.assign(r, { status: 'approved', decidedBy: by, decidedAt: this.now(), ...(o.comment ? { comment: o.comment } : {}) });
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'profile.import.approved', data: { workspace: this.o.workspace, id, connections: done, author: r.by, ...(o.solo ? { solo: true, self: true } : o.anyone ? { open: true, self: own } : {}) } });
    return r;
  }

  reject(id: number, by: string, comment?: string): ImportRequest {
    refuseSeat(by, `reject import #${id}`);
    const f = this.file();
    const r = f.list.find((x) => x.id === id);
    if (!r || r.status !== 'waiting') throw new TransferError(404, `no import #${id} waits`);
    for (const c of r.connections) this.o.connections?.rawStore.remove(c.staged);
    Object.assign(r, { status: 'rejected', decidedBy: by, decidedAt: this.now(), ...(comment ? { comment } : {}) });
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'profile.import.rejected', data: { workspace: this.o.workspace, id, ...(comment ? { comment } : {}) } });
    return r;
  }
}

function isStrings(v: unknown): v is Record<string, string> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
}

function yamlOf(b: ProfileBundle): string {
  const head = b.metadata.secrets
    ? '# dop profile export WITH SECRETS. Keep this text only inside its encrypted file.\n'
    : `# dop profile export of ${b.metadata.profile}. No secrets: every "${PLACEHOLDER}" is entered on import or in Connections → All sign-ins.\n`;
  return head + toYaml(b);
}

