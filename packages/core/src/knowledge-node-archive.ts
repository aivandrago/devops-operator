/**
 * Archive a node of the knowledge tree (a company, department, team or service), and restore it. The node goes the way
 * it came: a node of a Service or OrgUnit resource (what a knowledge template makes, or Settings) is deleted through the
 * config Delete (a tombstone version: Settings → Recently deleted and its history keep it); a node only the learn step
 * knows is rejected. Its facts (and those of its repositories, environments and cloud accounts) are retired with it, so
 * nothing of it is in the Tree, in search or in what steps get. A node with nodes under it is refused: archive those
 * first. Everything is kept in one audit row (`knowledge.node.archived`), so Undo and a restore later put the node and
 * its facts back as they were (`knowledge.node.restored`). A person only (api.ts).
 */
import { KnowledgeError, type ItemSnap, type KnowledgeStore, type StateStore } from '@devops-operator/state';
import type { Catalogue } from '@devops-operator/resources';
import type { KnowledgeTree, NodeKind } from './knowledge.js';
import type { SaveResult } from './settings.js';

export const ARCHIVABLE: readonly NodeKind[] = ['company', 'department', 'team', 'service'];
const SATELLITE: readonly NodeKind[] = ['repo', 'env', 'cloud'];

/** What the node is made of: a config resource of this profile, or a learned item. */
export type NodeBacking = { type: 'config'; kind: 'Service' | 'OrgUnit'; name: string; workspace: string; version: number } | { type: 'learned'; id: number; before: ItemSnap[]; after: ItemSnap[] };

export interface NodeArchive { archive: number; node: string; kind: NodeKind; title: string; facts: number; backing: NodeBacking['type'] }

/** The part of Settings this needs: the config Delete and its restore (a revert to the version before the tombstone). */
export interface ConfigPort {
  remove(kind: string, name: string, workspace: string | undefined, by: string, why?: string): { version: number };
  revert(kind: string, name: string, workspace: string | undefined, version: number, by: string, why?: string): SaveResult;
}

interface ArchivedRow { workspace: string; node: string; kind: NodeKind; title: string; backing: NodeBacking; before: ItemSnap[]; after: ItemSnap[] }

export class NodeArchiver {
  constructor(private readonly o: { store: StateStore; know: KnowledgeStore; tree: () => KnowledgeTree; catalogue: () => Catalogue; workspace: string; config?: () => ConfigPort }) {}

  /** What archiving would take with it: the facts, and the nodes under it that stop it. */
  plan(node: string): { node: string; kind: NodeKind; title: string; facts: number; children: { id: string; title: string }[]; backing: 'config' | 'learned' | null; why?: string } {
    const tree = this.o.tree();
    const n = tree.nodes.get(node);
    if (!n) throw new KnowledgeError(404, `no node ${node} in this profile's knowledge tree`);
    const own = [node, ...n.children.filter((c) => SATELLITE.includes(tree.nodes.get(c)?.kind as NodeKind))];
    const facts = this.o.know.listFacts({ nodes: own, status: ['confirmed', 'proposed'], limit: 100_000 }).length;
    const children = n.children.map((c) => tree.nodes.get(c)!).filter((c) => c && !SATELLITE.includes(c.kind)).map((c) => ({ id: c.id, title: c.title }));
    const b = this.backingOf(node);
    return { node, kind: n.kind, title: n.title, facts, children, backing: b.type, ...(b.why ? { why: b.why } : {}) };
  }

  private backingOf(node: string): { type: 'config' | 'learned' | null; kind?: 'Service' | 'OrgUnit'; name?: string; learned?: number; why?: string } {
    const tree = this.o.tree();
    const n = tree.nodes.get(node)!;
    if (!ARCHIVABLE.includes(n.kind)) return { type: null, why: `a ${n.kind} goes with its service: archive the service, or change the service in Settings` };
    const kind = n.kind === 'service' ? 'Service' as const : 'OrgUnit' as const;
    const name = node.replace(/^(service|org):/, '');
    const ours = this.o.catalogue().entries.find((e) => e.kind === kind && e.name === name && e.workspace === this.o.workspace && e.resource);
    if (ours) return { type: 'config', kind, name };
    const shared = this.o.catalogue().entries.find((e) => e.kind === kind && e.name === name && !e.workspace && e.resource);
    if (shared) return { type: null, why: `${kind} ${name} is shared with other profiles: delete it in Settings, where it is shared` };
    if (n.learned) return { type: 'learned', learned: n.learned.id };
    return { type: null, why: `${n.title} is not kept here as a resource or a learned node` };
  }

  /** Archive a node and its facts (refused while nodes hang under it). */
  archive(by: string, node: string, why?: string): NodeArchive {
    const p = this.plan(node);
    if (p.children.length) throw new KnowledgeError(409, `${p.title} has ${p.children.length === 1 ? 'a node' : `${p.children.length} nodes`} under it (${p.children.slice(0, 5).map((c) => c.title).join(', ')}${p.children.length > 5 ? ', …' : ''}): archive ${p.children.length === 1 ? 'it' : 'them'} first`);
    const b = this.backingOf(node);
    if (!b.type) throw new KnowledgeError(409, b.why ?? 'this node cannot be archived');
    const tree = this.o.tree();
    const n = tree.nodes.get(node)!;
    const own = [node, ...n.children.filter((c) => SATELLITE.includes(tree.nodes.get(c)?.kind as NodeKind))];
    const facts = this.o.know.listFacts({ nodes: own, status: ['confirmed', 'proposed'], limit: 100_000 });
    const refs = facts.map((f) => `F${f.id}`);
    const before = this.o.know.snapshots(refs);
    let backing: NodeBacking;
    // the node first: when the config Delete is refused (something still uses it), no fact has changed
    if (b.type === 'config') {
      const cfg = this.config();
      const r = cfg.remove(b.kind!, b.name!, this.o.workspace, by, why?.trim() || `archived the knowledge node ${n.title}`);
      backing = { type: 'config', kind: b.kind!, name: b.name!, workspace: this.o.workspace, version: r.version };
    } else {
      const lb = this.o.know.snapshots([`L${b.learned}`]);
      this.o.know.decideLearned(b.learned!, by, { to: 'rejected' });
      backing = { type: 'learned', id: b.learned!, before: lb, after: this.o.know.snapshots([`L${b.learned}`]) };
    }
    for (const f of facts) this.o.know.decideFact(f.id, 'retired', by);
    const after = this.o.know.snapshots(refs);
    const data: ArchivedRow = { workspace: this.o.workspace, node, kind: n.kind, title: n.title, backing, before, after };
    const row = this.o.store.audit({ actor: by, kind: 'knowledge.node.archived', data: { ...data, facts: refs.length, ...(why?.trim() ? { why: why.trim() } : {}) } });
    return { archive: row.seq, node, kind: n.kind, title: n.title, facts: refs.length, backing: backing.type };
  }

  /** The archives of this profile not restored yet, newest first (the restore list, and Recently deleted's link). */
  archived(): { archive: number; node: string; kind: NodeKind; title: string; facts: number; by: string; at: number; config?: { kind: string; name: string } }[] {
    const done = new Set(this.o.store.auditOf(['knowledge.node.restored']).map((r) => (r.data as { archive?: number }).archive));
    return this.o.store.auditOf(['knowledge.node.archived']).filter((r) => (r.data as ArchivedRow).workspace === this.o.workspace && !done.has(r.seq)).reverse().map((r) => {
      const d = r.data as ArchivedRow & { facts: number };
      return { archive: r.seq, node: d.node, kind: d.kind, title: d.title, facts: d.facts, by: r.actor, at: r.at, ...(d.backing.type === 'config' ? { config: { kind: d.backing.kind, name: d.backing.name } } : {}) };
    });
  }

  /** Undo an archive, or restore it later: the node comes back, and its facts as they were (unless one changed since). */
  restore(by: string, archive: number): { archive: number; node: string; title: string; facts: number; status: 'restored' | 'proposed'; proposal?: number } {
    const row = this.o.store.auditOf(['knowledge.node.archived']).find((r) => r.seq === archive && (r.data as ArchivedRow).workspace === this.o.workspace);
    if (!row) throw new KnowledgeError(404, `no archived node ${archive}`);
    if (this.o.store.auditOf(['knowledge.node.restored']).some((r) => (r.data as { archive?: number }).archive === archive)) throw new KnowledgeError(409, 'this node was restored already');
    const d = row.data as ArchivedRow;
    // the facts are checked before anything changes: one changed since stops the restore
    for (const a of d.after) {
      const now = this.o.know.snapshots([a.ref])[0];
      if (!now || now.status !== a.status || now.text !== a.text) throw new KnowledgeError(409, `${a.ref} was changed since: restore it by hand`);
    }
    // a resource brought back already (Recently deleted's Restore, or an approved restore): only the facts are left
    if (d.backing.type === 'config' && !this.o.tree().nodes.has(d.node)) {
      const r = this.config().revert(d.backing.kind, d.backing.name, d.backing.workspace, d.backing.version - 1, by, `restored the knowledge node ${d.title}`);
      // a restore that needs a second person waits for them; the facts come back with the next restore after it
      if (r.status === 'proposed') return { archive, node: d.node, title: d.title, facts: d.after.length, status: 'proposed', proposal: r.id };
    } else if (d.backing.type === 'learned') this.o.know.restore(d.backing.before, d.backing.after, by, 'restored with its node');
    if (d.after.length) this.o.know.restore(d.before, d.after, by, 'restored with its node');
    this.o.store.audit({ actor: by, kind: 'knowledge.node.restored', data: { workspace: this.o.workspace, archive, node: d.node, facts: d.after.length } });
    return { archive, node: d.node, title: d.title, facts: d.after.length, status: 'restored' };
  }

  private config(): ConfigPort {
    const c = this.o.config?.();
    if (!c) throw new KnowledgeError(409, 'settings are not available on this server');
    return c;
  }
}
