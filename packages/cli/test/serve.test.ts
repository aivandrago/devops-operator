import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { stepAt, totp } from '@devops-operator/core';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('serve + api tokens', () => {
  it('a token, the API over a running loop, approve to Done, clean stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-serve-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'node group resized (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];

    expect((await cli('api', 'token', 'add', ...common)).code).toBe(2);
    const t = await cli('api', 'token', 'add', 'platform-lead', ...common);
    expect(t.code).toBe(0);
    const token = t.out.split('\n')[0]!;
    expect(token).toMatch(/^dop_/);
    expect((await cli('api', 'token', 'ls', ...common)).out).toContain('platform-lead');

    expect((await cli('task', 'new', 'PLAT-7', 'Resize', ...common)).out).toContain('waiting for approval of step apply');

    const ac = new AbortController();
    const out: string[] = [];
    let port = 0;
    const listening = new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '100ms', ...common], { out: (s) => out.push(s), err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }).then((c) => out.push(`exit ${c}`)); });
    await listening;
    const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(((await get('/api/tasks')) as unknown as { key: string; state: string }[]).map((x) => [x.key, x.state])).toEqual([['PLAT-7', 'AwaitingApproval']]);
    const a = await fetch(`http://127.0.0.1:${port}/api/tasks/PLAT-7/approve`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(a.status).toBe(202);
    let state = '';
    for (let i = 0; i < 50 && state !== 'Done'; i++) {
      state = ((await get('/api/tasks/PLAT-7')).task as { state: string }).state;
      if (state !== 'Done') await new Promise((r) => setTimeout(r, 100));
    }
    expect(state).toBe('Done');

    // sign-in with a one-time code: the link once, a code once, refusals audited
    expect(await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()).toEqual({ code: false });
    const u = await cli('api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common);
    const secret = /secret=([A-Z2-7]+)/.exec(u.out)![1]!;
    expect(u.out).toContain("add this link to anna's authenticator app");
    expect((await cli('api', 'user', 'ls', ...common)).out).toContain('anna (platform-lead)');
    expect(await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()).toEqual({ code: true });
    const signIn = (body: unknown) => fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await signIn({ name: 'anna', code: '000000' })).status).toBe(401);
    const code = totp(secret, stepAt(Date.now()));
    const ok = await signIn({ name: 'anna', code });
    expect(ok.status).toBe(200);
    const cookie = ok.headers.get('set-cookie')!.split(';')[0]!;
    expect(await (await fetch(`http://127.0.0.1:${port}/api/me`, { headers: { Cookie: cookie } })).json()).toMatchObject({ name: 'anna', roles: ['platform-lead'] });
    const again = await signIn({ name: 'anna', code });
    expect(again.status).toBe(401);
    expect(((await again.json()) as { error: string }).error).toContain('used already');
    const audit = (await cli('audit', 'export', join(dir, 'data', 'acme', 'state.db'))).out;
    expect(audit).toContain('api.signin');
    expect(audit).not.toContain(secret);
    expect(audit).not.toContain(code);
    expect((await cli('api', 'user', 'rm', 'anna', ...common)).out).toContain('user anna removed');
    ac.abort();
    for (let i = 0; i < 50 && !out.includes('exit 0'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(out[0]).toContain('API on http://127.0.0.1:');
    expect(out).toContain('exit 0');
    expect((await cli('api', 'token', 'rm', 'platform-lead', ...common)).code).toBe(0);
  }, 30_000);
});
