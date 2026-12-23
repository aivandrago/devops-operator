/** An Intake's default environment (spec.environment): only for a ticket that names none; never over a named one. */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Operator, ScriptedModel } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function catalogue(env: string): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-intake-env-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const p = join(dir, 'intake.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('  pollEvery: 60s\n', `  pollEvery: 60s\n  environment: ${env}\n`));
  return loadCatalogue(dir);
}

async function triage(cat: Catalogue, o: { environment: string; inputs?: { name: string; value: string }[]; source?: string }) {
  const store = new SqliteStateStore(':memory:');
  const model = new ScriptedModel({ structured: { triage: () => ({ summary: 's', playbook: 'p0-unknown', environment: o.environment, inputs: o.inputs ?? [], questions: [], tags: [] }) } });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  op.intake({ key: 'PLAT-1', title: 'the VPN drops', requester: 'dana' }, o.source ?? 'jira:platform-jira');
  await op.triage('PLAT-1');
  return { env: store.getTask('PLAT-1')!.env, why: store.auditOf(['task.environment'], { task: 'PLAT-1' }).map((r) => r.data) };
}

describe('Intake spec.environment', () => {
  it('a ticket that names no environment gets the intake default, and the task says why', async () => {
    const cat = catalogue('staging');
    expect(cat.invalid.flatMap((e) => e.errors)).toEqual([]);
    const r = await triage(cat, { environment: 'unknown' });
    expect(r.env).toBe('staging');
    expect(r.why).toEqual([{ environment: 'staging', why: 'from the intake default (Intake platform-jira): the ticket names no environment' }]);
  });

  it('never over a named one: triage or the environment input wins, also a stricter one', async () => {
    const cat = catalogue('dev');
    expect(await triage(cat, { environment: 'prod' })).toEqual({ env: 'prod', why: [] });
    expect(await triage(cat, { environment: 'unknown', inputs: [{ name: 'environment', value: 'prod' }] })).toEqual({ env: 'prod', why: [] });
  });

  it('only for tickets of that intake: another source keeps unknown (the strictest rule)', async () => {
    expect(await triage(catalogue('staging'), { environment: 'unknown', source: 'cli' })).toEqual({ env: undefined, why: [] });
  });

  it('must be an environment of the Policy', () => {
    const cat = catalogue('qa');
    expect(cat.invalid.find((e) => e.kind === 'Intake' && e.name === 'platform-jira')?.errors).toEqual(['spec.environment: "qa" is not an environment of Policy default (dev, staging, prod)']);
  });
});
