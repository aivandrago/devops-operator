import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type AutoFile } from '@devops-operator/resources';
import type { Finding } from '@devops-operator/state';
import { KnowledgeTree, routeFinding, ticketOwners, type Tracker } from '../src/index.js';

// SPEC §5.20.3: a finding goes to the Tickets repository of the nearest owner up the tree; rules first; else the default
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = `${M} Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: p }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { environments: {} }
---
${M} ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
${M} Agent
metadata: { name: coordinator }
spec: { role: coordinator, model: m, instructions: c.md }
---
${M} OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company, title: Acme }
---
${M} OrgUnit
metadata: { name: eng, workspace: acme }
spec: { level: department, parent: acme-co, title: Engineering }
---
${M} OrgUnit
metadata: { name: platform, workspace: acme }
spec: { level: team, parent: eng, title: Platform }
---
${M} OrgUnit
metadata: { name: data, workspace: acme }
spec: { level: team, parent: eng, title: Data }
---
${M} Service
metadata: { name: billing, workspace: acme }
spec: { team: platform, namespaces: [billing] }
---
${M} Service
metadata: { name: warehouse, workspace: acme }
spec: { team: data, namespaces: [warehouse] }
---
${M} Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  labels: [dop]
  repositories:
    - { repository: acme/ops, as: gitea-ops }
    - { repository: acme/platform, as: gitea-platform, owner: "org:platform" }
    - { repository: acme/sec, as: gitea-sec }
    - { repository: acme/eng-docs, roles: [knowledge], owner: "org:eng" }
`;
function world() {
  const d = mkdtempSync(join(tmpdir(), 'dop-route-'));
  writeFileSync(join(d, 'all.yaml'), YAML);
  writeFileSync(join(d, 'c.md'), 'coordinate');
  const cat = loadCatalogue(d);
  expect(cat.invalid.map((e) => `${e.name}: ${e.errors.join()}`)).toEqual([]);
  const tree = new KnowledgeTree(cat, 'acme');
  const tr = (name: string, repo: string): Tracker => ({ name: 'Gitea', source: `gitea:${name}`, repository: repo, fileIn: `Gitea ${repo}`, via: 'gitea', poll: async () => [], comment: async () => 'posted', transition: async () => 'moved' });
  const trackers = [tr('gitea-ops', 'acme/ops'), tr('gitea-platform', 'acme/platform'), tr('gitea-sec', 'acme/sec')];
  return { cat, tree, trackers, owners: ticketOwners(cat, 'acme', tree) };
}
const finding = (o: Partial<Finding> & { key: string }): Finding => ({ id: 1, workspace: 'acme', kind: 'source', title: `finding ${o.key}`, figure: 1, data: {}, proposal: '', hours: null, status: 'open', seen: 1, first: 0, last: 0, ...o } as Finding);
const OWNER: AutoFile = { tracker: 'gitea-ops', kinds: ['source'], route: 'owner' };

describe('findings → tickets by owner', () => {
  it('the owners of the Tickets repositories: set, else the company', () => {
    const w = world();
    expect([...w.owners.entries()].map(([n, x]) => [n, x.repo, x.owner])).toEqual([['gitea-ops', 'acme/ops', 'org:acme-co'], ['gitea-platform', 'acme/platform', 'org:platform'], ['gitea-sec', 'acme/sec', 'org:acme-co']]);
  });

  it('a service of a team with a Tickets repository: there, and it says why', () => {
    const w = world();
    const r = routeFinding(finding({ key: 'source:ward:billing-1', data: { namespace: 'billing', subject: 'Deployment billing/api' } }), OWNER, { ...w, sourceType: () => 'ward' });
    expect(r).toMatchObject({ to: 'gitea-platform', by: 'owner', service: 'billing', owner: 'org:platform', why: 'goes to acme/platform because service billing belongs to team platform' });
    expect(r.tracker!.source).toBe('gitea:gitea-platform');
  });

  it('up the tree to the company: a team without one, then the default; no service: the default', () => {
    const w = world();
    // warehouse: team data has none, department eng owns only a knowledge repository, the company owns acme/ops (and acme/sec)
    expect(routeFinding(finding({ key: 'source:finops:wh', data: { namespace: 'warehouse' } }), OWNER, { ...w, sourceType: () => 'finops' }))
      .toMatchObject({ to: 'gitea-ops', by: 'owner', owner: 'org:acme-co', why: 'goes to acme/ops because service warehouse belongs to company acme-co' });
    expect(routeFinding(finding({ key: 'source:skt:node-7', title: 'node-7 kernel limits' }), OWNER, { ...w, sourceType: () => 'skt' }))
      .toMatchObject({ to: 'gitea-ops', by: 'default', why: expect.stringMatching(/^goes to acme\/ops \(the company default\): no service matched/) });
  });

  it('rules first: kinds and words, the first that matches; fixed: always the tracker', () => {
    const w = world();
    const rule: AutoFile = { ...OWNER, rules: [{ kinds: ['source:finops'], words: ['security'], to: 'gitea-platform' }, { words: ['Security'], to: 'gitea-sec' }] };
    const sec = finding({ key: 'source:ward:sec-1', title: 'Security: a pod runs as root', data: { namespace: 'billing' } });
    expect(routeFinding(sec, rule, { ...w, sourceType: () => 'ward' })).toMatchObject({ to: 'gitea-sec', by: 'rule', why: 'goes to acme/sec by rule 2 (Security)' });
    expect(routeFinding(sec, { tracker: 'gitea-ops', kinds: ['source'] }, { ...w, sourceType: () => 'ward' })).toMatchObject({ to: 'gitea-ops', by: 'default', why: 'goes to acme/ops: the rule files every finding there' });
    // a rule's intake that is gone: no tracker, the filer stops there and says so
    expect(routeFinding(sec, { ...OWNER, rules: [{ words: ['root'], to: 'gone' }] }, { ...w, sourceType: () => 'ward' }).tracker).toBeUndefined();
  });
});
