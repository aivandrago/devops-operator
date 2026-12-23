import { describe, expect, it } from 'vitest';
import { localDigest, parseImage, pinned, registryDigest, toolbox, type Run } from '../src/toolbox.js';

const D = `sha256:${'a'.repeat(64)}`;
const E = `sha256:${'b'.repeat(64)}`;

function io() {
  const out: string[] = [], err: string[] = [];
  return { io: { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } }, out, err };
}

/** A machine with these commands; everything else is not installed. */
const machine = (answers: Record<string, string>): Run & { calls: string[] } => {
  const calls: string[] = [];
  const f = (async (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(' ')}`);
    const k = Object.keys(answers).find((x) => `${cmd} ${args.join(' ')}`.startsWith(x));
    return k ? { code: 0, stdout: answers[k]! } : { code: 127, stdout: '' };
  }) as Run & { calls: string[] };
  f.calls = calls;
  return f;
};

describe('toolbox pin', () => {
  it('reads image references the way Docker does', () => {
    expect(parseImage('docker.io/library/dop-toolbox:m8')).toEqual({ registry: 'docker.io', repository: 'library/dop-toolbox', tag: 'm8' });
    expect(parseImage('dop-toolbox')).toEqual({ registry: 'docker.io', repository: 'library/dop-toolbox', tag: 'latest' });
    expect(parseImage('ghcr.io/acme/toolbox:v1')).toEqual({ registry: 'ghcr.io', repository: 'acme/toolbox', tag: 'v1' });
    expect(parseImage('localhost:5000/toolbox:dev')).toEqual({ registry: 'localhost:5000', repository: 'toolbox', tag: 'dev' });
    expect(parseImage(`ghcr.io/acme/toolbox@${D}`)).toEqual({ registry: 'ghcr.io', repository: 'acme/toolbox', digest: D });
    expect(() => parseImage('Not An Image')).toThrow(/not an image reference/);
    expect(pinned('docker.io/library/dop-toolbox:m8', D)).toBe(`docker.io/library/dop-toolbox@${D}`);
    expect(pinned('localhost:5000/toolbox', D)).toBe(`localhost:5000/toolbox@${D}`);
  });

  it('local: Docker\'s RepoDigests of the same repository, else the node\'s containerd', async () => {
    const r = parseImage('docker.io/library/dop-toolbox:m8');
    const docker = machine({ 'docker image inspect': JSON.stringify([`ghcr.io/other/x@${E}`, `dop-toolbox@${D}`]) });
    expect(await localDigest(r, docker)).toEqual({ digest: D, from: 'Docker on this machine' });
    const crictl = machine({ 'crictl inspecti': JSON.stringify({ status: { repoDigests: [`docker.io/library/dop-toolbox@${D}`] } }) });
    expect(await localDigest(r, crictl)).toEqual({ digest: D, from: "the node's containerd (crictl)" });
    const ctr = machine({ 'ctr -n k8s.io images ls': `REF TYPE DIGEST SIZE PLATFORMS LABELS\ndocker.io/library/dop-toolbox:m8 application/vnd.oci.image.manifest.v1+json ${D} 400.1 MiB linux/amd64 -\n` });
    expect(await localDigest(r, ctr)).toEqual({ digest: D, from: "the node's containerd (ctr)" });
    expect(await localDigest(r, machine({}))).toBeUndefined();
  });

  it('registry: a HEAD of the manifest, with an anonymous pull token when it asks', async () => {
    const calls: string[] = [];
    const f = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      calls.push(`${init?.method ?? 'GET'} ${url}${init?.headers?.Authorization ? ' (token)' : ''}`);
      const h = (o: Record<string, string>) => ({ get: (n: string) => o[n.toLowerCase()] ?? null });
      if (url.startsWith('https://auth.docker.io/')) return { status: 200, headers: h({}), json: async () => ({ token: 'anon' }) };
      if (!init?.headers?.Authorization) return { status: 401, headers: h({ 'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/dop-toolbox:pull"' }), json: async () => ({}) };
      return { status: 200, headers: h({ 'docker-content-digest': D }), json: async () => ({}) };
    };
    expect(await registryDigest(parseImage('dop-toolbox:m8'), f)).toBe(D);
    expect(calls).toEqual([
      'HEAD https://registry-1.docker.io/v2/library/dop-toolbox/manifests/m8',
      'GET https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fdop-toolbox%3Apull',
      'HEAD https://registry-1.docker.io/v2/library/dop-toolbox/manifests/m8 (token)',
    ]);
  });

  it('prints the line to use, from DOP_TOOLBOX; says where the digest came from; fails plainly when there is none', async () => {
    const x = io();
    const run = machine({ 'crictl inspecti': JSON.stringify({ status: { repoDigests: [`docker.io/library/dop-toolbox@${D}`] } }) });
    expect(await toolbox(['pin'], x.io, { run, env: { DOP_TOOLBOX: 'docker.io/library/dop-toolbox:m8' }, fetch: async () => { throw new Error('no network'); } })).toBe(0);
    expect(x.out).toEqual([`DOP_TOOLBOX=docker.io/library/dop-toolbox@${D}`]);
    expect(x.err.join('\n')).toContain('crictl');
    const y = io();
    expect(await toolbox(['pin', '--image', 'ghcr.io/acme/toolbox:v1', '--from', 'local'], y.io, { run: machine({}), env: {} })).toBe(1);
    expect(y.err.join('\n')).toMatch(/no digest for ghcr.io\/acme\/toolbox:v1 on this machine/);
    const z = io();
    expect(await toolbox(['pin', '--image', `ghcr.io/acme/toolbox@${D}`], z.io, { env: {} })).toBe(0);
    expect(z.out).toEqual([`DOP_TOOLBOX=ghcr.io/acme/toolbox@${D}`]);
    expect(await toolbox(['pin', '--from', 'somewhere'], io().io, { env: {} })).toBe(2);
  });
});
