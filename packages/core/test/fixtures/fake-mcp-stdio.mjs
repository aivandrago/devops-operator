// The fake MCP server over stdio: newline-delimited JSON-RPC on stdin and stdout, logs on stderr.
import { createInterface } from 'node:readline';
import { handle } from './fake-mcp.mjs';

const ctx = { slowMs: Number(process.env.FAKE_SLOW_MS ?? 2000), bigBytes: Number(process.env.FAKE_BIG ?? 50_000), auth: process.env.FAKE_TOKEN ? 'env' : undefined };
process.stderr.write('fake server started\n');
process.stdout.write('a log line that is not JSON\n');
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  // answer in the background: a slow call must not hold the others
  void handle(m, ctx).then((r) => { if (r) process.stdout.write(JSON.stringify(r) + '\n'); });
}
