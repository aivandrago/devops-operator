import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DockerApi, DockerProxy, LABEL_WS, WorkerPool, checkCreate, makeRedactor } from '../src/index.js';

const O = { images: ['toolbox@', 'alpine:3.20'], networks: ['dop-acme-egress'], workspaces: ['acme'] };
const good = () => ({
  Image: 'toolbox@sha256:1', User: '10001:10001', Labels: { [LABEL_WS]: 'acme' },
  HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], NetworkMode: 'none', Tmpfs: { '/work': 'rw' } },
});

describe('docker-proxy: what a worker container may be', () => {
  it('lets our own hardened spec through', () => {
    expect(checkCreate(good(), O)).toEqual({ ok: true });
    expect(checkCreate({ ...good(), HostConfig: { ...good().HostConfig, NetworkMode: 'dop-acme-egress' } }, O)).toEqual({ ok: true });
  });
  it.each([
    ['another image', { Image: 'ubuntu' }, 'image'],
    ['a foreign workspace', { Labels: { [LABEL_WS]: 'globex' } }, 'workspace'],
    ['root', { User: '0' }, 'root'],
    ['no user', { User: '' }, 'root'],
    ['privileged', { HostConfig: { ...good().HostConfig, Privileged: true } }, 'privileged'],
    ['a writable root', { HostConfig: { ...good().HostConfig, ReadonlyRootfs: false } }, 'read-only'],
    ['capabilities kept', { HostConfig: { ...good().HostConfig, CapDrop: [] } }, 'capabilities'],
    ['a capability added', { HostConfig: { ...good().HostConfig, CapAdd: ['NET_ADMIN'] } }, 'capability'],
    ['the docker socket mounted', { HostConfig: { ...good().HostConfig, Binds: ['/var/run/docker.sock:/var/run/docker.sock'] } }, 'Binds'],
    ['a mount', { HostConfig: { ...good().HostConfig, Mounts: [{ Type: 'bind', Source: '/', Target: '/host' }] } }, 'Mounts'],
    ['a device', { HostConfig: { ...good().HostConfig, Devices: [{ PathOnHost: '/dev/kvm' }] } }, 'Devices'],
    ['the host pid namespace', { HostConfig: { ...good().HostConfig, PidMode: 'host' } }, 'PidMode'],
    ['the host network', { HostConfig: { ...good().HostConfig, NetworkMode: 'host' } }, 'network'],
    ['unconfined seccomp', { HostConfig: { ...good().HostConfig, SecurityOpt: ['no-new-privileges', 'seccomp=unconfined'] } }, 'unconfined'],
  ])('refuses %s', (_n, over, why) => {
    const v = checkCreate({ ...good(), ...over } as never, O);
    expect(v.ok).toBe(false);
    expect((v as { why: string }).why).toContain(why);
  });
});

function dockerAvailable(): boolean {
  try {
    accessSync('/var/run/docker.sock', constants.R_OK | constants.W_OK);
    execFileSync('docker', ['image', 'inspect', 'alpine:3.20'], { stdio: 'ignore' });
    return true;
  } catch {
    try { execFileSync('docker', ['pull', '-q', 'alpine:3.20'], { stdio: 'ignore', timeout: 120_000 }); return true; } catch { return false; }
  }
}

describe.runIf(dockerAvailable())('docker-proxy (real Docker)', () => {
  it('workers run through it; everything else is refused or invisible', async () => {
    const ws = `p${process.pid}`;
    const sock = join(mkdtempSync(join(tmpdir(), 'dop-proxy-')), 'docker.sock');
    const denied: string[] = [];
    const proxy = new DockerProxy({ upstream: '/var/run/docker.sock', images: ['alpine:3.20'], workspaces: [ws], log: (l) => denied.push(l) });
    await proxy.listen(sock);
    // a container that is not ours, started directly
    const other = execFileSync('docker', ['run', '-d', '--rm', 'alpine:3.20', 'tail', '-f', '/dev/null'], { encoding: 'utf8' }).trim();
    const api = new DockerApi({ socketPath: sock });
    const pool = new WorkerPool({ docker: api, workspace: ws, image: 'alpine:3.20', timeoutSec: 30 });
    try {
      const r = await pool.run('PLAT-1', ['sh', '-c', 'id -u; cat'], { redact: makeRedactor() });
      expect(r).toMatchObject({ code: 0, stdout: '10001\n' });
      await pool.put('PLAT-1', { 'a/b': 'hello' }); // exec with stdin through the proxy

      // not ours: not listed, not inspectable, no exec, no delete
      expect((await api.list({})).map((c) => c.id)).not.toContain(other);
      await expect(api.inspect(other)).rejects.toThrow('not a worker container');
      await expect(api.exec(other, { argv: ['id'] })).rejects.toThrow('403');
      await expect(api.remove(other)).rejects.toThrow('403');
      // our image but a dangerous spec
      await expect(api.create({ name: `x-${ws}`, image: 'busybox', cmd: ['true'], user: '10001', workdir: '/', labels: { [LABEL_WS]: ws }, tmpfs: {}, network: 'none' })).rejects.toThrow('image busybox is not allowed');
      await expect(api.create({ name: `x-${ws}`, image: 'alpine:3.20', cmd: ['true'], user: '10001', workdir: '/', labels: { [LABEL_WS]: ws }, tmpfs: {}, network: 'host' })).rejects.toThrow('network host');
      expect(denied.length).toBeGreaterThanOrEqual(5);
    } finally {
      await pool.release('PLAT-1');
      execFileSync('docker', ['rm', '-f', other], { stdio: 'ignore' });
      await proxy.close();
    }
    expect(execFileSync('docker', ['ps', '-aq', '--filter', `label=${LABEL_WS}=${ws}`], { encoding: 'utf8' }).trim()).toBe('');
  }, 120_000);
});
