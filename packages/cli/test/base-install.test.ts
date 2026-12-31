/**
 * The base install (images/core/agents): what the image puts in /op/agents. One profile and its strictest rules, and
 * nothing a person did not add: no agent, tool server, playbook, intake, source or credential. The examples are a
 * catalogue (examples/agents, the template catalogue in Settings) that nothing loads by itself.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';
import { loadCatalogue } from '@devops-operator/resources';
import { serve, leftProfiles } from '../src/serve.js';
import { doctor } from '../src/doctor.js';

const ROOT = join(import.meta.dirname, '../../..');
const BASE = join(ROOT, 'images/core/agents');
const EXAMPLES = join(ROOT, 'examples/agents');
const ADDED_BY_PEOPLE = ['Agent', 'ToolServer', 'Playbook', 'Intake', 'Source', 'Credential', 'ModelConfig', 'ModelProvider'];

describe('the base install', () => {
  it('is one profile with the strictest rules and nothing else', () => {
    const cat = loadCatalogue(BASE);
    expect(cat.invalid).toEqual([]);
    expect(cat.entries.map((e) => `${e.kind}/${e.name}`).sort()).toEqual(['Policy/default', 'Workspace/main']);
    const pol = cat.find('Policy', 'default', 'main')!.resource!.spec as { autonomy?: string; environments: Record<string, { W0: string; W1: string; fourEyes?: boolean }> };
    expect(pol.autonomy).toBe('dry-run');
    for (const r of Object.values(pol.environments)) expect(r).toEqual({ W0: 'approve', W1: 'approve', fourEyes: true });
  });

  it('is what the image copies into /op/agents; the examples only sit in /app/examples', () => {
    const df = readFileSync(join(ROOT, 'images/core/Dockerfile'), 'utf8');
    expect(df).toContain('COPY images/core/agents /app/starter/agents');
    expect(df).toContain('cp -r /app/starter/agents/. /op/agents/');
    expect(df).not.toMatch(/cp -r \/app\/examples\/[^ ]* \/op\/agents/);
  });

  it('compose mounts no example folder', () => {
    const core = (parseAllDocuments(readFileSync(join(ROOT, 'compose.yaml'), 'utf8'))[0]!.toJS() as { services: { core: { volumes: string[] } } }).services.core;
    expect(core.volumes.filter((v) => v.includes('/op/agents'))).toEqual([]);
    expect(readFileSync(join(ROOT, 'compose.workers.yaml'), 'utf8')).toContain('${DOP_WS:-main}');
  });

  it('the examples carry no kagent tool server and still load', () => {
    const cat = loadCatalogue(EXAMPLES);
    expect(cat.invalid).toEqual([]);
    expect(cat.entries.filter((e) => /kagent/.test(e.name) || JSON.stringify(e.resource ?? {}).includes('kagent'))).toEqual([]);
  });

  it('a profile whose data is there but that no folder names is listed, never the known ones', () => {
    const d = mkdtempSync(join(tmpdir(), 'dop-left-'));
    for (const n of ['acme', 'main', 'old-name', '.trash']) { mkdirSync(join(d, n, 'kurwa'), { recursive: true }); }
    mkdirSync(join(d, 'empty')); mkdirSync(join(d, 'old-files')); writeFileSync(join(d, 'old-files', 'config.db'), '');
    expect(leftProfiles(d, ['main', 'old-name'])).toEqual(['acme']);
    expect(leftProfiles(join(d, 'none'), [])).toEqual([]);
  });

  it('doctor finds no failure in the resources of the base install (dop local update checks it after an update)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-base-doc-'));
    const out: string[] = [];
    await doctor(['--agents', BASE, '--data', join(dir, 'data'), '--store-key', join(dir, 'k')], { out: (x) => out.push(x), err: () => undefined }, { PATH: process.env.PATH });
    expect(out.filter((l) => /^fail\s+(resources|profile|policy|workspace)/.test(l))).toEqual([]);
    expect(out.join('\n')).toContain('main');
  });

  it('serves no example resource on a fresh start; a template adds one on request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-base-'));
    const token = 'b'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    const err: string[] = [];
    let done!: Promise<number>;
    const port = await new Promise<number>((r, j) => {
      done = serve(['--listen', '127.0.0.1:0', '--every', '60m', '--agents', BASE, '--data', join(dir, 'data'), '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: (s) => err.push(s) }, { signal: ac.signal, onListen: r });
      void done.then((c) => j(new Error(`serve ended with ${c}: ${err.join(' | ')}`)));
    });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as unknown };
    };
    try {
      const cat = (await call('GET', '/api/catalogue')).body as { kind: string; name: string; file: string }[];
      // only built-in parts of dop (the knowledge arbiter) besides the profile and its rules
      expect(cat.filter((e) => ADDED_BY_PEOPLE.includes(e.kind) && e.file !== '(built in)')).toEqual([]);
      expect(cat.filter((e) => e.kind === 'Workspace').map((e) => e.name)).toEqual(['main']);
      // the built-in fallback playbooks are dop's own: never listed as resources
      expect(cat.some((e) => e.kind === 'Playbook')).toBe(false);
      expect(err.join('\n')).not.toContain('config.db in');
      const list = (await call('GET', '/api/templates')).body as { templates: { id: string; exists: boolean }[] };
      expect(list.templates.find((t) => t.id === 'tools-cluster-read')!.exists).toBe(false);
      const add = await call('POST', '/api/templates/apply', { template: 'cred-github-token' });
      expect(add.status).toBe(200);
      const after = (await call('GET', '/api/catalogue')).body as { kind: string; name: string }[];
      expect(after.filter((e) => e.kind === 'Credential').map((e) => e.name)).toHaveLength(1);
    } finally { ac.abort(); await done; delete process.env.DOP_TOKEN; }
  }, 60_000);
});
