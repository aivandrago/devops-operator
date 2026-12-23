/**
 * A profile from a template against a real serve: what it will make is shown before it is proposed; a second person
 * approves the profile; it starts with the template's rules and model, and its starter pack is added there by the same
 * checks as anywhere (W1 items are proposals for a person, what uses them waits); the org starter makes the tree.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

type Item = { kind: string; name: string; action: string; why: string[] };

describe('Settings → Profiles: start from a template', () => {
  let stop: (() => Promise<unknown>) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; });

  async function up(dir: string) {
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
    const add = async (name: string, roles: string[]) => {
      const out: string[] = [];
      await run(['api', 'token', 'add', name, '--roles', roles.join(','), '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
      return out.join('\n').split('\n')[0]!;
    };
    const t = { anna: await add('anna', ['platform-lead']), bob: await add('bob', ['platform-lead']) };
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => {
      done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common, '--model', 'none', '--store-key', join(dir, 'key', 'k')], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r });
      void done.then(() => r(0));
    });
    stop = async () => { ac.abort(); await done; stop = undefined; };
    const call = async (tok: string, method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> & { error?: string } };
    };
    return { t, call };
  }

  it('lists the templates, plans without saving, proposes, and once approved runs with its rules, model, pack proposals and tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-ptpl-'));
    const { t, call } = await up(dir);

    const list = (await call(t.anna, 'GET', '/api/profiles/templates')).body as { profiles: { id: string; pack?: string; packInputs?: unknown[] }[]; rules: { id: string }[]; models: { id: string }[]; org: { id: string } | null; errors: string[] };
    expect(list.errors).toEqual([]);
    expect(list.profiles.map((p) => p.id)).toEqual(['profile-aws-k8s-terraform', 'profile-gcp-k8s', 'profile-github', 'profile-self-hosted-git', 'profile-minimal']);
    expect(list.rules.map((r) => r.id)).toEqual(['rules-careful', 'rules-sandbox', 'rules-read-only']);
    expect(list.org?.id).toBe('pack-org-starter');
    expect(list.profiles.find((p) => p.id === 'profile-github')!.packInputs!.length).toBeGreaterThan(0);

    // every profile template plans cleanly with its defaults, in a profile that does not exist yet
    for (const p of list.profiles) {
      const r = await call(t.anna, 'POST', '/api/profiles/plan', { name: 'x', template: { id: p.id } });
      expect(r.status, `${p.id}: ${r.body.error}`).toBe(200);
      const all = [...(r.body.pack as { items: Item[] }).items, ...(r.body.org as { items: Item[] }).items];
      expect(all.filter((i) => i.action === 'error').map((i) => `${i.kind}/${i.name}: ${i.why.join('; ')}`), p.id).toEqual([]);
      expect(r.body.errors, p.id).toEqual([]);
    }

    const template = { id: 'profile-github', rules: 'rules-sandbox', model: 'model-subscription', org: true, inputs: { codeConnection: 'gh-bot', repositories: ['acme/app'] }, orgInputs: { company: 'acme', companyTitle: 'ACME' } };
    const plan = await call(t.anna, 'POST', '/api/profiles/plan', { name: 'gh', title: 'GitHub work', template });
    expect(plan.status, plan.body.error).toBe(200);
    expect((plan.body.profile as Item[]).map((i) => `${i.kind}/${i.name}`)).toEqual(['Workspace/gh', 'Policy/default', 'ModelConfig/sonnet']);
    const items = (plan.body.pack as { items: Item[] }).items;
    expect(items.find((i) => i.kind === 'Credential' && i.name === 'github')).toMatchObject({ action: 'create', why: [] });
    expect(items.filter((i) => i.kind === 'Agent').every((i) => i.action === 'propose')).toBe(true);
    expect(items.filter((i) => i.kind === 'Playbook').every((i) => i.action === 'after')).toBe(true);
    expect((plan.body.org as { items: Item[] }).items.map((i) => [`${i.kind}/${i.name}`, i.action])).toEqual([['OrgUnit/acme', 'create'], ['OrgUnit/platform', 'create'], ['Service/billing', 'create'], ['Service/shop', 'create']]);
    expect(plan.body.next).toEqual([
      expect.objectContaining({ kind: 'connection', credential: 'github', connection: 'gh-bot', provider: 'github' }),
      expect.objectContaining({ kind: 'connection', connection: 'claude', provider: 'claude' }),
    ]);
    // the plan saved nothing and made no profile
    expect((await call(t.anna, 'GET', '/w/gh/api/me')).status).toBe(404);
    // a bad input: said per input in the plan, refused by the proposal
    const bad = await call(t.anna, 'POST', '/api/profiles/plan', { name: 'gh', template: { ...template, inputs: { codeConnection: 'Not A Name' } } });
    expect(Object.keys((bad.body.pack as { problems: Record<string, string> }).problems)).toContain('codeConnection');
    expect((await call(t.anna, 'POST', '/api/profiles', { name: 'gh', title: 'GitHub work', template: { ...template, inputs: { codeConnection: 'Not A Name' } } })).body.error).toMatch(/template\.inputs\.codeConnection/);
    expect((await call(t.anna, 'POST', '/api/profiles', { name: 'gh', title: 'x', template: { id: 'nope' } })).status).toBe(400);
    expect((await call(t.anna, 'POST', '/api/profiles', { name: 'gh', title: 'x', template: { id: 'profile-github', rules: 'rules-starter' } })).status).toBe(400);
    expect((await call(t.anna, 'POST', '/api/profiles', { name: 'gh', title: 'x', from: 'acme', copy: ['Agent'], template })).body.error).toMatch(/template or from a copy/);

    // the proposal: W1, a second person approves it
    const p = await call(t.anna, 'POST', '/api/profiles', { name: 'gh', title: 'GitHub work', template });
    expect(p.status, p.body.error).toBe(200);
    const req = ((await call(t.bob, 'GET', '/api/profiles/manage')).body as { requests: { id: number; summary: string }[] }).requests[0]!;
    expect(req.summary).toBe('new profile gh (GitHub work) from the template GitHub: CI and releases: rules Sandbox: W0 on its own, W1 approved, model Claude (subscription), pack GitHub + GitHub Actions, the org starter');
    expect((await call(t.anna, 'POST', `/api/profiles/requests/${p.body.id}/approve`, {})).status).toBe(403);
    const ok = await call(t.bob, 'POST', `/api/profiles/requests/${p.body.id}/approve`, {});
    expect(ok.status, ok.body.error).toBe(200);

    // it runs with the template's rules and model
    expect((await call(t.anna, 'GET', '/w/gh/api/fleet')).body.autonomy).toBe('auto');
    const pol = (await call(t.anna, 'GET', '/w/gh/api/config/resources/Policy/default?workspace=gh')).body as { doc: { spec: { environments: Record<string, { W0: string }>; approvers: { W1: string[] } } } };
    expect(Object.values(pol.doc.spec.environments).every((e) => e.W0 === 'auto')).toBe(true);
    expect(pol.doc.spec.approvers.W1).toEqual(['platform-lead']);
    const ws = (await call(t.anna, 'GET', '/w/gh/api/config/resources/Workspace/gh')).body as { doc: { spec: { model: string; policy: string } } };
    expect(ws.doc.spec).toMatchObject({ model: 'sonnet', policy: 'default' });
    // the pack: the credential is in force at once; the agents granted it are proposals by anna; what uses them waits
    const props = (await call(t.anna, 'GET', '/w/gh/api/config/proposals')).body as unknown as { id: number; kind: string; name: string; by: string }[];
    expect(props.map((x) => `${x.kind}/${x.name}:${x.by}`)).toEqual(expect.arrayContaining(['Agent/ci-fixer:anna', 'Agent/release-manager:anna']));
    expect(props.some((x) => x.kind === 'Credential')).toBe(false);
    const res = (await call(t.anna, 'GET', '/w/gh/api/config/resources')).body as unknown as { kind: string; name: string }[];
    expect(res.some((r) => r.kind === 'Credential' && r.name === 'github')).toBe(true);
    expect(res.some((r) => r.kind === 'Playbook')).toBe(false);
    // the org starter made the tree at once
    const tree = (await call(t.anna, 'GET', '/w/gh/api/knowledge')).body as { nodes: { id: string }[] };
    expect(tree.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(['org:acme', 'org:platform', 'service:billing', 'service:shop']));
    // the card says what the template did
    const card = ((await call(t.anna, 'GET', '/api/profiles/manage')).body as { profiles: { name: string; template: { id: string; counts: Record<string, number>; failed: string[] } | null; connections: { missing: string[] } }[] }).profiles.find((x) => x.name === 'gh')!;
    expect(card.template).toMatchObject({ id: 'profile-github', failed: [] });
    expect(card.template!.counts.proposed).toBeGreaterThanOrEqual(1);
    expect(card.template!.counts.waiting).toBeGreaterThanOrEqual(1);
    expect(card.template!.counts.saved).toBeGreaterThanOrEqual(4);
    // a second person approves an agent's grant there (never anna): the playbooks that waited for it are made
    const fixer = props.find((x) => x.kind === 'Agent' && x.name === 'ci-fixer')!;
    expect((await call(t.anna, 'POST', `/w/gh/api/settings/proposals/${fixer.id}/approve`, {})).status).not.toBe(200);
    const ap = await call(t.bob, 'POST', `/w/gh/api/settings/proposals/${fixer.id}/approve`, {});
    expect(ap.status, ap.body.error).toBe(200);
    const after = (await call(t.anna, 'GET', '/w/gh/api/config/resources')).body as unknown as { kind: string; name: string }[];
    expect(after.some((r) => r.kind === 'Agent' && r.name === 'ci-fixer')).toBe(true);
    expect(after.some((r) => r.kind === 'Playbook' && r.name === 'red-ci')).toBe(true);
    // the other agent still waits for a second person, and so does what uses it
    const next = (await call(t.anna, 'GET', '/w/gh/api/config/proposals')).body as unknown as { kind: string; name: string; by: string }[];
    expect(next.map((x) => `${x.kind}/${x.name}:${x.by}`)).toContain('Agent/release-manager:anna');
    expect(((await call(t.anna, 'GET', '/w/gh/api/templates')).body as { waiting: unknown[] }).waiting.length).toBeGreaterThan(0);
    // the profile registry keeps the template, never a secret
    expect(JSON.parse(readFileSync(join(dir, 'data', 'profiles.json'), 'utf8')).profiles[0].template.id).toBe('profile-github');
  }, 90_000);

  it('a minimal profile: read-only rules, no model, no pack', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-ptpl-'));
    const { t, call } = await up(dir);
    const p = await call(t.anna, 'POST', '/api/profiles', { name: 'quiet', title: 'Quiet', template: { id: 'profile-minimal', model: '' } });
    expect(p.status, p.body.error).toBe(200);
    expect((await call(t.bob, 'POST', `/api/profiles/requests/${p.body.id}/approve`, {})).status).toBe(200);
    const res = (await call(t.anna, 'GET', '/w/quiet/api/config/resources')).body as unknown as { kind: string }[];
    expect(res.map((r) => r.kind).sort()).toEqual(['Policy', 'Workspace']);
    expect((await call(t.anna, 'GET', '/w/quiet/api/fleet')).body.autonomy).toBe('dry-run');
    const card = ((await call(t.anna, 'GET', '/api/profiles/manage')).body as { profiles: { name: string; template: { counts: Record<string, number> } | null }[] }).profiles.find((x) => x.name === 'quiet')!;
    expect(card.template!.counts).toEqual({ saved: 0, proposed: 0, waiting: 0, skipped: 0, failed: 0 });
  }, 60_000);
});
