import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { mcp } from '../src/mcp.js';

const io = () => { const err: string[] = []; return { err, io: { out: () => {}, err: (s: string) => { err.push(s); } } }; };

describe('dop admin mcp: the stdio bridge to core', () => {
  it('sends each line to /w/<ws>/api/mcp with the token, writes the answers in order, skips 202', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-mcp-cli-'));
    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, `dopmcp_${'x'.repeat(40)}\n`);
    const seen: { url: string; auth: string; version: string | null; body: string }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      seen.push({ url, auth: headers.Authorization!, version: headers['MCP-Protocol-Version'] ?? null, body: String(init.body) });
      const m = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (m.id === undefined) return new Response(null, { status: 202 });
      if (m.method === 'boom') return new Response(JSON.stringify({ error: 'an MCP token is needed' }), { status: 401 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { ok: m.method } }), { status: 200 });
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: string[] = [];
    stdout.on('data', (b: Buffer) => lines.push(...b.toString().split('\n').filter(Boolean)));
    const c = io();
    const done = mcp(['--core', 'http://127.0.0.1:8770', '--ws', 'acme', '--token-file', tokenFile], c.io, { stdin, stdout, fetch });
    stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n');
    stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
    stdin.write('not json\n');
    stdin.write('{"jsonrpc":"2.0","id":3,"method":"boom"}\n');
    stdin.end();
    expect(await done).toBe(0);
    expect(seen.map((x) => x.url)).toEqual(Array(4).fill('http://127.0.0.1:8770/w/acme/api/mcp'));
    expect(seen.every((x) => x.auth === `Bearer dopmcp_${'x'.repeat(40)}`)).toBe(true);
    expect(seen[0]!.version).toBeNull();
    expect(seen[2]!.version).toBe('2025-06-18');
    const out = lines.map((l) => JSON.parse(l) as { id: number | null; result?: unknown; error?: { code: number; message: string } });
    expect(out.map((x) => x.id)).toEqual([1, 2, null, 3]);
    expect(out[1]!.result).toEqual({ ok: 'tools/list' });
    expect(out[2]!.error!.code).toBe(-32700);
    expect(out[3]!.error).toMatchObject({ code: -32001, message: 'dop: an MCP token is needed' });
  });

  it('refuses without a token, without core, and plain http to another host', async () => {
    const c = io();
    delete process.env.DOP_MCP_TOKEN;
    expect(await mcp(['--core', 'http://127.0.0.1:8770'], c.io)).toBe(2);
    expect(c.err.join('\n')).toContain('an MCP token is needed');
    expect(await mcp([], c.io)).toBe(2);
    process.env.DOP_MCP_TOKEN = `dopmcp_${'y'.repeat(40)}`;
    try { expect(await mcp(['--core', 'http://dop.example.com'], c.io)).toBe(2); } finally { delete process.env.DOP_MCP_TOKEN; }
    expect(c.err.join('\n')).toContain('use https');
  });
});
