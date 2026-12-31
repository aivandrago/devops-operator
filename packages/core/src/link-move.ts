/**
 * dop link: moving a person's stored sign-ins out of dop and onto their laptop (SPEC §9.1.9, docs/link.md).
 *
 * My sign-ins offers "Move to my laptop" for each PERSONAL credential: one the person connected themselves from their
 * own CLIs (its first version is theirs, cli-creds-service.ts) and whose sign-in a dop link can offer:
 * - a reference to a CLI sign-in (`host-config` of kubectl, aws, gcloud, gh; or `source: { cli: gh|glab }`);
 * - a stored copy of one (`dop.hypersurgery.dev/copied-from: gh · <host> · <account>`): its value is in dop's store.
 * Shared credentials (made by someone else, from the folder, a team's role or app) are never offered.
 *
 * Move needs the person's link online and offering the same name (`gh:github.com`, `kubectl:prod`): the Credential
 * then becomes `host-config, heldBy: link` under the same name, so what uses it keeps working through the laptop. A
 * stored copy's value is deleted from the store after that change is in force (a change that waits for approval keeps
 * it until then: Move again deletes it). The person confirms by typing the credential's name. Audited as link.moved.
 */
import type { Credential } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { linkIdOfRef, parseLinkId } from './link-kit.js';
import type { Settings } from './settings.js';
import type { ConnectionService } from './connection-service.js';
import type { LinkRunner } from './link-hub.js';

type Doc = Record<string, unknown>;
const COPIED = 'dop.hypersurgery.dev/copied-from';
const MOVED = 'dop.hypersurgery.dev/moved-copy';

export class LinkMoveError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface LinkMovable {
  credential: string;
  /** The name the link must offer. */
  link: string;
  /** reference: nothing stored, the credential only changes; copy: its stored value is deleted too; leftover: moved, the copy still to delete. */
  kind: 'reference' | 'copy' | 'leftover';
  /** Does the person's link offer it now (Move works now)? */
  offered: boolean;
  what: string;
}

export interface LinkMoveOptions {
  store: StateStore;
  workspace: string;
  settings: () => Settings;
  connections?: ConnectionService;
  links: LinkRunner;
}

export class LinkMove {
  constructor(private readonly o: LinkMoveOptions) {}

  private creds(): { name: string; doc: Doc; spec: Credential['spec'] }[] {
    const cat = this.o.settings().catalogue;
    return cat.ofKind('Credential').filter((e) => e.resource && e.workspace === this.o.workspace).map((e) => ({ name: e.name, doc: e.resource as unknown as Doc, spec: (e.resource as Credential).spec }));
  }

  /** Who made it: the author of its first version (a person who connected it from their CLIs), or none (the folder). */
  private author(name: string): string | undefined {
    try { return this.o.settings().history('Credential', name, this.o.workspace)[0]?.by; } catch { return undefined; }
  }

  /** The link name a credential's sign-in has, and how it is held now; undefined: not a sign-in a link offers. */
  private linkOf(c: { doc: Doc; spec: Credential['spec'] }): { link: string; kind: LinkMovable['kind']; what: string } | undefined {
    const ann = (((c.doc.metadata as Doc | undefined)?.annotations as Record<string, string> | undefined) ?? {});
    if (c.spec.heldBy === 'link') {
      const id = linkIdOfRef(c.spec.fromHostConfig);
      return ann[MOVED] && id ? { link: id, kind: 'leftover', what: `moved to your laptop; its stored copy ${ann[MOVED]} is still in dop` } : undefined;
    }
    if (c.spec.type === 'host-config') {
      const id = linkIdOfRef(c.spec.fromHostConfig);
      const tool = c.spec.fromHostConfig?.tool;
      return id && tool !== 'ssh' && tool !== 'glab' ? { link: id, kind: 'reference', what: `${tool} sign-in of your machine, by reference` } : undefined;
    }
    const src = c.spec.source as { cli?: string; host?: string } | undefined;
    if (src?.cli === 'gh' || src?.cli === 'glab') return { link: `${src.cli}:${src.host ?? (src.cli === 'gh' ? 'github.com' : 'gitlab.com')}`, kind: 'reference', what: `${src.cli} sign-in of your machine, by reference` };
    const from = ann[COPIED];
    const m = from ? /^(gh|glab) · ([^ ·]+)/.exec(from) : null;
    if (m && (c.spec.source as { store?: string } | undefined)?.store) return { link: `${m[1]}:${m[2]}`, kind: 'copy', what: `a stored copy of ${from}` };
    return undefined;
  }

  /** The person's credentials that can move to their laptop (theirs only; never a shared one). */
  movable(person: string): LinkMovable[] {
    return this.creds().flatMap((c) => {
      const l = this.linkOf(c);
      if (!l || !parseLinkId(l.link) || this.author(c.name) !== person) return [];
      return [{ credential: c.name, link: l.link, kind: l.kind, offered: this.o.links.offers(person, l.link), what: l.what }];
    });
  }

  /**
   * Move `credential` to `person`'s laptop: their link must offer the same name now; `confirm` is the credential's
   * name typed again. The Credential becomes heldBy link; a stored copy's value is deleted once that is in force.
   */
  move(person: string, credential: string, confirm: string): { credential: string; link: string; status: 'running' | 'proposed'; deleted?: string; proposal?: number; note: string } {
    const it = this.movable(person).find((x) => x.credential === credential);
    if (!it) throw new LinkMoveError(404, `${credential} is not a personal sign-in of yours that a dop link can hold (shared credentials stay where they are)`);
    if (confirm !== credential) throw new LinkMoveError(400, `confirm: type the credential's name (${credential}) to move it`);
    if (!it.offered) throw new LinkMoveError(409, `your dop link does not offer ${it.link} now: start dop link on your laptop and offer ${it.link}, then move it`);
    const c = this.creds().find((x) => x.name === credential)!;
    const ann = { ...((((c.doc.metadata as Doc | undefined)?.annotations as Record<string, string> | undefined) ?? {})) };
    let status: 'running' | 'proposed' = 'running';
    let proposal: number | undefined;
    const conn = it.kind === 'leftover' ? ann[MOVED] : it.kind === 'copy' ? (c.spec.source as { store?: string }).store : undefined;
    if (it.kind !== 'leftover') {
      const p = parseLinkId(it.link)!;
      const ref: Doc = { tool: p.tool, ...(p.tool === 'kubectl' ? { context: p.name } : p.tool === 'aws' ? { profile: p.name } : p.tool === 'gcloud' ? { configuration: p.name } : { host: p.name }) };
      const keep = c.spec.type === 'host-config' ? { ...(c.spec.fromHostConfig as unknown as Doc), ...ref } : ref;
      delete ann[COPIED];
      if (conn) ann[MOVED] = conn;
      const doc: Doc = {
        apiVersion: c.doc.apiVersion, kind: 'Credential',
        metadata: withAnnotations(c.doc.metadata as Doc, ann),
        spec: { type: 'host-config', heldBy: 'link', fromHostConfig: keep, ...(c.spec.mintTier ? { mintTier: c.spec.mintTier } : {}) },
      };
      let r;
      try { r = this.o.settings().save({ doc }, person, `moved to ${person}'s laptop (dop link ${it.link}): ${it.kind === 'copy' ? 'the stored copy is deleted' : 'nothing is kept in dop'}`); }
      catch (e) { throw new LinkMoveError(422, `${credential} cannot be held by a link as it is used now: ${(e as Error).message}`); }
      if (r.status === 'proposed') { status = 'proposed'; proposal = r.id; }
    }
    let deleted: string | undefined;
    if (conn && status === 'running') {
      if (!this.o.connections) throw new LinkMoveError(409, 'the stored connections are not available on this server');
      try { this.o.connections.remove(conn, person, [person]); deleted = conn; } catch (e) { throw new LinkMoveError(409, `moved, but the stored copy ${conn} was not deleted: ${(e as Error).message}`); }
      if (it.kind === 'leftover' || deleted) this.clearMark(credential, person);
    }
    this.o.store.audit({ actor: person, kind: 'link.moved', data: { workspace: this.o.workspace, credential, link: it.link, from: it.kind, status, ...(deleted ? { deleted } : {}), ...(proposal ? { proposal } : {}) } });
    const note = status === 'proposed'
      ? `The change waits for approval (proposal ${proposal}). Once it is approved, press Move again: the stored copy is deleted then.`
      : deleted ? `Moved: ${credential} is used only through your dop link now, and its stored copy is deleted from dop.` : `Moved: ${credential} is used only through your dop link now.`;
    return { credential, link: it.link, status, ...(deleted ? { deleted } : {}), ...(proposal ? { proposal } : {}), note };
  }

  /** The copy is gone: the mark that said it was still there goes too. */
  private clearMark(credential: string, by: string): void {
    const c = this.creds().find((x) => x.name === credential);
    const ann = { ...((((c?.doc.metadata as Doc | undefined)?.annotations as Record<string, string> | undefined) ?? {})) };
    if (!c || !ann[MOVED]) return;
    delete ann[MOVED];
    try { this.o.settings().save({ doc: { ...c.doc, metadata: withAnnotations(c.doc.metadata as Doc, ann) } }, by, 'the stored copy is deleted'); } catch { /* the mark is a note only */ }
  }
}

function withAnnotations(meta: Doc, ann: Record<string, string>): Doc {
  const { annotations: _a, ...rest } = meta ?? {};
  return Object.keys(ann).length ? { ...rest, annotations: ann } : rest;
}
