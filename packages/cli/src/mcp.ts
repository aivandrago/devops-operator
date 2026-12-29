/**
 * `dop admin mcp`: dop's MCP server on stdio (SPEC §5.3 b), for Claude Code, Claude Desktop or any MCP client.
 *
 * It is a bridge: every JSON-RPC line from stdin is sent to core's POST /api/mcp with an MCP token, and the answer is
 * written to stdout as one line. Core checks the token and its scopes for every call, so there is one place that
 * decides (and audits) what a caller may do. Nothing is written to stdout but JSON-RPC; notes go to stderr.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Io } from './commands.js';
import { parse } from './task.js';

export const MCP_HELP = `dop admin mcp: dop as an MCP server on stdio (docs/mcp.md)

usage:
  mcp --core <url> [--ws <profile>] [--token-file <file>]
      --core        where core answers, e.g. https://dop.example.com or http://127.0.0.1:8770 (DOP_CORE)
      --ws          the profile, when core serves several (/w/<profile>/)
      --token-file  a file with an MCP token (api token add-mcp, or Settings → Access → Tokens for dop → MCP);
                    else DOP_MCP_TOKEN
  Tools: list_tasks, get_task, list_findings, list_approvals, health, list_pods, knowledge_search (read),
  post_message, propose_plan, open_task (the normal intake). A token approves, runs or reads a secret never;
  voice control is for a person's Claude app connector (OAuth, docs/mcp.md §0), not for this bridge.`;

export interface McpBridgeOptions {
  stdin?: Readable;
  stdout?: Writable;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string };

export async function mcp(args: string[], io: Io, opts: McpBridgeOptions = {}): Promise<number> {
  const fl = parse(args);
  if (fl.f.help !== undefined) { io.err(MCP_HELP); return 0; }
  const core = (fl.f.core || process.env.DOP_CORE || '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+$/.test(core)) { io.err(`--core: the address of core, e.g. http://127.0.0.1:8770\n\n${MCP_HELP}`); return 2; }
  if (core.startsWith('http://') && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+(\.[a-z0-9-]+)*\.svc(\.cluster\.local)?|[a-z0-9-]+)(:\d+)?$/i.test(core)) {
    io.err('--core: http only to this machine or inside the cluster; use https otherwise (the token goes with every call)');
    return 2;
  }
  let token = process.env.DOP_MCP_TOKEN?.trim() ?? '';
  if (fl.f['token-file']) {
    if (!existsSync(fl.f['token-file'])) { io.err(`no such file: ${fl.f['token-file']}`); return 2; }
    token = readFileSync(fl.f['token-file'], 'utf8').trim();
  }
  if (token.length < 32) { io.err('an MCP token is needed: --token-file <file> or DOP_MCP_TOKEN (dop admin api token add-mcp <name>)'); return 2; }
  const ws = fl.f.ws;
  if (ws && !/^[a-z0-9-]+$/.test(ws)) { io.err('--ws: a profile name'); return 2; }
  const url = `${core}${ws ? `/w/${ws}` : ''}/api/mcp`;
  const doFetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const out = opts.stdout ?? process.stdout;
  const write = (m: unknown) => new Promise<void>((r) => { out.write(`${JSON.stringify(m)}\n`, () => r()); });
  let version: string | undefined;
  const lines = createInterface({ input: opts.stdin ?? process.stdin, crlfDelay: Infinity });
  // one message at a time, in order: an MCP client may send the next before the answer comes
  for await (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    let msg: Rpc;
    try { msg = JSON.parse(text) as Rpc; } catch { await write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } }); continue; }
    const id = msg && typeof msg === 'object' && 'id' in msg ? msg.id ?? null : undefined;
    try {
      const r = await doFetch(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(60_000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, ...(version ? { 'MCP-Protocol-Version': version } : {}) },
        body: text,
      });
      if (r.status === 202) continue;
      const body = await r.text();
      if (!r.ok) {
        let why = `HTTP ${r.status}`;
        try { why = (JSON.parse(body) as { error?: string }).error ?? why; } catch { /* the status */ }
        if (id !== undefined) await write({ jsonrpc: '2.0', id, error: { code: r.status === 401 || r.status === 403 ? -32001 : -32603, message: `dop: ${why}` } });
        else io.err(`dop: ${why}`);
        continue;
      }
      const answer = JSON.parse(body) as { result?: { protocolVersion?: string } };
      if (msg.method === 'initialize' && typeof answer.result?.protocolVersion === 'string') version = answer.result.protocolVersion;
      await write(answer);
    } catch (e) {
      if (id !== undefined) await write({ jsonrpc: '2.0', id, error: { code: -32603, message: `dop did not answer: ${(e as Error).message}` } });
      else io.err(`dop did not answer: ${(e as Error).message}`);
    }
  }
  return 0;
}
