import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { describe, expect, it } from 'vitest';
import { DEFAULTED, KINDS, applyDefaults, canonicalJson, jsonSchemas, loadCatalogue, sha256 } from '../src/index.js';

const ROOT = join(import.meta.dirname, '../../../examples');

function yamlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'prompts' ? [] : yamlFiles(p);
    return /\.ya?ml$/.test(n) ? [p] : [];
  });
}

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dop-def-'));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

const head = (kind: string, name: string, ws?: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}${ws ? `, workspace: ${ws}` : ''} }\n`;
const BASE = `${head('Workspace', 'acme')}spec: { model: sonnet }\n---\n${head('Policy', 'default')}---\n${head('ModelConfig', 'sonnet')}---\n${head('Agent', 'coordinator')}spec: { role: coordinator, instructions: p.md }\n---\n${head('Agent', 'task-default')}spec: { instructions: p.md }\n`;
const load = (more: string) => loadCatalogue(folder({ 'a.yaml': `${BASE}---\n${more}`, 'p.md': 'do it' }));
const entry = (more: string, kind: string, name: string) => load(more).entries.find((e) => e.kind === kind && e.name === name)!;

describe('examples load to the same effective objects as before defaults existed', () => {
  for (const set of ['agents', 'sandbox']) {
    it(`examples/${set}`, () => {
      const dir = join(ROOT, set);
      const cat = loadCatalogue(dir);
      expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
      let n = 0;
      for (const f of yamlFiles(dir)) {
        const rel = relative(dir, f);
        parseAllDocuments(readFileSync(f, 'utf8')).forEach((d, i) => {
          const raw = d.toJS() as Record<string, unknown> | null;
          if (!raw) return;
          const e = cat.entries.find((x) => x.file === rel && x.doc === i)!;
          expect(e.defaults, `${rel}#${i}`).toBeUndefined();
          expect(canonicalJson(e.resource)).toBe(canonicalJson(raw));
          // the hash tasks pin is unchanged (an agent's also covers its instructions)
          if (e.kind !== 'Agent') expect(e.hash).toBe(sha256(canonicalJson(raw)));
          n++;
        });
      }
      expect(n).toBeGreaterThan(5);
    });
  }
});

describe('defaults per kind', () => {
  it('Workspace: title, keychainPrefix, policy', () => {
    const e = loadCatalogue(folder({ 'a.yaml': `${head('Workspace', 'w1')}---\n${head('Policy', 'default')}` })).entries.find((x) => x.kind === 'Workspace')!;
    expect(e.status).toBe('Ready');
    expect(e.resource!.spec).toEqual({ title: 'w1', keychainPrefix: 'devops-operator/w1/', policy: 'default' });
    expect(e.defaults!.map((d) => d.path)).toEqual(['spec.title', 'spec.keychainPrefix', 'spec.policy']);
  });

  it('ModelConfig: model and route; the subscription spends no API key', () => {
    const e = entry('', 'ModelConfig', 'sonnet');
    expect(e.resource!.spec).toEqual({ model: 'claude-sonnet-5-5', route: 'subscription' });
  });

  it('Agent: role task, the workspace model', () => {
    const e = entry(`${head('Agent', 'helper', 'acme')}spec: { instructions: p.md }\n`, 'Agent', 'helper');
    expect(e.status).toBe('Ready');
    expect(e.resource!.spec).toMatchObject({ role: 'task', model: 'sonnet' });
  });

  it('Agent: no model when workspaces disagree, said in plain words', () => {
    const cat = loadCatalogue(folder({ 'a.yaml': `${head('Workspace', 'a')}spec: { model: m1 }\n---\n${head('Workspace', 'b')}spec: { model: m2 }\n---\n${head('Policy', 'default')}---\n${head('ModelConfig', 'm1')}---\n${head('ModelConfig', 'm2')}---\n${head('Agent', 'x')}spec: { instructions: p.md }\n`, 'p.md': 'x' }));
    const e = cat.entries.find((x) => x.kind === 'Agent')!;
    expect(e.status).toBe('Invalid');
    expect(e.errors.join(' ')).toContain("spec.model: required: name a ModelConfig");
  });

  it('Playbook: title, agent task-default, step tier R', () => {
    const e = entry(`${head('Playbook', 'look-around')}spec:\n  steps: [{ id: look, do: read the state }]\n`, 'Playbook', 'look-around');
    expect(e.status).toBe('Ready');
    expect(e.resource!.spec).toEqual({ title: 'look-around', agent: 'task-default', steps: [{ id: 'look', do: 'read the state', tier: 'R' }] });
  });

  it('Playbook: a step that writes is never defaulted to run: tier R is refused for an output', () => {
    const e = entry(`${head('Playbook', 'say')}spec:\n  steps: [{ id: say, do: comment, output: { kind: comment } }]\n`, 'Playbook', 'say');
    expect(e.status).toBe('Invalid');
    expect(e.errors.join(' ')).toContain('its tier is W0 or W1');
  });

  it('Intake: coordinator; a missing coordinator agent is explained', () => {
    const ok = entry(`${head('Intake', 'issues', 'acme')}spec: { type: gitea, repository: o/r, labels: [devops] }\n`, 'Intake', 'issues');
    expect(ok.status).toBe('Ready');
    expect((ok.resource!.spec as { coordinator: string }).coordinator).toBe('coordinator');
    const cat = loadCatalogue(folder({ 'a.yaml': `${head('Workspace', 'acme')}---\n${head('Policy', 'default')}---\n${head('Intake', 'i', 'acme')}spec: { type: gitea, repository: o/r, labels: [x] }\n` }));
    expect(cat.entries.find((x) => x.kind === 'Intake')!.errors.join(' ')).toContain('filled in by default: say which Agent to use');
  });

  it('Credential: source is the stored connection of the same name', () => {
    const e = entry(`${head('Credential', 'gitea', 'acme')}spec: { type: gitea-token, repositories: [o/r] }\n`, 'Credential', 'gitea');
    expect(e.status).toBe('Ready');
    expect((e.resource!.spec as { source: unknown }).source).toEqual({ store: 'gitea' });
    // a kubeconfig has no source of its own: nothing is filled
    expect(applyDefaults({ kind: 'Credential', metadata: { name: 'k' }, spec: { type: 'kubeconfig', cluster: 'eks:x' } })).toEqual([]);
  });

  it('ToolServer: read tools of kubernetes and gitea are R; any other tool must say its tier', () => {
    const k = entry(`${head('ToolServer', 'cluster')}spec: { type: kubernetes }\n`, 'ToolServer', 'cluster');
    expect(k.status).toBe('Ready');
    expect((k.resource!.spec as { tools: unknown[] }).tools).toEqual(['list', 'get', 'describe', 'logs', 'events'].map((name) => ({ name, tier: 'R' })));
    const k2 = entry(`${head('ToolServer', 'c2')}spec: { type: kubernetes, tools: [{ name: logs }] }\n`, 'ToolServer', 'c2');
    expect((k2.resource!.spec as { tools: unknown[] }).tools).toEqual([{ name: 'logs', tier: 'R' }]);
    const mcp = entry(`${head('ToolServer', 'm')}spec: { type: mcp-http, url: https://x.example, tools: [{ name: create_issue }] }\n`, 'ToolServer', 'm');
    expect(mcp.status).toBe('Invalid');
    expect(mcp.errors.join(' ')).toContain('spec.tools[0].tier: required: say how much the tool may do');
    const cli = entry(`${head('ToolServer', 'c')}spec: { type: cli }\n`, 'ToolServer', 'c');
    expect(cli.errors.join(' ')).toContain('spec.tools: required');
  });

  it('Policy: the sandbox rules, autonomy left to dry-run', () => {
    const e = entry(`${head('Policy', 'p2')}`, 'Policy', 'p2');
    expect(e.status).toBe('Ready');
    expect(e.resource!.spec).toEqual({ environments: { sandbox: { W0: 'auto', W1: 'approve' } }, never: ['force-push to a default branch', 'delete a repository', "change the bot's own permissions"], budgets: { usdPerTask: 3, usdPerDay: 10 }, wip: 1 });
    expect((e.resource!.spec as { autonomy?: string }).autonomy).toBeUndefined();
    // a written environments list is kept whole: nothing is added next to it
    const own = entry(`${head('Policy', 'p3')}spec: { environments: { prod: { W0: approve, W1: approve } } }\n`, 'Policy', 'p3');
    expect(own.resource!.spec).toEqual({ environments: { prod: { W0: 'approve', W1: 'approve' } } });
  });

  it('a written value always wins over the default', () => {
    const e = entry(`${head('Agent', 'c2', 'acme')}spec: { role: chat, model: sonnet, instructions: p.md }\n`, 'Agent', 'c2');
    expect(e.resource!.spec).toMatchObject({ role: 'chat', model: 'sonnet' });
    expect(e.defaults).toBeUndefined();
  });

  it('the JSON Schemas no longer require defaulted fields, and say the default', () => {
    const s = jsonSchemas() as Record<string, { required: string[]; properties: Record<string, { required?: string[]; properties: Record<string, { description?: string }> }> }>;
    expect(s.Intake!.properties.spec!.required).not.toContain('coordinator');
    expect(s.Intake!.properties.spec!.required).toContain('type');
    expect(s.Agent!.properties.spec!.required).toEqual(['instructions']);
    expect(s.Policy!.required).not.toContain('spec');
    expect(s.Intake!.properties.spec!.properties.coordinator!.description).toContain('default: coordinator');
    for (const k of KINDS) expect(DEFAULTED[k]).toBeDefined();
  });
});
