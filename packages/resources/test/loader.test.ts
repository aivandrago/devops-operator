import { mkdtempSync, mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keepLastGood, loadCatalogue, parseResources } from '../src/index.js';
import { globMatch } from '../src/glob.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dop-res-'));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

/** A copy of the examples with one file replaced, for reference-error tests. */
function examplesWith(rel: string, text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ex-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, rel), text);
  return dir;
}

const errorsOf = (dir: string, kind: string, name: string) =>
  loadCatalogue(dir).entries.find((e) => e.kind === kind && e.name === name)?.errors ?? [];

describe('examples/agents', () => {
  const cat = loadCatalogue(EXAMPLES);

  it('every example resource is Ready', () => {
    const bad = cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`);
    expect(bad).toEqual([]);
  });

  it('loads all nine kinds', () => {
    expect(new Set(cat.entries.map((e) => e.kind))).toEqual(
      new Set(['Workspace', 'ModelConfig', 'ToolServer', 'Credential', 'Agent', 'Playbook', 'Policy', 'Intake', 'Source']),
    );
  });

  it('resolves a scoped name before the shared one', () => {
    expect(cat.find('Policy', 'globex-strict', 'globex')?.workspace).toBe('globex');
    expect(cat.find('Policy', 'default', 'globex')?.workspace).toBeUndefined();
  });

  it('pins one hash per resource', () => {
    const pins = cat.pins();
    expect(Object.keys(pins)).toHaveLength(cat.entries.length);
    for (const h of Object.values(pins)) expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it('skips files under prompts/', () => {
    expect(cat.entries.some((e) => e.file.includes('prompts/'))).toBe(false);
  });
});

describe('schema errors', () => {
  const one = (yaml: string) => parseResources(yaml, 'x.yaml')[0]!;

  it('rejects an unknown field with its path', () => {
    const e = one('apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: p }\nspec: { environments: {}, autonmy: auto }\n');
    expect(e.status).toBe('Invalid');
    expect(e.errors.join()).toContain('/spec: unknown field "autonmy"');
  });

  it('Slack intake: channels auto or a list, team-group mentions', () => {
    const intake = (spec: string) => one(`apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Intake\nmetadata: { name: s }\nspec: { type: slack, coordinator: c, ${spec} }\n`);
    expect(intake('channels: auto, mentions: ["@sre", "@devops"], excludeChannels: ["#random"]').errors).toEqual([]);
    expect(intake('channels: ["#platform"]').errors).toEqual([]);
    expect(intake('channels: everything').status).toBe('Invalid');
    expect(intake('mentions: ["sre"]').errors.join()).toContain('/spec/mentions/0');
  });

  it('rejects an unknown kind and a wrong apiVersion', () => {
    const e = one('apiVersion: v1\nkind: Pod\nmetadata: { name: p }\nspec: {}\n');
    expect(e.errors.join()).toContain('unknown kind "Pod"');
    expect(e.errors.join()).toContain('/apiVersion');
  });

  it('lists the allowed values of a union', () => {
    const e = one('apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: p }\nspec: { environments: {}, autonomy: yolo }\n');
    expect(e.errors.join()).toContain('must be one of "dry-run", "assisted", "auto"');
  });

  it('refuses W0 auto for W1: W1 always needs a person', () => {
    const e = one('apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: p }\nspec: { environments: { dev: { W0: auto, W1: auto } } }\n');
    expect(e.status).toBe('Invalid');
  });

  it('reports YAML syntax errors', () => {
    expect(one('kind: [unclosed\n').errors[0]).toMatch(/^YAML:/);
  });

  it('ignores an empty trailing document', () => {
    expect(parseResources('apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: p }\nspec: { environments: {} }\n---\n', 'x.yaml')).toHaveLength(1);
  });
});

describe('reference checks', () => {
  it('an agent with a missing model is invalid', () => {
    const dir = examplesWith('agents/task-default.yaml', `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: task-default }
spec: { role: task, model: nope, instructions: prompts/task.md }
`);
    expect(errorsOf(dir, 'Agent', 'task-default').join()).toContain('ModelConfig "nope" not found');
  });

  it('an allow entry that matches no tool is invalid', () => {
    const dir = examplesWith('agents/task-default.yaml', `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: task-default }
spec:
  role: task
  model: sonnet-exec
  instructions: prompts/task.md
  tools: [{ server: aws-cli, allow: [delete-everything] }]
`);
    expect(errorsOf(dir, 'Agent', 'task-default').join()).toContain('"delete-everything" matches no tool of aws-cli');
  });

  it('a core-only credential cannot be given to an agent', () => {
    const dir = examplesWith('agents/task-default.yaml', `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: task-default }
spec: { role: task, model: sonnet-exec, instructions: prompts/task.md, credentials: [atlassian-bot] }
`);
    expect(errorsOf(dir, 'Agent', 'task-default').join()).toContain('held by core only');
  });

  it('a missing instruction file is invalid', () => {
    const dir = examplesWith('agents/task-default.yaml', `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: task-default }
spec: { role: task, model: sonnet-exec, instructions: prompts/missing.md }
`);
    expect(errorsOf(dir, 'Agent', 'task-default').join()).toContain('prompts/missing.md');
  });

  it('a workspace resource cannot reach another workspace', () => {
    const dir = examplesWith('intake.yaml', `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: platform-jira }
spec: { type: jira, site: https://example.atlassian.net, jql: x, coordinator: coordinator }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: devops-slack }
spec: { type: slack, channels: ["#x"], coordinator: coordinator }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: globex-jira, workspace: globex }
spec: { type: jira, site: https://globex.atlassian.net, jql: x, coordinator: coordinator }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: leak, workspace: globex }
spec: { model: claude-sonnet-5-5, route: api, credential: atlassian-bot }
`);
    // atlassian-bot belongs to acme: globex cannot see it
    expect(errorsOf(dir, 'ModelConfig', 'leak').join()).toContain('Credential "atlassian-bot" not found in workspace globex');
  });

  it('a credential type without its required fields is invalid', () => {
    const dir = folder({
      'w.yaml': `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: w }
spec: { title: W, keychainPrefix: devops-operator/w/, policy: p }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: p }
spec: { environments: {} }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: aws, workspace: w }
spec: { type: aws-sts, source: { keychain: k } }
`,
    });
    expect(errorsOf(dir, 'Credential', 'aws').join()).toContain('spec.roleArn: required for type aws-sts');
  });

  it('the keychain prefix must match the workspace name', () => {
    const dir = folder({
      'w.yaml': `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: w }
spec: { title: W, keychainPrefix: devops-operator/other/, policy: p }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: p }
spec: { environments: {} }
`,
    });
    expect(errorsOf(dir, 'Workspace', 'w').join()).toContain('must be "devops-operator/w/"');
  });

  it('duplicates are both invalid', () => {
    const p = `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: p }\nspec: { environments: {} }\n`;
    const cat = loadCatalogue(folder({ 'a.yaml': p, 'b.yaml': p }));
    expect(cat.invalid).toHaveLength(2);
    expect(cat.invalid[0]!.errors.join()).toContain('duplicate Policy "p"');
  });

  it('a changed instruction file changes the agent hash', () => {
    const a = loadCatalogue(EXAMPLES).find('Agent', 'task-default')!.hash;
    const dir = examplesWith('agents/prompts/task.md', 'changed instructions\n');
    expect(loadCatalogue(dir).find('Agent', 'task-default')!.hash).not.toBe(a);
  });
});

describe('hot reload', () => {
  it('serves the last good version when the file turns invalid', () => {
    const good = loadCatalogue(EXAMPLES);
    const broken = loadCatalogue(examplesWith('policy.yaml', 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: default }\nspec: { environments: 3 }\n'));
    expect(broken.find('Policy', 'default')).toBeUndefined();
    const served = keepLastGood(good, broken);
    const p = served.entries.find((e) => e.kind === 'Policy' && e.name === 'default')!;
    expect(p.stale).toBe(true);
    expect(p.status).toBe('Ready');
    expect(p.errors.length).toBeGreaterThan(0);
  });
});

describe('glob', () => {
  it.each([
    ['get_*', 'get_file', true],
    ['get_*', 'list_x', false],
    ['(filter|get)-*', 'get-log-events', true],
    ['(filter|get)-*', 'put-log-events', false],
    ['a.b', 'axb', false],
  ])('%s ~ %s = %s', (g, v, want) => expect(globMatch(g, v)).toBe(want));
});

describe('a core run may work in a folder inside the checkout', async () => {
  const { PlaybookSchema } = await import('../src/kinds.js');
  const find = (o: unknown): string | undefined => {
    if (!o || typeof o !== 'object') return undefined;
    const r = o as Record<string, unknown>;
    if (r.properties && (r.properties as Record<string, unknown>).planFile) return ((r.properties as Record<string, { pattern?: string }>).dir)!.pattern;
    for (const v of Object.values(r)) { const p = find(v); if (p) return p; }
    return undefined;
  };
  const re = new RegExp(find(PlaybookSchema)!);
  it('repo/infra is a folder; .. never is', () => {
    for (const ok of ['repo', 'repo/infra', 'repo/envs/prod']) expect(re.test(ok), ok).toBe(true);
    for (const bad of ['../x', 'repo/../x', 'repo/..', '/etc', 'repo/./x', '']) expect(re.test(bad), bad).toBe(false);
  });
});
