/**
 * Core outside Docker (compose.host-core.yaml): the egress proxy runs in this process on the host, the relay sits on
 * the internal workers' network and the default bridge, and a worker reaches its hosts only through both.
 * Set DOP_EGRESS_E2E=1 (needs Docker and the network).
 */
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EgressProxy } from '@devops-operator/core';

describe.runIf(process.env.DOP_EGRESS_E2E === '1')('egress through the relay to a proxy on the host', () => {
  it('a worker on the internal network reaches its host through relay and proxy, and nothing else', async () => {
    const n = `dop-hc-${process.pid}`;
    const dist = join(import.meta.dirname, '../dist');
    const sh = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const denied: string[] = [];
    const proxy = new EgressProxy({ onDenied: (d) => { denied.push(d.host); } });
    proxy.grant({ task: 'T', workspace: 'w', hosts: ['api.github.com'] }, 'tok');
    const server = await proxy.listen({ port: 0, host: '0.0.0.0' });   // on macOS core listens on 127.0.0.1; Linux needs the bridge
    const port = (server.address() as AddressInfo).port;
    // the proxy lives in this process: a blocking call would stall it, so curl runs asynchronously
    const run = promisify(execFile);
    const curl = async (url: string, viaProxy: boolean) => {
      try {
        return (await run('docker', ['run', '--rm', '--network', `${n}-int`, '--read-only', '--cap-drop', 'ALL', '--user', '10001',
          ...(viaProxy ? ['-e', 'HTTPS_PROXY=http://T:tok@egress:3128'] : []), 'curlimages/curl:8.11.1', '-sS', '-m', '10', '-o', '/dev/null', '-w', '%{http_code}', url])).stdout.trim();
      } catch (e) { return `fail: ${String((e as { stderr?: string }).stderr ?? e).trim().split('\n').at(-1)}`; }
    };
    try {
      sh(['network', 'create', '--internal', `${n}-int`]);
      sh(['run', '-d', '--name', `${n}-relay`, '--add-host', 'host.docker.internal:host-gateway', '--read-only', '--cap-drop', 'ALL',
        '-v', `${dist}:/app:ro`, 'node:22-alpine', 'node', '-e',
        `import('/app/egress-relay.js').then((m) => m.startRelay({ host: '0.0.0.0', port: 3128 }, { host: 'host.docker.internal', port: ${port} })).then(() => console.log('ready'))`]);
      sh(['network', 'connect', '--alias', 'egress', `${n}-int`, `${n}-relay`]);
      for (let i = 0; i < 50 && !sh(['logs', `${n}-relay`]).includes('ready'); i++) await new Promise((r) => setTimeout(r, 200));
      // any HTTP status means the proxy opened the tunnel and TLS went through to the real host; GitHub itself may answer 403 (rate limit on shared IPs)
      expect(await curl('https://api.github.com/zen', true)).toMatch(/^[1-5]\d\d$/);
      expect(await curl('https://example.com/', true)).toMatch(/fail: .*403/);
      expect(await curl('https://api.github.com/zen', false)).toMatch(/^fail/);   // no route out without the relay
      expect(denied).toContain('example.com');
    } finally {
      try { sh(['rm', '-f', `${n}-relay`]); } catch { /* gone */ }
      try { sh(['network', 'rm', `${n}-int`]); } catch { /* gone */ }
      server.close();
    }
  }, 300_000);
});
