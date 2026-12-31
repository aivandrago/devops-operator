/**
 * claude.ai connectors and `claude mcp list` (docs/discover.md §5a): the parser on the real output format (masked),
 * the findings it gives (a claude.ai connector item with dop's own connection as its action, plugin servers, no
 * stdio command line), the file fallback of the container, and the host helper running Claude Code as the person in an
 * empty folder, cached. A fake command runner only: no real Claude Code.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { McpListCache, parseMcpList, runMcpList, type McpListRun } from '../src/discover-claude.js';
import { dopCounterpart, scanHost, type Finding } from '../src/discover.js';
import { cleanScan } from '../src/discover-upload.js';
import { LocalHostHelper } from '../src/host-helper.js';

const STDIO_SECRET = 'ghp\x5fFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234';
/** The format of Claude Code 2.1 (✔ ✘ ! - ⏸), the older one (✓ ✗) and a failure with its words: hosts are made up. */
const MCP_LIST = [
  'Checking MCP server health…',
  '',
  'claude.ai Slack: https://mcp.slack.example/mcp - ✔ Connected',
  'claude.ai Atlassian: https://mcp.atlassian.example/v1/sse - ✔ Connected',
  'claude.ai Datadog: https://mcp.datadoghq.example/api/mcp?org=1 - ! Needs authentication',
  'claude.ai DOP Operator: https://dop.acme.example/mcp - ✔ Connected',
  'plugin:pm:linear: https://mcp.linear.app/mcp (HTTP) - ! Needs authentication',
  'plugin:pm:gmail:  (HTTP) - - Not configured',
  `tools: /opt/tools/mcp --token ${STDIO_SECRET} -t stdio - - Not checked (folder not trusted; run \`claude\` here)`,
  'old-style: https://old.acme.example/sse (SSE) - ✓ Connected',
  'atlassian: https://mcp.atlassian.com/v1/mcp (HTTP) - ✗ Failed to connect',
  `broken: https://broken.acme.example/mcp (HTTP) - ✘ Failed to connect — HTTP 410: Error POSTing: token ${STDIO_SECRET}`,
  'pending-one: npx -y some-server - ⏸ Pending approval',
].join('\n');

const run = (text = MCP_LIST): McpListRun => ({ at: 1, entries: parseMcpList(text) });
const home = () => {
  const root = mkdtempSync(join(tmpdir(), 'dop-dclaude-'));
  const h = '/home/anna';
  mkdirSync(join(root, h), { recursive: true });
  writeFileSync(join(root, h, '.claude.json'), JSON.stringify({ mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v1/mcp' } }, claudeAiMcpEverConnected: ['claude.ai Slack', 'claude.ai Datadog', 'not a connector'] }));
  return { root, home: h };
};
const by = (fs: Finding[], id: string) => { const f = fs.find((x) => x.id === id); if (!f) throw new Error(`no ${id}: ${fs.map((x) => x.id).join(', ')}`); return f; };

describe('claude mcp list: the parser', () => {
  it('names, transports, hosts and status of every line; no command line, no failure words, no query', () => {
    const e = parseMcpList(MCP_LIST);
    expect(e.map((x) => x.name)).toEqual(['claude.ai Slack', 'claude.ai Atlassian', 'claude.ai Datadog', 'claude.ai DOP Operator', 'plugin:pm:linear', 'plugin:pm:gmail', 'tools', 'old-style', 'atlassian', 'broken', 'pending-one']);
    const n = (name: string) => e.find((x) => x.name === name)!;
    expect(n('claude.ai Slack')).toEqual({ name: 'claude.ai Slack', connector: true, transport: 'claude.ai', host: 'mcp.slack.example', status: 'connected' });
    expect(n('claude.ai Datadog').status).toBe('needs-auth');
    expect(n('plugin:pm:linear')).toMatchObject({ plugin: 'pm', transport: 'http', url: 'https://mcp.linear.app/mcp', status: 'needs-auth', connector: false });
    expect(n('plugin:pm:gmail')).toMatchObject({ transport: 'http', status: 'not-configured' });
    expect(n('plugin:pm:gmail').host).toBeUndefined();
    expect(n('tools')).toEqual({ name: 'tools', connector: false, transport: 'stdio', status: 'not-checked' });
    expect(n('old-style')).toMatchObject({ transport: 'sse', status: 'connected' });
    expect(n('atlassian').status).toBe('failed');
    expect(n('broken')).toMatchObject({ status: 'failed', host: 'broken.acme.example' });
    expect(n('pending-one')).toMatchObject({ transport: 'stdio', status: 'pending' });
    expect(JSON.stringify(e)).not.toContain(STDIO_SECRET);
    expect(JSON.stringify(e)).not.toContain('org=1');
    expect(parseMcpList('No MCP servers configured. Use `claude mcp add` to add a server.')).toEqual([]);
  });
});

describe('claude.ai connectors in the scan', () => {
  it('a claude.ai connector item each: what it is, the sign-in stays in claude.ai, dop\'s own connection as its action', () => {
    const l = home();
    const d = scanHost(l, 1, { mcpList: run() });
    const slack = by(d.findings, 'claude:connector:Slack');
    expect(slack).toMatchObject({ group: 'claude-connectors', tool: 'claude', title: 'claude.ai connector Slack', file: 'claude mcp list', drafts: [] });
    expect(slack.facts).toContain('address mcp.slack.example');
    expect(slack.facts).toContain('the sign-in stays in claude.ai: dop cannot reuse it');
    expect(slack.warnings).toEqual([expect.objectContaining({ code: 'claude-ai', action: { label: 'Connect Slack in dop', href: '#connect/slack?token=slack' } })]);
    const atl = by(d.findings, 'claude:connector:Atlassian');
    expect(atl.warnings[0]!.action).toEqual({ label: 'Connect Jira in dop', href: '#connect/jira?token=jira' });
    expect(atl.facts.join(' ')).toContain('Atlassian API token');
    const dd = by(d.findings, 'claude:connector:Datadog');
    expect(dd.warnings[0]!.action).toEqual({ label: 'Connect Datadog in dop', href: '#connect/datadog?token=datadog' });
    expect(dd.warnings[0]!.text).toContain('monitors_read');
    expect(dd.drafts).toEqual([]);
    expect(by(d.findings, 'claude:connector:DOP Operator').warnings[0]!.text).toContain('dop itself');
    // the names ~/.claude.json keeps are not listed twice
    expect(d.findings.filter((f) => f.group === 'claude-connectors')).toHaveLength(4);
  });

  it('servers no file holds: a plugin\'s http server proposed (OAuth warned), a stdio one listed without its command; not twice', () => {
    const d = scanHost(home(), 1, { mcpList: run() });
    const lin = d.findings.find((f) => f.title === 'MCP server linear (plugin pm)')!;
    expect(lin.facts).toContain('scope plugin pm');
    expect(lin.warnings.map((w) => w.code)).toContain('oauth');
    expect(lin.drafts[0]).toMatchObject({ kind: 'ToolServer', doc: { spec: { type: 'mcp-http', url: 'https://mcp.linear.app/mcp' } } });
    const tools = d.findings.find((f) => f.title === 'MCP server tools')!;
    expect(tools.drafts).toEqual([]);
    expect(tools.facts.join(' ')).toContain('its command is not read');
    expect(d.findings.some((f) => f.title.includes('gmail'))).toBe(false);
    // `atlassian` is in ~/.claude.json already: one finding, from the file
    expect(d.findings.filter((f) => f.title === 'MCP server atlassian').map((f) => f.file)).toEqual(['~/.claude.json']);
    expect(JSON.stringify(d)).not.toContain(STDIO_SECRET);
  });

  it('no list (the helper container): the connector names of ~/.claude.json, without hosts; a sent scan keeps them', () => {
    const d = scanHost(home(), 1);
    const cs = d.findings.filter((f) => f.group === 'claude-connectors');
    expect(cs.map((f) => f.title).sort()).toEqual(['claude.ai connector Datadog', 'claude.ai connector Slack']);
    expect(cs.every((f) => f.file === '~/.claude.json' && !f.facts.some((x) => x.startsWith('address')))).toBe(true);
    const clean = cleanScan(JSON.parse(JSON.stringify(scanHost(home(), 1, { mcpList: run() }))), 2);
    expect(clean.findings.find((f) => f.id === 'claude:connector:Slack')!.warnings[0]!.action!.href).toBe('#connect/slack?token=slack');
  });

  it('dop\'s counterparts', () => {
    expect(dopCounterpart('Slack').href).toBe('#connect/slack?token=slack');
    expect(dopCounterpart('Confluence').title).toBe('Jira');
    expect(dopCounterpart('Datadog').href).toBe('#connect/datadog?token=datadog');
    expect(dopCounterpart('Google Drive')).toEqual({ title: 'Google Drive', what: 'dop has no Google Drive connection yet (not supported yet)' });
    expect(dopCounterpart('Linear').href).toBe('#connect/linear?token=linear');
  });
});

describe('running claude mcp list', () => {
  it('as the person, in an empty folder it removes, with a time limit; not installed or no answer is no list', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dop-dclaude-run-'));
    const calls: { argv: string[]; cwd?: string; env: Record<string, string>; empty: boolean }[] = [];
    const r = await runMcpList({ home: '/home/anna', path: '/usr/bin', tmp, exec: async (argv, o) => { calls.push({ argv, cwd: o.cwd, env: o.env, empty: readdirSync(o.cwd!).length === 0 }); return { code: 0, stdout: MCP_LIST, stderr: '' }; } });
    expect(calls[0]!.argv).toEqual(['claude', 'mcp', 'list']);
    expect(calls[0]!.empty).toBe(true);
    expect(calls[0]!.cwd!.startsWith(tmp)).toBe(true);
    expect(existsSync(calls[0]!.cwd!)).toBe(false);
    expect(calls[0]!.env.HOME).toBe('/home/anna');
    expect(calls[0]!.env.PATH.split(':')).toEqual(expect.arrayContaining(['/usr/bin', '/home/anna/.local/bin']));
    expect(r.entries).toHaveLength(11);
    expect((await runMcpList({ home: '/h', path: '', tmp, exec: async () => ({ code: 127, stdout: '', stderr: '' }) })).problem).toContain('not installed');
    expect((await runMcpList({ home: '/h', path: '', tmp, exec: async () => ({ code: 124, stdout: '', stderr: '', timedOut: true }) })).problem).toContain('no answer');
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('cached: one run per ten minutes, an older list returned at once while it is asked again', async () => {
    let n = 0;
    let now = 0;
    const c = new McpListCache(async () => { n++; return { at: now, entries: [] }; }, 600_000, () => now);
    await c.get(); await c.get();
    expect(n).toBe(1);
    now = 700_000;
    const stale = await c.get();
    expect(stale.at).toBe(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(n).toBe(2);
    await c.get({ fresh: true });
    expect(n).toBe(3);
  });

  it('the host helper (native: core as you) asks it once and shows the connectors; off unless asked for', async () => {
    const l = home();
    let n = 0;
    const cli = async (argv: string[]) => { n++; expect(argv).toEqual(['claude', 'mcp', 'list']); return { code: 0, stdout: MCP_LIST, stderr: '' }; };
    const hh = new LocalHostHelper({ layout: { root: '', home: join(l.root, l.home) }, exec: async () => ({ code: 0, stdout: '', stderr: '' }), cli, claudeList: true, tmp: l.root });
    const a = await hh.scan();
    await hh.scan();
    expect(n).toBe(1);
    expect(a.findings.find((f) => f.id === 'claude:connector:Atlassian')).toBeTruthy();
    const off = new LocalHostHelper({ layout: { root: '', home: join(l.root, l.home) }, exec: async () => ({ code: 0, stdout: '', stderr: '' }), cli });
    await off.scan();
    expect(n).toBe(1);
  });
});
