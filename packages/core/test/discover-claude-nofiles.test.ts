/**
 * The one rule for claude.ai connectors (docs/discover.md §5a): finding them opens no secret file. Every file system
 * call of the scan and of the host helper's `claude mcp list` is recorded; Claude Code's sign-in file, the transcripts
 * and the history are never touched, even when they lie in the home folder next to ~/.claude.json.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const touched: string[] = [];
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>();
  const spy = <F extends (...a: never[]) => unknown>(f: F) => ((...a: Parameters<F>) => { if (typeof a[0] === 'string') touched.push(a[0]); return f(...a); }) as unknown as F;
  const wrapped = { ...fs, readFileSync: spy(fs.readFileSync), openSync: spy(fs.openSync), readdirSync: spy(fs.readdirSync), statSync: spy(fs.statSync), existsSync: spy(fs.existsSync), createReadStream: spy(fs.createReadStream) };
  return { ...wrapped, default: wrapped };
});

const { scanHost } = await import('../src/discover.js');
const { LocalHostHelper } = await import('../src/host-helper.js');

const TOKEN = 'sk-ant-oat01-FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE';
const LIST = 'claude.ai Slack: https://mcp.slack.example/mcp - ✔ Connected\nclaude.ai Atlassian: https://mcp.atlassian.example/v1/sse - ✔ Connected\n';

describe('claude.ai connectors: no secret file is opened', () => {
  it('neither ~/.claude/.credentials.json nor transcripts nor history, native (helper in core) and container (files only)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-nofiles-'));
    const home = join(root, 'home/anna');
    mkdirSync(join(home, '.claude/projects/p'), { recursive: true });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ claudeAiMcpEverConnected: ['claude.ai Slack'], projects: { [join(home, 'src')]: {} } }));
    writeFileSync(join(home, '.claude/.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }));
    writeFileSync(join(home, '.claude/projects/p/session.jsonl'), `{"token":"${TOKEN}"}\n`);
    writeFileSync(join(home, '.claude/history.jsonl'), `${TOKEN}\n`);
    touched.length = 0;
    // native: core is the host helper and asks Claude Code (a fake one here)
    const hh = new LocalHostHelper({ layout: { root: '', home }, exec: async () => ({ code: 0, stdout: '', stderr: '' }), cli: async () => ({ code: 0, stdout: LIST, stderr: '' }), claudeList: true, tmp: root });
    const a = await hh.scan();
    // the container: the files only
    const b = scanHost({ root, home: '/home/anna' }, 1);
    expect(a.findings.filter((f) => f.group === 'claude-connectors').map((f) => f.title)).toEqual(['claude.ai connector Slack', 'claude.ai connector Atlassian']);
    expect(b.findings.filter((f) => f.group === 'claude-connectors').map((f) => f.title)).toEqual(['claude.ai connector Slack']);
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.filter((p) => /\.credentials\.json|\.jsonl$/.test(p))).toEqual([]);
    expect(JSON.stringify([a, b])).not.toContain(TOKEN);
  });
});
