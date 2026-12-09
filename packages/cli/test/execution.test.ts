import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultKeyringSocket, executionConfig, TOOLBOX_DEFAULT } from '../src/execution.js';
import { run } from '../src/main.js';
import { openWorkspaceState } from '@devops-operator/state';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the execution path: workers, egress, keyring', () => {
  afterEach(() => { delete process.env.DOP_DOCKER; });

  it('reads flags first, then env, with safe defaults', () => {
    expect(executionConfig({}, { XDG_RUNTIME_DIR: '/run/user/1000' })).toEqual({
      keyring: '/run/user/1000/devops-operator/keyring.sock', keyringExplicit: false, toolbox: TOOLBOX_DEFAULT, network: 'none',
    });
    expect(defaultKeyringSocket({ XDG_RUNTIME_DIR: '/x' })).toBe('/x/devops-operator/keyring.sock');
    const env = { DOP_DOCKER: '/run/dop-docker/docker.sock', DOP_WORKER_NETWORK: 'dop-workers', DOP_EGRESS: '0.0.0.0:3128', DOP_EGRESS_URL: 'http://core:3128', DOP_KEYRING: '/k.sock' };
    expect(executionConfig({}, env)).toMatchObject({
      docker: '/run/dop-docker/docker.sock', network: 'dop-workers', keyring: '/k.sock', keyringExplicit: true,
      egress: { listen: { host: '0.0.0.0', port: 3128 }, url: 'http://core:3128' },
    });
    expect(executionConfig({ 'worker-network': 'other' }, env)).toMatchObject({ network: 'other' });   // a flag wins
    expect(executionConfig({ egress: '0.0.0.0:3128' }, {})).toMatch(/go together/);
    expect(executionConfig({ egress: 'nope', 'egress-url': 'http://core:3128', docker: '/d' }, {})).toMatch(/host:port/);
    expect(executionConfig({ egress: ':3128', 'egress-url': 'http://core:3128' }, {})).toMatch(/give --docker too/);
  });

  it('serve refuses a keyring bridge that was named but is not there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-exec-'));
    const r = await cli('serve', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none', '--listen', '127.0.0.1:0', '--keyring', join(dir, 'missing.sock'));
    expect(r.code).toBe(2);
    expect(r.err).toContain('no keyring bridge at');
  });

  it('with workers configured, the CLI queues a ticket for serve and never runs commands on its host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-exec-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      agentCalls: { plan: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform fmt -check .' } }] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    process.env.DOP_DOCKER = '/run/dop-docker/docker.sock';
    expect((await cli('task', 'new', 'PLAT-7', 'Resize', ...common)).out).toBe('PLAT-7: queued; serve picks it up on its next tick');
    const ran = await cli('task', 'run', 'PLAT-7', ...common);
    expect(ran.code).toBe(0);
    const st = openWorkspaceState(join(dir, 'data'), 'acme');
    const cmd = st.auditRows(0, 1000).find((x) => x.kind === 'run');
    st.close();
    expect(cmd?.data).toMatchObject({ argv: ['terraform', 'fmt', '-check', '.'], code: 126, error: 'commands run only in workers: let serve run this ticket' });
  }, 20_000);
});
