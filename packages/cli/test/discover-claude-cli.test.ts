/**
 * `dop discover` on the person's machine (docs/discover.md §5a): it asks `claude mcp list` as them (a fake runner here)
 * and lists claude.ai connectors with dop's own connection; with --root (the container) or --paths without claude it
 * does not ask, and the connector names come from ~/.claude.json.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discover } from '../src/discover-cmd.js';

const LIST = [
  'Checking MCP server health…', '',
  'claude.ai Slack: https://mcp.slack.example/mcp - ✔ Connected',
  'claude.ai Atlassian: https://mcp.atlassian.example/v1/sse - ✔ Connected',
  'claude.ai Datadog: https://mcp.datadoghq.example/mcp - ! Needs authentication',
  'gitea: /opt/gitea-mcp/gitea-mcp -t stdio - - Not checked (folder not trusted; run `claude` here)',
].join('\n');

function home(): string {
  const h = join(mkdtempSync(join(tmpdir(), 'dop-dcli-')), 'anna');
  mkdirSync(h, { recursive: true });
  writeFileSync(join(h, '.claude.json'), JSON.stringify({ claudeAiMcpEverConnected: ['claude.ai Slack'] }));
  return h;
}
const io = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; };

describe('dop discover: claude.ai connectors', () => {
  it('asks claude mcp list as you and prints each connector with what dop offers instead', async () => {
    const h = home();
    const calls: string[][] = [];
    const s = io();
    expect(await discover(['--home', h], s.io, { cliExec: async (argv, o) => { calls.push(argv); expect(o.env.HOME).toBe(h); return { code: 0, stdout: LIST, stderr: '' }; } })).toBe(0);
    expect(calls).toEqual([['claude', 'mcp', 'list']]);
    const t = s.out.join('\n');
    expect(t).toContain('Claude Code: claude.ai connectors');
    expect(t).toContain('claude.ai connector Slack  (claude mcp list)');
    expect(t).toContain('Sign in in dop instead: dop\'s Slack connection');
    expect(t).toContain('Sign in in dop instead: dop\'s Datadog connection');
    expect(t).toContain('MCP server gitea');
    expect(t).not.toContain('-t stdio');
  });

  it('--json carries them; the container (--root) and --paths without claude do not ask', async () => {
    const h = home();
    let n = 0;
    const exec = async () => { n++; return { code: 0, stdout: LIST, stderr: '' }; };
    const s = io();
    await discover(['--json', '--home', h], s.io, { cliExec: exec });
    const j = JSON.parse(s.out.join('\n')) as { findings: { id: string; warnings: { action?: { href: string } }[] }[] };
    expect(j.findings.find((f) => f.id === 'claude:connector:Atlassian')!.warnings[0]!.action!.href).toBe('#connect/jira?token=jira');
    expect(n).toBe(1);
    const root = h.slice(0, -'/anna'.length);
    const c = io();
    await discover(['--json', '--root', root, '--home', '/anna'], c.io, { cliExec: exec });
    expect(n).toBe(1);
    const cj = JSON.parse(c.out.join('\n')) as { findings: { id: string; file: string }[] };
    expect(cj.findings.filter((f) => f.id.startsWith('claude:connector:'))).toEqual([expect.objectContaining({ id: 'claude:connector:Slack', file: '~/.claude.json' })]);
    await discover(['--json', '--paths', 'aws', '--home', h], io().io, { cliExec: exec });
    expect(n).toBe(1);
  });

  it('a project .mcp.json in the folder it runs in is read too', async () => {
    const h = home();
    const proj = join(h, 'src/shop');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { shopdocs: { type: 'http', url: 'https://docs.shop.example/mcp' } } }));
    const was = process.cwd();
    process.chdir(proj);
    try {
      const s = io();
      await discover(['--json', '--home', h], s.io, { cliExec: async () => ({ code: 127, stdout: '', stderr: '' }) });
      const j = JSON.parse(s.out.join('\n')) as { findings: { title: string; file: string }[] };
      expect(j.findings.find((f) => f.title === 'MCP server shopdocs')!.file).toBe('~/src/shop/.mcp.json');
    } finally { process.chdir(was); }
  });
});
