import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { intakeRepositories, keepLastGood, loadCatalogue, type Intake } from '../src/index.js';

// SPEC §5.20.1: one gitea Intake lists the repositories of its server; each is read as an intake of its own
const head = (kind: string, name: string, ws: string | null = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}${ws ? `, workspace: ${ws}` : ''} }\n`;
const BASE = [
  `${head('Workspace', 'acme', null)}spec: { model: sonnet, policy: default }`,
  `${head('Policy', 'default', null)}spec: { environments: { sandbox: { W0: auto, W1: approve } } }`,
  `${head('ModelConfig', 'sonnet', null)}`,
  `${head('Agent', 'coordinator', null)}spec: { role: coordinator, instructions: p.md }`,
  `${head('Agent', 'task-default', null)}spec: { instructions: p.md }`,
  `${head('Credential', 'gitea')}spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/ops"] }`,
  `${head('Credential', 'gitea-sandbox')}spec: { type: gitea-token, source: { store: gitea-sandbox }, repositories: ["acme/sandbox"] }`,
].join('\n---\n');
function load(...more: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-repos-'));
  writeFileSync(join(dir, 'a.yaml'), [BASE, ...more].join('\n---\n'));
  writeFileSync(join(dir, 'p.md'), 'do it');
  return loadCatalogue(dir);
}
const LIST = `${head('Intake', 'gitea')}spec:
  type: gitea
  credential: gitea
  labels: [dop]
  pollEvery: 2m
  repositories:
    - { repository: acme/ops, as: gitea-ops }
    - { repository: acme/sandbox, as: gitea-sandbox, credential: gitea-sandbox, labels: [devops], environment: sandbox }
    - { repository: acme/handbook, roles: [knowledge], owner: "org:platform" }
---
${head('OrgUnit', 'platform')}spec: { level: company }`;

describe('a gitea Intake that lists repositories', () => {
  it('is read as one ordinary intake per repository with the role tickets; the document stays one entry', () => {
    const cat = load(LIST);
    expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
    expect(cat.entries.filter((e) => e.kind === 'Intake').map((e) => e.name)).toEqual(['gitea']);
    const run = cat.ofKind('Intake');
    expect(run.map((e) => [e.name, e.via, e.viaIndex])).toEqual([['gitea-ops', 'gitea', 0], ['gitea-sandbox', 'gitea', 1]]);
    expect(run[0]!.resource!.spec).toEqual({ type: 'gitea', credential: 'gitea', labels: ['dop'], pollEvery: '2m', coordinator: 'coordinator', repository: 'acme/ops' });
    expect(run[1]!.resource!.spec).toMatchObject({ credential: 'gitea-sandbox', labels: ['devops'], environment: 'sandbox', repository: 'acme/sandbox' });
    expect(run[1]!.resource!.metadata.name).toBe('gitea-sandbox');
    // find and the operators of a workspace see the repositories, and find still finds the document by its name
    expect(cat.find('Intake', 'gitea-sandbox', 'acme')!.via).toBe('gitea');
    expect(cat.find('Intake', 'gitea', 'acme')!.expanded).toEqual(['gitea-ops', 'gitea-sandbox']);
    expect(cat.operatorsOf('acme').filter((e) => e.kind === 'Intake').map((e) => e.name)).toEqual(['gitea-ops', 'gitea-sandbox']);
    expect(intakeRepositories(cat.entries.find((e) => e.kind === 'Intake' && e.name === 'gitea')!.resource as Intake).map((r) => [r.name, r.roles, r.owner ?? null])).toEqual([
      ['gitea-ops', ['tickets'], null], ['gitea-sandbox', ['tickets'], null], ['gitea-handbook', ['knowledge'], 'org:platform'],
    ]);
  });

  it('names a repository <intake>-<name> without as; the old one-repository form is read as before', () => {
    const cat = load(`${head('Intake', 'git')}spec: { type: gitea, credential: gitea, labels: [dop], repositories: [{ repository: acme/ops }] }`,
      `${head('Intake', 'old')}spec: { type: gitea, credential: gitea-sandbox, labels: [dop], repository: acme/sandbox }`);
    expect(cat.invalid).toEqual([]);
    expect(cat.ofKind('Intake').map((e) => [e.name, e.via ?? null])).toEqual([['git-ops', 'git'], ['old', null]]);
    expect(intakeRepositories(cat.find('Intake', 'old', 'acme')!.resource as Intake)).toEqual([{ repository: 'acme/sandbox', name: 'old', index: -1, roles: ['tickets'], credential: 'gitea-sandbox', labels: ['dop'], enabled: true }]);
  });

  it('a repository is checked as an intake: its problem is the document\'s, and the whole document is not used', () => {
    const cat = load(`${head('Intake', 'gitea')}spec: { type: gitea, credential: gitea, labels: [dop], repositories: [{ repository: acme/ops }, { repository: acme/other, as: other }] }`);
    const doc = cat.entries.find((e) => e.kind === 'Intake' && e.name === 'gitea')!;
    expect(doc.status).toBe('Invalid');
    expect(doc.errors).toEqual(['spec.repositories[1] (other): acme/other is not in the repositories of credential gitea']);
    expect(cat.ofKind('Intake').every((e) => e.status === 'Invalid')).toBe(true);
  });

  it('refuses both forms, a repository twice, a name taken, and labels missing', () => {
    const errs = (spec: string, ...more: string[]) => load(`${head('Intake', 'gitea')}spec: ${spec}`, ...more).entries.find((e) => e.kind === 'Intake' && e.name === 'gitea')!.errors;
    expect(errs('{ type: gitea, credential: gitea, labels: [dop], repository: acme/ops, repositories: [{ repository: acme/ops }] }')).toContain('spec: repository or repositories, not both');
    expect(errs('{ type: gitea, credential: gitea, labels: [dop], repositories: [{ repository: acme/ops }, { repository: ACME/ops, as: two }] }')).toContain('spec.repositories[1]: ACME/ops is listed twice');
    expect(errs('{ type: gitea, credential: gitea, labels: [dop], repositories: [{ repository: acme/ops, as: taken }] }', `${head('Intake', 'taken')}spec: { type: gitea, credential: gitea, labels: [x], repository: acme/ops }`))
      .toContain('spec.repositories: "taken" is the name of another Intake: give this repository another as');
    expect(errs('{ type: gitea, credential: gitea, repositories: [{ repository: acme/ops }] }')).toEqual(['spec.repositories[0] (gitea-ops): spec.labels: a gitea intake needs labels: it never takes every issue']);
    expect(errs('{ type: jira, site: "https://x.atlassian.net", jql: "project = A", repositories: [{ repository: acme/ops }] }')).toEqual(['spec.repositories: only a gitea intake lists repositories']);
  });

  it('off: the intake or one repository; a shared document is taken by its name or a repository\'s', () => {
    const cat = load(`${head('Intake', 'gitea')}spec: { type: gitea, credential: gitea, labels: [dop], repositories: [{ repository: acme/ops, enabled: false }, { repository: acme/sandbox, credential: gitea-sandbox }] }`);
    expect(cat.ofKind('Intake').map((e) => [e.name, cat.isOff(e)])).toEqual([['gitea-ops', true], ['gitea-sandbox', false]]);
    const all = load(`${head('Intake', 'gitea')}spec: { type: gitea, credential: gitea, enabled: false, labels: [dop], repositories: [{ repository: acme/ops }] }`);
    expect(all.ofKind('Intake').map((e) => cat.isOff(e))).toEqual([true]);
  });

  it('the auto-filing rule may name the intake (its first repository) or a repository', () => {
    const pol = (tracker: string, labels = '') => `${head('Policy', 'p')}spec: { environments: { sandbox: { W0: auto, W1: approve } }, improve: { autoFile: { tracker: ${tracker}, kinds: [source]${labels} } } }`;
    expect(load(LIST, pol('gitea')).entries.find((e) => e.name === 'p')!.errors).toEqual([]);
    expect(load(LIST, pol('gitea-sandbox')).entries.find((e) => e.name === 'p')!.errors).toEqual([]);
    expect(load(LIST, pol('gitea-sandbox', ', labels: [devops]')).entries.find((e) => e.name === 'p')!.errors[0]).toMatch(/"devops" is a label gitea-sandbox reads issues by/);
  });

  it('roles and owner: the owner is a node of the tree; routing rules name an intake that can take their labels', () => {
    expect(load(LIST.replace('org:platform', 'org:nope')).entries.find((e) => e.kind === 'Intake' && e.name === 'gitea')!.errors).toEqual(['spec.repositories[2].owner: OrgUnit "nope" not found in workspace acme or shared']);
    const pol = (af: string) => load(LIST, `${head('Policy', 'p')}spec: { environments: { sandbox: { W0: auto, W1: approve } }, improve: { autoFile: ${af} } }`).entries.find((e) => e.name === 'p')!.errors;
    expect(pol('{ tracker: gitea-ops, route: owner, kinds: [source], rules: [{ kinds: [source:ward], words: [security], to: gitea-sandbox }] }')).toEqual([]);
    expect(pol('{ tracker: gitea-ops, route: owner, kinds: [source], rules: [{ to: gitea-sandbox }] }')).toEqual(['spec.improve.autoFile.rules[0]: give kinds or words, or it takes every finding']);
    expect(pol('{ tracker: gitea-ops, kinds: [source], rules: [{ words: [disk], to: nope }] }')[0]).toMatch(/rules\[0\]\.to: Intake "nope" not found/);
    expect(pol('{ tracker: gitea-ops, kinds: [source], labels: [devops], rules: [{ words: [disk], to: gitea-sandbox }] }')[0]).toMatch(/^spec\.improve\.autoFile\.rules\[0\]: labels: "devops" is a label gitea-sandbox reads issues by/);
  });

  it('hot reload: a broken new version keeps the last good document and its repositories', () => {
    const good = load(LIST);
    const bad = load(LIST.replace('as: gitea-ops }', 'as: gitea-ops }\n    - { repository: other/x }'));
    expect(bad.entries.find((e) => e.kind === 'Intake' && e.name === 'gitea')!.status).toBe('Invalid');
    const kept = keepLastGood(good, bad);
    expect(kept.ofKind('Intake').map((e) => [e.name, e.status])).toEqual([['gitea-ops', 'Ready'], ['gitea-sandbox', 'Ready']]);
  });
});
