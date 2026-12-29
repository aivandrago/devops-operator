/**
 * Findings → tickets by owner (SPEC §5.20.3): where the auto-filing rule files one finding. Plain code over the knowledge
 * tree and the repositories' owners, the same every time, so the page can show it before anything is filed:
 * the rule's own rules first (kinds and words → an intake), then the finding's service and the nearest owner up the tree
 * with a Tickets repository, then the company default (the rule's tracker).
 */
import { intakeRepositories, type AutoFile, type Catalogue, type Intake, type Service } from '@devops-operator/resources';
import type { Finding } from '@devops-operator/state';
import { findingKinds } from './autofile.js';
import { findingService } from './finding-actions.js';
import type { KnowledgeTree } from './knowledge.js';
import { intakeDocuments, repoOwner } from './repositories.js';
import type { Tracker } from './tracker.js';

export interface Route {
  /** The intake the ticket goes to (its tracker source without the type). */
  to: string;
  tracker?: Tracker;
  /** In words, for the page and the ticket: "goes to acme/platform because service billing belongs to team platform". */
  why: string;
  by: 'rule' | 'owner' | 'default';
  service?: string;
  /** The tree node that owns the repository it goes to. */
  owner?: string;
}

const intakeOf = (t: Tracker) => t.source.slice(t.source.indexOf(':') + 1);

/** The Tickets repositories of this workspace's gitea intakes with their owner node, by the intake name each runs as. */
export function ticketOwners(cat: Catalogue, workspace: string, tree: KnowledgeTree): Map<string, { repo: string; owner?: string; ownerLabel: string }> {
  const out = new Map<string, { repo: string; owner?: string; ownerLabel: string }>();
  for (const e of intakeDocuments(cat, workspace)) {
    for (const r of intakeRepositories(e.resource as Intake)) {
      if (!r.roles.includes('tickets')) continue;
      const o = repoOwner(tree, r.repository, r.owner);
      out.set(r.name, { repo: r.repository, ...(o.node ? { owner: o.node } : {}), ownerLabel: o.label });
    }
  }
  return out;
}

/** The Service a finding is about: what "Ticket" on a card finds, else the Service whose cluster and namespace it names. */
export function serviceOfFinding(tree: KnowledgeTree, f: Pick<Finding, 'title' | 'proposal' | 'data'>): { service?: string; why: string } {
  const m = findingService(tree, f);
  if (m.service) return { service: m.service, why: m.why };
  const cluster = typeof f.data.cluster === 'string' ? f.data.cluster : undefined;
  const ns = typeof f.data.namespace === 'string' ? f.data.namespace : /^[A-Za-z]+ ([a-z0-9-]+)\//.exec(String(f.data.subject ?? ''))?.[1];
  if (ns) {
    const hits = [...(tree.services as Map<string, Service['spec']>).entries()].filter(([, s]) => (s.namespaces ?? []).includes(ns) && (!cluster || !s.cluster || s.cluster === cluster));
    if (hits.length === 1) return { service: hits[0]![0], why: `namespace ${ns}${cluster ? ` in ${cluster}` : ''}` };
  }
  return { why: m.why };
}

const textOf = (f: Pick<Finding, 'title' | 'data' | 'key'>) =>
  [f.title, f.key, f.data.subject, f.data.checkID, f.data.source, f.data.topic, f.data.category].filter((x) => typeof x === 'string' && x).join('\n').toLowerCase();

/** Where the rule files this finding. `trackers`: those of the workspace; a route to one that is missing has no tracker. */
export function routeFinding(f: Finding, rule: AutoFile, o: {
  tree: KnowledgeTree; trackers: Tracker[]; owners: Map<string, { repo: string; owner?: string; ownerLabel: string }>; sourceType: (name: string) => string | undefined;
}): Route {
  const byName = (n: string) => o.trackers.find((t) => intakeOf(t) === n) ?? o.trackers.find((t) => t.via === n);
  const place = (n: string) => { const t = byName(n); return t?.repository ?? t?.fileIn ?? n; };
  // 1. the rule's own rules, in order
  const kinds = findingKinds(f, o.sourceType);
  const text = textOf(f);
  for (const [i, r] of (rule.rules ?? []).entries()) {
    if (r.kinds?.length && !r.kinds.some((k) => kinds.includes(k))) continue;
    if (r.words?.length && !r.words.every((w) => text.includes(w.toLowerCase()))) continue;
    const t = byName(r.to);
    const what = [r.kinds?.length ? r.kinds.join(', ') : '', r.words?.length ? r.words.join(' ') : ''].filter(Boolean).join(' · ');
    return { to: r.to, ...(t ? { tracker: t } : {}), by: 'rule', why: `goes to ${place(r.to)} by rule ${i + 1}${what ? ` (${what})` : ''}` };
  }
  const fallback = (why: string, service?: string): Route => {
    const t = byName(rule.tracker);
    return { to: rule.tracker, ...(t ? { tracker: t } : {}), by: 'default', why: `goes to ${place(rule.tracker)} (the company default): ${why}`, ...(service ? { service } : {}) };
  };
  if (rule.route !== 'owner') {
    const t = byName(rule.tracker);
    return { to: rule.tracker, ...(t ? { tracker: t } : {}), by: 'default', why: `goes to ${place(rule.tracker)}: the rule files every finding there` };
  }
  // 2. by owner: the finding's service, then up the tree to the first node that owns a Tickets repository
  const s = serviceOfFinding(o.tree, f);
  if (!s.service) return fallback(`no service matched (${s.why})`);
  const start = `service:${s.service}`;
  const chain = [start, ...o.tree.ancestors(start)];
  for (const node of chain) {
    const hits = [...o.owners.entries()].filter(([name, x]) => x.owner === node && byName(name));
    if (!hits.length) continue;
    const [name, x] = hits[0]!;
    const via = node === start ? `service ${s.service} owns it` : `service ${s.service} belongs to ${o.tree.labelOf(node)}`;
    return { to: name, tracker: byName(name)!, by: 'owner', why: `goes to ${x.repo} because ${via}`, service: s.service, owner: node };
  }
  return fallback(`service ${s.service} and the units above it own no Tickets repository`, s.service);
}
