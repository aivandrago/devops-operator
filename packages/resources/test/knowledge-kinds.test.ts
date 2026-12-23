import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTED, jsonSchemas, loadCatalogue } from '../src/index.js';

const head = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const BASE = `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Workspace\nmetadata: { name: acme }\nspec: { model: sonnet }\n---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: default }\n---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ModelConfig\nmetadata: { name: sonnet }\n---\n${head('ToolServer', 'tf')}spec: { type: cli, image: x, tools: [{ name: plan, match: "terraform plan", tier: R }] }\n---\n${head('Credential', 'gitea-docs')}spec: { type: gitea-token, repositories: ["acme/*"] }\n---\n${head('Credential', 'aws')}spec: { type: aws-sts, roleArn: "arn:aws:iam::111111111111:role/x" }\n`;
function load(more: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kinds-'));
  writeFileSync(join(dir, 'a.yaml'), `${BASE}---\n${more}`);
  return loadCatalogue(dir);
}
const errs = (more: string, kind: string, name: string) => load(more).entries.find((e) => e.kind === kind && e.name === name)!.errors;

describe('OrgUnit and Service (the knowledge tree)', () => {
  it('defaults: title from the name, docsPath docs/', () => {
    const cat = load(`${head('OrgUnit', 'acme-co')}spec: { level: company }\n---\n${head('Service', 'billing')}spec: { team: acme-co, repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing }] }`);
    const svc = cat.entries.find((e) => e.kind === 'Service')!;
    expect(svc.status).toBe('Ready');
    expect(svc.resource!.spec).toMatchObject({ title: 'billing', repos: [{ docsPath: 'docs/' }] });
    expect(svc.defaults!.map((d) => d.path)).toEqual(['spec.title', 'spec.repos[0].docsPath']);
    expect(cat.entries.find((e) => e.kind === 'OrgUnit')!.resource!.spec).toMatchObject({ title: 'acme-co' });
    expect(DEFAULTED.Service.map((d) => d.path)).toContain('spec.repos[].docsPath');
    // the editor's schema does not require what has a default
    const s = jsonSchemas().Service as { properties: { spec: { required?: string[] } } };
    expect(s.properties.spec.required ?? []).not.toContain('title');
  });

  it('the tree only goes down: company, department, team; no loops', () => {
    const units = `${head('OrgUnit', 'co')}spec: { level: company }\n---\n${head('OrgUnit', 'dept')}spec: { level: department, parent: co }\n---\n${head('OrgUnit', 'team')}spec: { level: team, parent: dept }`;
    expect(load(units).invalid).toEqual([]);
    expect(errs(`${units}\n---\n${head('OrgUnit', 'up')}spec: { level: department, parent: team }`, 'OrgUnit', 'up')).toEqual(['spec.parent: "team" is a team; a department sits under a company']);
    expect(errs(`${head('OrgUnit', 'co')}spec: { level: company, parent: x }`, 'OrgUnit', 'co')[0]).toMatch(/a company is the top/);
    expect(errs(`${head('OrgUnit', 'lone')}spec: { level: team }`, 'OrgUnit', 'lone')[0]).toMatch(/sits under/);
  });

  it('references: team, dependsOn, toolServers, the credential of each repository and its list', () => {
    expect(errs(`${head('Service', 's')}spec: { team: nope, dependsOn: [s, other], toolServers: [tf, nope] }`, 'Service', 's')).toEqual([
      'spec.team: OrgUnit "nope" not found in workspace acme or shared',
      'spec.dependsOn: a service does not depend on itself',
      'spec.dependsOn: Service "other" not found in workspace acme or shared',
      'spec.toolServers: ToolServer "nope" not found in workspace acme or shared',
    ]);
    expect(errs(`${head('Service', 's')}spec: { repos: [{ host: gitea, credential: aws, repo: acme/x }] }`, 'Service', 's')[0]).toMatch(/is a aws-sts credential; core reads gitea docs with a gitea-token/);
    expect(errs(`${head('Service', 's')}spec: { repos: [{ host: gitea, credential: gitea-docs, repo: other/x }] }`, 'Service', 's')[0]).toMatch(/not in the repositories of credential gitea-docs/);
    expect(errs(`${head('Service', 's')}spec: { match: { alerts: { service: "(" } } }`, 'Service', 's')[0]).toMatch(/not a regular expression/);
    expect(load(`${head('Service', 's')}spec: { docsPath: x }`).entries.find((e) => e.kind === 'Service')!.status).toBe('Invalid');
  });

  it('the context budget on a Workspace or a Policy', () => {
    const cat = load(`apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: tight, workspace: acme }\nspec: { context: { knowledgeTokens: 500 } }`);
    expect(cat.entries.find((e) => e.name === 'tight')!.status).toBe('Ready');
    expect(load(`apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: tight, workspace: acme }\nspec: { context: { knowledgeTokens: -1 } }`).entries.find((e) => e.name === 'tight')!.status).toBe('Invalid');
  });
});
