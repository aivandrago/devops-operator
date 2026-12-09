import { createServer, connect, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { egressRelay, startRelay } from '../src/egress-relay.js';

describe('egress-relay', () => {
  it('carries bytes both ways to the one address it was given', async () => {
    const echo = createServer((c) => c.on('data', (d) => c.write(`echo:${d}`)));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
    const relay = await startRelay({ host: '127.0.0.1', port: 0 }, { host: '127.0.0.1', port: (echo.address() as AddressInfo).port });
    try {
      const got = await new Promise<string>((resolve, reject) => {
        const c = connect((relay.address() as AddressInfo).port, '127.0.0.1', () => c.write('CONNECT api.github.com:443'));
        c.on('data', (d) => { resolve(d.toString()); c.end(); });
        c.on('error', reject);
      });
      expect(got).toBe('echo:CONNECT api.github.com:443');
    } finally {
      relay.close();
      echo.close();
    }
  });

  it('refuses a malformed address', async () => {
    const err: string[] = [];
    const io = { out: () => {}, err: (s: string) => { err.push(s); } };
    expect(await egressRelay(['--listen', '0.0.0.0', '--to', 'core:3128'], io as never)).toBe(2);
    expect(await egressRelay(['--listen', '0.0.0.0:3128', '--to', 'core:99999'], io as never)).toBe(2);
    expect(await egressRelay(['--bogus', 'x'], io as never)).toBe(2);
  });
});
