/**
 * Sources → Discover (docs/discover.md): what the host helper found on the person's machine, as proposals.
 *
 * - `view`: the findings by group, each with its warnings and the resources it would propose (with their plan: new,
 *   changed, the same, invalid, or a proposal waits already), and the diff against the last scan the person marked
 *   as seen (new, changed, removed). Names only: no finding holds a secret value, and nothing here reads one.
 * - `propose`: the ticked drafts become config proposals of the usual approval path (Settings.proposeAs), whatever
 *   their tier: nothing is in force until a person approves it. Permission rules are merged into the profile's Policy
 *   as one proposal. Discover never approves anything.
 * - `memoryPreview` / `memoryImport`: CLAUDE.md files and Claude memory notes as candidate facts, each with the node
 *   of the knowledge tree its text names; pieces that look secret were dropped by the helper already and are listed.
 *   Imported facts are proposed (Knowledge → To review), source "laptop memory: <file>"; a piece imported once is
 *   never imported again (by its content hash). The person's own preferences (memory of type feedback or user) are
 *   kept for that person only, not as workspace facts, unless they move one to a node.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PermissionRule, Policy, Workspace } from '@devops-operator/resources';
import type { KnowledgeStore, StateStore } from '@devops-operator/state';
import { ruleId, withRules } from './permissions.js';
import { GROUP_TITLES, memorySecretWhy, type DiscoverGroup, type Discovery, type Draft, type Finding, type MemoryCandidate } from './discover.js';
import type { HostHelper } from './host-helper.js';
import { KnowledgeTree, type TreeNode } from './knowledge.js';
import { refuseSeat } from './seats.js';
import type { Settings } from './settings.js';

type Doc = Record<string, unknown>;

export class DiscoverError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface Personal { hash: string; file: string; title: string; text: string; at: number }
interface DiscoverFile {
  /** The scan the person marked as seen: fingerprints and titles by finding id. */
  last?: { at: number; by: string; fingerprints: Record<string, string>; titles: Record<string, string> };
  /** Content hashes of memory pieces imported already. */
  imported: string[];
  /** Preferences of a person (memory of type feedback or user): theirs only. */
  personal: Record<string, Personal[]>;
}

export interface DiscoverServiceOptions {
  workspace: string;
  store: StateStore;
  settings: () => Settings;
  know?: KnowledgeStore;
  helper: () => HostHelper | undefined;
  /** data/<profile>/discover.json; none: in memory (tests). */
  statePath?: string;
  now?: () => number;
}

export type DraftPlan = 'new' | 'changed' | 'same' | 'invalid' | 'waiting';
export interface DraftView extends Omit<Draft, 'doc'> { key: string; doc: Doc; plan: DraftPlan; tier: 'now' | 'W1'; errors: string[]; pending?: number }
export interface FindingView extends Omit<Finding, 'drafts'> { change: 'new' | 'changed' | 'same'; drafts: DraftView[] }

export class DiscoverService {
  private mem: DiscoverFile = { imported: [], personal: {} };
  constructor(private readonly o: DiscoverServiceOptions) {}
  private now(): number { return (this.o.now ?? Date.now)(); }

  private file(): DiscoverFile {
    if (!this.o.statePath) return this.mem;
    try { return existsSync(this.o.statePath) ? { imported: [], personal: {}, ...JSON.parse(readFileSync(this.o.statePath, 'utf8')) as Partial<DiscoverFile> } : { imported: [], personal: {} }; } catch { return { imported: [], personal: {} }; }
  }
  private save(f: DiscoverFile): void {
    if (!this.o.statePath) { this.mem = f; return; }
    mkdirSync(dirname(this.o.statePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.o.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.o.statePath);
  }

  private helper(): HostHelper {
    const h = this.o.helper();
    if (!h) throw new DiscoverError(404, 'discover needs the host helper: start dop on your machine with `dop local up --discover` (docs/discover.md)');
    return h;
  }

  private async scan(): Promise<Discovery> {
    try { return await this.helper().scan(); } catch (e) { if (e instanceof DiscoverError) throw e; throw new DiscoverError(503, (e as Error).message); }
  }

  /** A draft as this profile would have it: its workspace, and for permission rules the profile's Policy with them added. */
  private docOf(d: Draft): Doc | undefined {
    const ws = this.o.workspace;
    if (d.kind === 'Policy') {
      // the profile's Policy in force (its Workspace names it), with the rules added; a shared one stays shared
      const s = this.o.settings();
      const w = s.catalogue.find('Workspace', ws)?.resource as Workspace | undefined;
      const e = s.catalogue.find('Policy', w?.spec.policy ?? 'default', ws);
      if (!e?.resource) return undefined;
      const doc = structuredClone(e.resource) as unknown as Doc;
      const spec = doc.spec as Policy['spec'];
      const have = spec.permissions ?? [];
      const taken = have.map((r) => r.id);
      const add = ((d.rules ?? []) as unknown as PermissionRule[]).filter((r) => !have.some((h) => h.id === r.id || (h.command === r.command && h.effect === r.effect)))
        .map((r) => { const id = taken.includes(r.id) ? ruleId(r.command, taken) : r.id; taken.push(id); return { ...r, id, at: new Date(this.now()).toISOString() }; });
      doc.spec = withRules(spec, { add });
      return doc;
    }
    const doc = structuredClone(d.doc);
    doc.metadata = { ...(doc.metadata as Doc), workspace: ws };
    return doc;
  }

  private draftView(d: Draft, also: Doc[]): DraftView {
    const s = this.o.settings();
    const doc = this.docOf(d);
    const key = `${d.kind}/${d.name}`;
    if (!doc) return { ...d, key, doc: d.doc, plan: 'invalid', tier: 'W1', errors: ['this profile has no Policy to add the rules to'] };
    const name = String((doc.metadata as Doc).name);
    const pending = s.pendingFor(d.kind, name, ((doc.metadata as Doc).workspace as string | undefined) || undefined);
    const c = s.check({ doc }, also);
    const plan: DraftPlan = pending ? 'waiting' : !c.ok ? 'invalid' : c.unchanged ? 'same' : c.isNew ? 'new' : 'changed';
    return { ...d, name, key: `${d.kind}/${name}`, doc, plan, tier: c.tier, errors: [...c.errors, ...c.breaks.map((b) => `breaks ${b}`)], ...(pending ? { pending: pending.id } : {}) };
  }

  /** The findings by group with the diff against the scan marked as seen. */
  async view() {
    const d = await this.scan();
    const f = this.file();
    const last = f.last;
    const docs = d.findings.flatMap((x) => x.drafts.map((y) => this.docOf(y)).filter((y): y is Doc => !!y));
    const findings: FindingView[] = d.findings.map((x) => ({
      ...x, change: !last ? 'new' : !(x.id in last.fingerprints) ? 'new' : last.fingerprints[x.id] !== x.fingerprint ? 'changed' : 'same',
      drafts: x.drafts.map((y) => this.draftView(y, docs)),
    }));
    const removed = last ? Object.keys(last.fingerprints).filter((id) => !d.findings.some((x) => x.id === id)).map((id) => ({ id, title: last.titles[id] ?? id })) : [];
    const groups = (Object.keys(GROUP_TITLES) as DiscoverGroup[]).map((g) => ({ id: g, title: GROUP_TITLES[g], findings: findings.filter((x) => x.group === g) })).filter((g) => g.findings.length);
    return {
      at: d.at, home: d.home, paths: d.paths, problems: d.problems, groups, removed,
      counts: { findings: findings.length, new: findings.filter((x) => x.change === 'new').length, changed: findings.filter((x) => x.change === 'changed').length, removed: removed.length, warnings: findings.reduce((n, x) => n + x.warnings.length, 0) },
      seen: last ? { at: last.at, by: last.by } : null,
    };
  }

  /** Mark this scan as seen: the next one is compared with it. */
  async markSeen(by: string): Promise<{ at: number }> {
    const d = await this.scan();
    const f = this.file();
    f.last = { at: d.at, by, fingerprints: Object.fromEntries(d.findings.map((x) => [x.id, x.fingerprint])), titles: Object.fromEntries(d.findings.map((x) => [x.id, x.title])) };
    this.save(f);
    return { at: d.at };
  }

  /**
   * Propose the picked drafts (`Kind/name` of the view). Each becomes a config proposal; none is in force before a
   * person approves it. The scan is marked as seen.
   */
  async propose(by: string, roles: string[], picks: unknown, why?: string): Promise<{ proposals: { id: number; kind: string; name: string; tier: 'now' | 'W1' }[]; failed: string[]; skipped: string[] }> {
    refuseSeat(by, 'propose from discover', roles);
    if (!Array.isArray(picks) || !picks.length || !picks.every((p) => typeof p === 'string')) throw new DiscoverError(400, 'picks: the Kind/name of the drafts to propose');
    const d = await this.scan();
    const all = d.findings.flatMap((x) => x.drafts.map((y) => ({ f: x, d: y })));
    const docs = all.map((x) => this.docOf(x.d)).filter((y): y is Doc => !!y);
    const proposals: { id: number; kind: string; name: string; tier: 'now' | 'W1' }[] = [];
    const failed: string[] = [];
    const skipped: string[] = [];
    // permission rules of several settings files: one Policy proposal with all of them
    const policy = all.filter((x) => x.d.kind === 'Policy' && (picks as string[]).includes(`Policy/${this.draftView(x.d, docs).name}`));
    const rest = all.filter((x) => x.d.kind !== 'Policy');
    const done = new Set<string>();
    for (const key of picks as string[]) {
      if (done.has(key)) continue;
      done.add(key);
      if (key.startsWith('Policy/')) {
        if (!policy.length) { skipped.push(`${key}: not found in this scan`); continue; }
        const merged: Draft = { ...policy[0]!.d, rules: policy.flatMap((x) => x.d.rules ?? []) };
        this.one(merged, docs, by, why ?? 'from Claude Code settings.json (discover)', proposals, failed, skipped);
        continue;
      }
      const hit = rest.find((x) => `${x.d.kind}/${x.d.name}` === key);
      if (!hit) { skipped.push(`${key}: not found in this scan`); continue; }
      this.one(hit.d, docs, by, why ?? `found on ${by}'s machine: ${hit.f.title} (${hit.f.file})`, proposals, failed, skipped);
    }
    this.o.store.audit({ actor: by, kind: 'discover.proposed', data: { workspace: this.o.workspace, proposals: proposals.map((p) => p.id), picked: (picks as string[]).length, failed: failed.length } });
    await this.markSeen(by);
    return { proposals, failed, skipped };
  }

  private one(d: Draft, docs: Doc[], by: string, why: string, proposals: { id: number; kind: string; name: string; tier: 'now' | 'W1' }[], failed: string[], skipped: string[]): void {
    const v = this.draftView(d, docs);
    if (v.plan === 'same') { skipped.push(`${v.key}: the same is in force already`); return; }
    if (v.plan === 'waiting') { skipped.push(`${v.key}: proposal #${v.pending} waits already`); return; }
    if (v.plan === 'invalid') { failed.push(`${v.key}: ${v.errors[0] ?? 'invalid'}`); return; }
    try { const p = this.o.settings().proposeAs(v.doc, docs, by, why); proposals.push({ id: p.id, kind: p.kind, name: p.name, tier: p.tier }); } catch (e) { failed.push(`${v.key}: ${(e as Error).message}`); }
  }

  // ---------------------------------------------------------------- memory

  private nodes(): TreeNode[] {
    const s = this.o.settings();
    return [...new KnowledgeTree(s.catalogue, this.o.workspace, this.o.know).nodes.values()].filter((n) => ['company', 'department', 'team', 'service'].includes(n.kind));
  }

  /** The node a text names: a service first, then a team, a department, the company; longer names first. */
  static nodeFor(text: string, nodes: TreeNode[]): TreeNode | undefined {
    const rank: Record<string, number> = { service: 0, team: 1, department: 2, company: 3 };
    const hay = text.toLowerCase();
    const hits = nodes.filter((n) => [n.name, n.title].some((x) => x && x.length >= 3 && new RegExp(`(^|[^a-z0-9-])${x.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9-]|$)`).test(hay)));
    hits.sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) || b.name.length - a.name.length);
    return hits[0] ?? nodes.find((n) => n.kind === 'company');
  }

  async memoryPreview(by: string) {
    let m: { candidates: MemoryCandidate[]; skipped: { file: string; title: string; why: string }[] };
    try { m = await this.helper().memory(); } catch (e) { if (e instanceof DiscoverError) throw e; throw new DiscoverError(503, (e as Error).message); }
    const f = this.file();
    const nodes = this.nodes();
    const mine = new Set((f.personal[by] ?? []).map((x) => x.hash));
    const candidates = m.candidates.map((c) => {
      const n = DiscoverService.nodeFor(c.text, nodes);
      const done = f.imported.includes(c.hash) || mine.has(c.hash) || (!!n && !!this.o.know?.duplicateOf(n.id, c.text));
      return { ...c, node: c.as === 'preference' ? null : n?.id ?? null, nodeTitle: c.as === 'preference' ? 'only you (your preferences)' : n ? `${n.kind} ${n.title || n.name}` : null, imported: done };
    });
    return { candidates, skipped: m.skipped, nodes: nodes.map((n) => ({ id: n.id, kind: n.kind, title: n.title || n.name })), preferences: (f.personal[by] ?? []).map(({ text: _t, ...p }) => p) };
  }

  /**
   * Import the picked pieces: { hash, node?, text? } each. A workspace piece becomes a proposed fact on its node
   * (Knowledge → To review); a preference stays the person's own unless a node is given. The same piece twice: once.
   */
  async memoryImport(by: string, roles: string[], items: unknown) {
    refuseSeat(by, 'import memory', roles);
    if (!Array.isArray(items) || !items.length || items.length > 500) throw new DiscoverError(400, 'items: 1 to 500 of { hash, node?, text? }');
    const know = this.o.know;
    if (!know) throw new DiscoverError(409, 'the knowledge store is not available on this server');
    const m = await this.helper().memory();
    const f = this.file();
    const nodes = this.nodes();
    const facts: number[] = [];
    const preferences: string[] = [];
    const skipped: string[] = [];
    for (const raw of items as { hash?: unknown; node?: unknown; text?: unknown }[]) {
      const c = m.candidates.find((x) => x.hash === raw?.hash);
      if (!c) { skipped.push(`${String(raw?.hash).slice(0, 12)}: not in this scan`); continue; }
      if (f.imported.includes(c.hash) || (f.personal[by] ?? []).some((x) => x.hash === c.hash)) { skipped.push(`${c.title}: imported already`); continue; }
      const text = typeof raw.text === 'string' && raw.text.trim() ? raw.text.trim().slice(0, 2000) : c.text;
      const why = memorySecretWhy(text);
      if (why) { skipped.push(`${c.title}: ${why}`); continue; }
      const node = typeof raw.node === 'string' && raw.node ? raw.node : c.as === 'preference' ? null : DiscoverService.nodeFor(text, nodes)?.id ?? null;
      if (!node) {
        if (c.as !== 'preference') { skipped.push(`${c.title}: no node of the knowledge tree (add a company first, or pick one)`); continue; }
        (f.personal[by] ??= []).push({ hash: c.hash, file: c.file, title: c.title, text, at: this.now() });
        preferences.push(c.title);
        continue;
      }
      if (know.duplicateOf(node, text)) { f.imported.push(c.hash); skipped.push(`${c.title}: the same fact is there already`); continue; }
      try {
        const fact = know.addFact({ node, text, status: 'proposed', source: { kind: 'import', by, note: `laptop memory: ${c.file}` } });
        facts.push(fact.id);
        f.imported.push(c.hash);
      } catch (e) { skipped.push(`${c.title}: ${(e as Error).message}`); }
    }
    this.save(f);
    this.o.store.audit({ actor: by, kind: 'discover.memory.imported', data: { workspace: this.o.workspace, facts, preferences: preferences.length, skipped: skipped.length } });
    return { facts, preferences, skipped };
  }
}
