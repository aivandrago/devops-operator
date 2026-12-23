// A fake MCP server for the client tests: one handler for both transports (fake-mcp-stdio.mjs runs it over stdio).
export const TOOLS = [
  { name: 'get_issue', description: 'Read one issue', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'list_items', description: 'List items', inputSchema: { type: 'object' } },
  { name: 'add_comment', description: 'Comment on an issue', inputSchema: { type: 'object' } },
  { name: 'merge_it', description: 'Merge', inputSchema: { type: 'object' } },
  { name: 'drop_all', description: 'Delete everything', inputSchema: { type: 'object' } },
  { name: 'hidden', description: 'Not declared by the ToolServer', inputSchema: { type: 'object' } },
  { name: 'slow', description: 'Takes its time', inputSchema: { type: 'object' } },
  { name: 'big', description: 'A large answer', inputSchema: { type: 'object' } },
  { name: 'broken', description: 'Fails', inputSchema: { type: 'object' } },
  { name: 'whoami', description: 'Says how it was called', inputSchema: { type: 'object' } },
];

const text = (t) => ({ content: [{ type: 'text', text: t }] });

/** The response to one message, or undefined for a notification. ctx: { auth, slowMs, bigBytes, version, calls }. */
export async function handle(m, ctx = {}) {
  if (m.id === undefined || m.id === null) return undefined;
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: ctx.version ?? m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0' } });
    case 'tools/list':
      return m.params?.cursor === 'p2' ? ok({ tools: TOOLS.slice(5) }) : ok({ tools: TOOLS.slice(0, 5), nextCursor: 'p2' });
    case 'tools/call': {
      const { name, arguments: args } = m.params;
      ctx.calls?.push({ name, args });
      if (name === 'get_issue') return ok(text(`issue ${args.id}: the deploy key is ghp_${'a'.repeat(36)}`));
      if (name === 'list_items') return ok({ content: [{ type: 'text', text: 'one' }, { type: 'image', data: 'xx', mimeType: 'image/png' }, { type: 'text', text: 'two' }] });
      if (name === 'add_comment' || name === 'merge_it') return ok(text(`${name} done`));
      if (name === 'slow') { await new Promise((r) => setTimeout(r, ctx.slowMs ?? 2000)); return ok(text('late')); }
      if (name === 'big') return ok(text('x'.repeat(ctx.bigBytes ?? 50_000)));
      if (name === 'broken') return ok({ content: [{ type: 'text', text: 'it broke' }], isError: true });
      if (name === 'whoami') return ok(text(`auth=${ctx.auth ?? '(none)'}`));
      return err(-32602, `unknown tool ${name}`);
    }
    case 'ping':
      return ok({});
    default:
      return err(-32601, `no method ${m.method}`);
  }
}
