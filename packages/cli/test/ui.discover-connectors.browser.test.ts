/**
 * Connections → Found on this machine with claude.ai connectors (docs/discover.md §5a), in the browser: a real serve
 * whose host helper runs in core as on a native dop, over a FAKE home folder, and a FAKE `claude` on its PATH that
 * prints the `claude mcp list` format. Each connector is a claude.ai connector item under Claude Code with dop's own
 * connection as its one action (Slack, Jira for Atlassian, Datadog), and nothing is proposed.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { chmodSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { TREE } from '../../core/test/discover-fixture.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const LIST = [
  'Checking MCP server health…', '',
  'claude.ai Slack: https://mcp.slack.example/mcp - ✔ Connected',
  'claude.ai Atlassian: https://mcp.atlassian.example/v1/sse - ✔ Connected',
  'claude.ai Datadog: https://mcp.datadoghq.example/mcp - ! Needs authentication',
].join('\n');

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-dconn-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'tree.yaml'), TREE);
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ claudeAiMcpEverConnected: ['claude.ai Slack'], mcpServers: { docs: { type: 'http', url: 'https://docs.acme.example/mcp' } } }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n[ "$1 $2" = "mcp list" ] || exit 2\ncat <<'EOF'\n${LIST}\nEOF\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  Object.assign(process.env, { DOP_CLOUD_POLLER: 'off', DOP_HOST_HELPER: 'local', DOP_HOST_HOME: home, DOP_HOST_PATH: `${bin}:/usr/bin:/bin` });
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, cloudFetch: offline }); });
  for (const k of ['DOP_CLOUD_POLLER', 'DOP_HOST_HELPER', 'DOP_HOST_HOME', 'DOP_HOST_PATH']) delete process.env[k];
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('Found on this machine: claude.ai connectors, in the browser', () => {
  it('a claude.ai connector item each, the action opens dop\'s own connection (Datadog too)', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#connections/add`);
      await page.waitForSelector('[data-disc-group=claude-connectors]');
      expect(await page.textContent('[data-disc-group=claude-connectors] .dg-h')).toContain('Claude Code: claude.ai connectors');
      await page.click('[data-dg-toggle=claude-connectors]');
      const slack = '[data-disc-finding="claude:connector:Slack"]';
      expect(await page.textContent(`${slack} .disc-t`)).toContain('claude.ai connector Slack');
      expect(await page.textContent(`${slack} [data-disc-chip=claude-ai]`)).toBe('claude.ai connector');
      expect(await page.getAttribute(`${slack} [data-disc-action=claude-ai]`, 'href')).toBe('#connect/slack?token=slack');
      expect(await page.textContent(`${slack} [data-disc-action=claude-ai]`)).toBe('Connect Slack in dop');
      expect(await page.getAttribute('[data-disc-finding="claude:connector:Atlassian"] [data-disc-action=claude-ai]', 'href')).toBe('#connect/jira?token=jira');
      expect(await page.getAttribute('[data-disc-finding="claude:connector:Datadog"] [data-disc-action=claude-ai]', 'href')).toBe('#connect/datadog?token=datadog');
      expect(await page.textContent('[data-disc-finding="claude:connector:Datadog"] [data-disc-action=claude-ai]')).toBe('Connect Datadog in dop');
      // nothing to tick: the sign-in stays in claude.ai
      expect(await page.locator('[data-disc-group=claude-connectors] input[type=checkbox]').count()).toBe(0);
      // Propose all: the connectors with an action are skipped with it ("sign in in dop"), Datadog too
      await page.click('[data-disc-all]');
      await page.waitForSelector('[data-disc-all-dialog]');
      expect(await page.textContent('[data-disc-all-skipped="claude:connector:Slack"]')).toContain('its sign-in stays in claude.ai: sign in in dop');
      expect(await page.getAttribute('[data-disc-all-skip-act="claude:connector:Slack"]', 'href')).toBe('#connect/slack?token=slack');
      expect(await page.getAttribute('[data-disc-all-skip-act="claude:connector:Atlassian"]', 'href')).toBe('#connect/jira?token=jira');
      expect(await page.getAttribute('[data-disc-all-skip-act="claude:connector:Datadog"]', 'href')).toBe('#connect/datadog?token=datadog');
      await page.click('[data-disc-all-cancel]');
      await page.click(`${slack} [data-disc-action=claude-ai]`);
      await page.waitForFunction(() => location.hash.startsWith('#connections/add/slack'));
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
