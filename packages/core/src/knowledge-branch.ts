/**
 * Confirm a branch (SPEC §5.6.16, owner request 2026-12-25): "Confirm all on <node>" (optionally with everything below
 * it) for the facts that wait for review there. One preview, one confirm, Undo in the toast: the same rules as Accept
 * all recommended (§5.6.9): a person in the dashboard only, each item checked against the stamp the preview showed
 * (changed since: skipped and said), one audited batch with an entry per item, Undo of the whole batch for 7 days that
 * puts every fact back as it was (and a fact its correction had retired).
 *
 * What is left out of the confirm (listed in the preview): a starter fact with a `[to fill: …]` part (it needs its
 * answer first). A correction that would retire a fact a person wrote or confirmed is marked, and confirmed only when
 * the person leaves it ticked.
 */
import { randomBytes } from 'node:crypto';
import { TO_FILL, type Catalogue } from '@devops-operator/resources';
import { KnowledgeError, type Fact, type ItemSnap, type KnowledgeStore, type StateStore } from '@devops-operator/state';
import { KnowledgeTree, knownNode } from './knowledge.js';
import { isSeat } from './seats.js';
import { sameWorkspace } from './profile-rename.js';

export const BRANCH_UNDO_MS = 7 * 86_400_000;
export const BRANCH_MAX = 500;

export interface BranchItem {
  id: number;
  stamp: string;
  text: string;
  node: string;
  where: string;
  source: string;
  confidence: number | null;
  /** It would retire a fact a person wrote or confirmed (a correction). */
  person: boolean;
  replaces?: { id: number; text: string };
}
export interface BranchPreview {
  node: string;
  where: string;
  below: boolean;
  items: BranchItem[];
  /** Left out: starter facts with a blank. */
  skipped: { id: number; text: string; where: string; why: string }[];
}
export interface BranchBatch {
  id: string;
  by: string;
  at: number;
  node: string;
  below: boolean;
  confirmed: number[];
  skipped: { id: number; why: string }[];
  undone?: { by: string; at: number; facts: number[]; left: { id: number; why: string }[] };
}

export class BranchError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** The stamp of a fact as the preview showed it: it changes with every edit or decision. */
export const factStamp = (f: Fact) => `${f.id}:${f.updated}:${f.status}:${f.node}:${f.hash.slice(0, 12)}`;

export class BranchConfirm {
  constructor(private readonly o: { store: StateStore; know: KnowledgeStore; catalogue: () => Catalogue; workspace: string; now?: () => number }) {}
  private get now(): number { return (this.o.now ?? Date.now)(); }
  private tree(): KnowledgeTree { return new KnowledgeTree(this.o.catalogue(), this.o.workspace, this.o.know); }

  /** What "Confirm all on <node>" would confirm: the proposed facts on it (and below it), each with its stamp. */
  preview(node: string, below: boolean): BranchPreview {
    const tree = this.tree();
    if (!knownNode(tree, node)) throw new BranchError(404, `${node} is not a node of this profile's knowledge tree`);
    const nodes = below && !node.startsWith('task:') ? tree.subtree(node) : [node];
    const where = (n: string) => (n.startsWith('task:') ? `task ${n.slice(5)}` : tree.nodes.get(n)?.title || tree.labelOf(n));
    const items: BranchItem[] = [];
    const skipped: BranchPreview['skipped'] = [];
    for (const f of this.o.know.listFacts({ nodes, status: ['proposed'], limit: BRANCH_MAX * 2 }).reverse()) {
      if (TO_FILL.test(f.text)) { skipped.push({ id: f.id, text: f.text, where: where(f.node), why: 'a starter fact: fill in its blank first' }); continue; }
      const old = f.replaces ? this.o.know.getFact(f.replaces) : undefined;
      const person = !!old && old.status === 'confirmed' && (old.source.kind === 'person' || !!old.decidedBy && !['learn', 'recheck', 'vacuum'].includes(old.decidedBy));
      items.push({ id: f.id, stamp: factStamp(f), text: f.text, node: f.node, where: where(f.node), source: f.source.kind === 'learned' ? `learned${f.source.origin ? ` from ${f.source.origin.kind} ${f.source.origin.ref}` : ''}` : f.source.kind === 'agent' ? `proposed by an agent${f.source.task ? ` in ${f.source.task}` : ''}` : `${f.source.kind} ${f.source.by}`,
        confidence: f.source.confidence ?? null, person, ...(old ? { replaces: { id: old.id, text: old.text } } : {}) });
      if (items.length >= BRANCH_MAX) break;
    }
    return { node, where: where(node), below, items, skipped };
  }

  /** Confirm the items the person saw (id and stamp), as that person; one batch. A changed item is skipped and said. */
  confirm(by: string, b: { node?: unknown; below?: unknown; items?: unknown }): BranchBatch {
    if (isSeat(by)) throw new BranchError(403, `${by} may not confirm facts: a person of the profile confirms`);
    const node = String(b.node ?? '');
    if (!knownNode(this.tree(), node)) throw new BranchError(404, `${node} is not a node of this profile's knowledge tree`);
    const below = b.below === true;
    if (!Array.isArray(b.items) || !b.items.length) throw new BranchError(400, 'items: [{ id, stamp }] from the preview');
    if (b.items.length > BRANCH_MAX) throw new BranchError(400, `at most ${BRANCH_MAX} at once`);
    const allowed = new Set(this.preview(node, below).items.map((i) => i.id));
    const id = `B${this.now.toString(36)}${randomBytes(3).toString('hex')}`;
    const confirmed: number[] = [];
    const skipped: { id: number; why: string }[] = [];
    const entries: { ref: string; before: ItemSnap[]; after: ItemSnap[] }[] = [];
    for (const x of b.items as { id?: unknown; stamp?: unknown }[]) {
      const fid = Number(x?.id);
      const f = Number.isInteger(fid) ? this.o.know.getFact(fid) : undefined;
      if (!f) { skipped.push({ id: fid, why: 'gone' }); continue; }
      if (!allowed.has(fid)) { skipped.push({ id: fid, why: f.status === 'proposed' ? 'not in this branch, or a starter fact with a blank' : `${f.status} already` }); continue; }
      if (factStamp(f) !== String(x.stamp ?? '')) { skipped.push({ id: fid, why: 'changed since the preview' }); continue; }
      const refs = [`F${fid}`, ...(f.replaces ? [`F${f.replaces}`] : [])];
      const before = this.o.know.snapshots(refs);
      try { this.o.know.decideFact(fid, 'confirmed', by); } catch (e) { if (e instanceof KnowledgeError) { skipped.push({ id: fid, why: e.message }); continue; } throw e; }
      const after = this.o.know.snapshots(refs);
      entries.push({ ref: `F${fid}`, before, after });
      confirmed.push(fid);
      this.o.store.audit({ actor: by, kind: 'knowledge.branch.item', data: { workspace: this.o.workspace, batch: id, fact: fid, node: f.node } });
    }
    this.o.store.audit({ actor: by, kind: 'knowledge.branch.batch', data: { workspace: this.o.workspace, id, node, below, confirmed, skipped, entries } });
    return { id, by, at: this.now, node, below, confirmed, skipped };
  }

  /** The batches of the last 7 days, newest first. */
  batches(): BranchBatch[] {
    const out = new Map<string, BranchBatch>();
    for (const r of this.o.store.auditOf(['knowledge.branch.batch', 'knowledge.branch.undo'], { sinceMs: this.now - BRANCH_UNDO_MS })) {
      const d = r.data as Record<string, unknown>;
      if (!sameWorkspace(this.o.workspace, d.workspace as string | undefined)) continue;
      if (r.kind === 'knowledge.branch.batch') out.set(String(d.id), { id: String(d.id), by: r.actor, at: r.at, node: String(d.node), below: !!d.below, confirmed: (d.confirmed as number[]) ?? [], skipped: (d.skipped as BranchBatch['skipped']) ?? [] });
      else { const b = out.get(String(d.id)); if (b) b.undone = { by: r.actor, at: r.at, facts: (d.facts as number[]) ?? [], left: (d.left as { id: number; why: string }[]) ?? [] }; }
    }
    return [...out.values()].sort((a, b) => b.at - a.at);
  }

  /** Undo of a batch: each fact back as it was (proposed, and the fact its correction retired), unless changed since. */
  undo(by: string, batch: string): BranchBatch {
    if (isSeat(by)) throw new BranchError(403, `${by} may not change facts`);
    const row = this.o.store.auditOf(['knowledge.branch.batch'], { sinceMs: this.now - BRANCH_UNDO_MS }).find((r) => (r.data as { id?: string }).id === batch && sameWorkspace(this.o.workspace, (r.data as { workspace?: string }).workspace));
    if (!row) throw new BranchError(404, `no batch ${batch} in the last 7 days`);
    if (this.batches().find((b) => b.id === batch)?.undone) throw new BranchError(409, 'undone already');
    const facts: number[] = [];
    const left: { id: number; why: string }[] = [];
    for (const e of (row.data as { entries?: { ref: string; before: ItemSnap[]; after: ItemSnap[] }[] }).entries ?? []) {
      try { this.o.know.restore(e.before, e.after, by, `undone: confirm all (${batch})`); facts.push(Number(e.ref.slice(1))); }
      catch (x) { if (x instanceof KnowledgeError) left.push({ id: Number(e.ref.slice(1)), why: x.message }); else throw x; }
    }
    this.o.store.audit({ actor: by, kind: 'knowledge.branch.undo', data: { workspace: this.o.workspace, id: batch, facts, left } });
    return this.batches().find((b) => b.id === batch)!;
  }
}
