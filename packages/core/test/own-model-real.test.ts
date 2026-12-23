/**
 * Against a real own model (SPEC §5.1.1). Runs only with DOP_OWN_MODEL_URL (an Ollama server) and DOP_OWN_MODEL (a model
 * it serves, e.g. a tiny qwen2.5:0.5b-instruct on a CPU); skipped otherwise. Local only is on: Claude must never be asked.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { LocalOnlyError, Learner, QuickReview, Reviewer, RoutedModel, usageView, type ModelPort } from '../src/index.js';

const URL_ = process.env.DOP_OWN_MODEL_URL;
const MODEL = process.env.DOP_OWN_MODEL ?? 'qwen2.5:0.5b-instruct';
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe.runIf(!!URL_)('a real own model (Ollama)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dop-own-real-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'own.yaml'), [
    `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ModelProvider\nmetadata: { name: local, workspace: acme }\nspec: { type: ollama, url: "${URL_}", timeout: 300s, models: [{ name: "${MODEL}", contextTokens: 4096 }] }`,
    'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: OrgUnit\nmetadata: { name: acme-co, workspace: acme }\nspec: { level: company, title: Acme }',
    'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Service\nmetadata: { name: shop, workspace: acme }\nspec: { title: Shop }',
  ].join('\n---\n'));
  const pol = join(dir, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('spec:\n', `spec:\n  models:\n    localOnly: true\n    routes: { learn: ["local/${MODEL}"], wording: ["local/${MODEL}"] }\n`));
  const cat = loadCatalogue(dir);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const asked: string[] = [];
  const claude: ModelPort = {
    async structured(r) { asked.push(r.model); throw new Error('Claude must not be asked'); },
    async agent(r) { asked.push(r.model); throw new Error('Claude must not be asked'); },
  };
  const model = new RoutedModel({ claude, catalogue: () => cat, workspace: 'acme', store, log: (l) => console.log(l) });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner });
  const quick = new QuickReview({ store, know, workspace: 'acme', reviewer, learner, model });

  it('the catalogue is valid, the check sees the model', async () => {
    expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
    const c = await model.check('local');
    console.log('check:', JSON.stringify(c));
    expect(c.ok).toBe(true);
  });

  it('the learn step of a finished task runs on the own model: tokens counted at $0, nothing sent to Claude', async () => {
    const key = 'acme/shop#7';
    store.upsertTask({ key, workspace: 'acme', title: 'Renew the shop certificate', state: 'New' });
    store.audit({ task: key, actor: 'gitea:acme/shop', kind: 'ticket', data: { title: 'Renew the shop certificate', body: 'The TLS certificate of shop.example.com expires on Friday. It lives on host edge-1.' } });
    store.audit({ task: key, actor: 'core', kind: 'run', data: { argv: ['certbot', 'renew', '--cert-name', 'shop.example.com'], code: 0 } });
    store.audit({ task: key, actor: 'core', kind: 'report', data: { outcome: 'done', summary: 'The shop certificate lives on host edge-1 and was renewed with certbot renew; nginx reloaded.' } });
    store.setTaskState(key, 'Done');
    store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from: 'Verifying', to: 'Done', reason: 'verified' } });
    const [src] = learner.pending({ since: 0 });
    expect(src).toMatchObject({ kind: 'task', ref: key });
    const t0 = Date.now();
    const r = await learner.learn(src!, 'core');
    console.log(`learn: ${Date.now() - t0} ms`, JSON.stringify({ error: r.error ?? null, model: r.model, costUsd: r.costUsd, nodes: r.nodes, edges: r.edges, facts: r.facts }));
    const rows = store.auditRows(0, 10_000).filter((x) => x.kind === 'model.usage');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.data).toMatchObject({ what: 'learn', model: `local/${MODEL}`, provider: 'local', local: true, costUsd: 0 });
    expect(Number((rows[0]!.data as { inputTokens: number }).inputTokens)).toBeGreaterThan(50);
    expect(asked).toEqual([]);
    const u = usageView(store, { from: 0 });
    expect(u.own.calls).toBeGreaterThanOrEqual(1);
    expect(u.own.usd).toBe(0);
  }, 600_000);

  it('quick answers: the wording of the questions runs on the own model', async () => {
    know.addFact({ node: 'service:shop', text: 'The shop certificate is renewed on host edge-1 with certbot.', status: 'proposed', source: { kind: 'agent', by: 'core' } as never });
    know.addFact({ node: 'service:shop', text: 'Shop deploys only on Fridays.', status: 'proposed', source: { kind: 'agent', by: 'core' } as never });
    const before = store.auditRows(0, 10_000).filter((x) => x.kind === 'model.usage').length;
    const t0 = Date.now();
    quick.prepare('anna');
    await quick.settle();
    const v = quick.view();
    const rows = store.auditRows(0, 10_000).filter((x) => x.kind === 'model.usage').slice(before);
    console.log(`wording: ${Date.now() - t0} ms, ${rows.length} call(s); questions:`, JSON.stringify(v.questions.map((q) => ({ id: q.id, by: q.by, question: q.question }))));
    expect(v.questions.length).toBeGreaterThanOrEqual(2);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.data).toMatchObject({ model: `local/${MODEL}`, local: true, costUsd: 0 });
    expect(asked).toEqual([]);
  }, 600_000);

  it('local only: a job routed nowhere local is refused, never sent to Claude', async () => {
    await expect(model.structured({ role: 'triage', model: 'claude-opus-5-5', system: 's', prompt: 'p', schema: { type: 'object' } })).rejects.toBeInstanceOf(LocalOnlyError);
    expect(asked).toEqual([]);
  });
});
