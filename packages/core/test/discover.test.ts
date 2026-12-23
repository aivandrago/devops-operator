/**
 * Discover (docs/discover.md) on a FAKE home folder (discover-fixture.ts), never a real config: each tool's parser,
 * the warnings (admin-looking, secret in a file, keychain only), MCP and permission mapping, the mount list, the
 * memory import with its secret scan, and the host helper's resolve with a fake command runner. The one rule checked
 * everywhere: no secret value of the fixture shows up in anything discover returns.
 */
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { claudeMemory, memorySecretWhy, mountPlan, permissionRules, scanHost, secretValue, type Discovery, type Finding } from '../src/discover.js';
import { LocalHostHelper, SocketHostHelper, hostConfigMinter, hostHeader, hostHelperServer, HostHelperError } from '../src/host-helper.js';
import { HOME, PROJECT, SECRET_VALUES, SECRETS, fakeHome } from './discover-fixture.js';

let root: string;
let d: Discovery;
const layout = () => ({ root, home: HOME });
const byId = (id: string): Finding => { const f = d.findings.find((x) => x.id === id); if (!f) throw new Error(`no finding ${id}: ${d.findings.map((x) => x.id).join(', ')}`); return f; };
const noSecret = (x: unknown) => { const t = JSON.stringify(x); for (const s of SECRET_VALUES) expect(t, `a secret leaked: ${s.slice(0, 8)}…`).not.toContain(s); };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dop-discover-'));
  fakeHome(root);
  d = scanHost(layout(), 1_700_000_000_000);
});

describe('discover: the parsers (names only)', () => {
  it('gh: hosts and users; a token in gh\'s file is reachable, a keychain one is not', () => {
    const a = byId('gh:host:github.com');
    expect(a.facts).toContain('user anna-dev');
    expect(a.warnings).toEqual([]);
    expect(a.drafts[0]).toMatchObject({ kind: 'Credential', name: 'gh-anna-dev', checked: true });
    expect(a.drafts[0]!.doc).toMatchObject({ spec: { type: 'host-config', fromHostConfig: { tool: 'gh', host: 'github.com', account: 'anna-dev', readOnly: true } } });
    const b = byId('gh:host:github.acme.example');
    expect(b.warnings.map((w) => w.code)).toEqual(['keychain-only']);
    expect(b.warnings[0]!.action).toMatchObject({ label: expect.stringMatching(/^Sign in inside dop once/) });
    expect(b.drafts[0]!.checked).toBe(false);
  });

  it('gcloud: configurations, the active one, ADC by type only, an admin-looking account', () => {
    const w = byId('gcloud:config:work');
    expect(w.title).toBe('Google Cloud: configuration work (active)');
    expect(w.facts).toEqual(['account anna@acme.example', 'project acme-data', 'region europe-west1', 'application default credentials: present (authorized_user)']);
    expect(w.drafts[0]!.doc).toMatchObject({ spec: { fromHostConfig: { tool: 'gcloud', configuration: 'work', account: 'anna@acme.example' } } });
    const a = byId('gcloud:config:admin');
    expect(a.warnings.map((x) => x.code)).toEqual(['admin']);
    expect((a.drafts[0]!.doc.spec as Record<string, unknown>).mintTier).toBe('W1');
  });

  it('aws: profiles, SSO sessions, roles, regions; admin by name with the read-only profile to use instead; static keys', () => {
    expect(byId('aws:sso-session:acme').facts).toEqual(['start acme.awsapps.com', 'region eu-central-1', 'scopes sso:account:access']);
    const admin = byId('aws:profile:prod-admin');
    expect(admin.facts).toEqual(['sign-in: SSO', 'account 111122223333', 'role AdministratorAccess', 'SSO session acme', 'region eu-central-1']);
    expect(admin.warnings[0]).toMatchObject({ code: 'admin', text: expect.stringContaining('use the profile prod-read (read-only) instead') });
    expect(admin.drafts).toHaveLength(1);
    expect(admin.drafts[0]).toMatchObject({ checked: false, doc: { spec: { type: 'host-config', mintTier: 'W1', region: 'eu-central-1', fromHostConfig: { tool: 'aws', profile: 'prod-admin', readOnly: true } } } });
    expect(byId('aws:profile:prod-read').warnings).toEqual([]);
    expect(byId('aws:profile:prod-read').drafts[0]!.checked).toBe(true);
    const def = byId('aws:profile:default');
    expect(def.facts[0]).toBe('sign-in: static keys');
    expect(def.warnings.map((w) => w.code)).toEqual(['static-keys']);
    const ops = byId('aws:profile:ops');
    expect(ops.drafts.map((x) => x.kind)).toEqual(['Credential', 'CloudAccount']);
    expect(ops.drafts[1]).toMatchObject({ checked: false, doc: { spec: { provider: 'aws', mode: 'read-only', aws: { accountId: '444455556666', roleArn: 'arn:aws:iam::444455556666:role/dop-read', region: 'eu-west-1' } } } });
  });

  it('kube: contexts, clusters by host, the kind of each user; admin and exec plugin warnings', () => {
    const s = byId('kube:context:staging');
    expect(s.title).toBe('Kubernetes: context staging (current)');
    expect(s.facts).toEqual(['cluster staging at staging.k8s.acme.example:6443', 'user anna-oidc (exec plugin aws)', 'namespace shop']);
    expect(s.warnings.map((w) => w.code)).toEqual(['exec-plugin']);
    const p = byId('kube:context:prod-admin');
    expect(p.facts[1]).toBe('user cluster-admin (token)');
    expect(p.warnings.map((w) => w.code).sort()).toEqual(['admin', 'secret-in-file']);
    expect(p.drafts[0]).toMatchObject({ checked: false, doc: { spec: { mintTier: 'W1', fromHostConfig: { tool: 'kubectl', context: 'prod-admin' } } } });
  });

  it('jira-cli, glab, doctl, az: names, and a secret kept in the file is flagged, never read out', () => {
    const j = d.findings.find((x) => x.tool === 'jira-cli')!;
    expect(j.facts).toEqual(expect.arrayContaining(['server https://acme.atlassian.net', 'login anna@acme.example', 'key PLAT']));
    expect(j.warnings.map((w) => w.code)).toEqual(['keychain-only']);
    const g = d.findings.find((x) => x.tool === 'glab')!;
    expect(g.warnings[0]).toMatchObject({ code: 'secret-in-file', text: expect.stringContaining('hosts.gitlab.com.token') });
    expect(d.findings.find((x) => x.tool === 'doctl')!.warnings[0]!.code).toBe('secret-in-file');
    expect(byId('az:subscription:00000000-0000-0000-0000-000000000001').facts).toEqual(['id 00000000-0000-0000-0000-000000000001', 'user anna@acme.example']);
  });

  it('ssh: hosts only, never a key; docker: registries and the store name; git: name and e-mail', () => {
    expect(byId('ssh:host:bastion').facts).toEqual(['address bastion.acme.example', 'user anna', 'a key file is named (never read)']);
    expect(byId('ssh:host:db-1').facts).toEqual(['address 10.0.0.5', 'through bastion']);
    expect(d.findings.some((x) => x.id === 'ssh:host:*')).toBe(false);
    expect(byId('docker:registry:registry.acme.example').warnings[0]!.code).toBe('secret-in-file');
    expect(byId('docker:registry:ghcr.io').facts).toEqual(['sign-in: credential store osxkeychain']);
    expect(byId('git:user').facts).toEqual(['name Anna Example', 'e-mail anna@acme.example', 'credential helper osxkeychain']);
  });
});

describe('discover: Claude Code', () => {
  it('http MCP servers: ToolServer proposals; OAuth ones say sign in again; a header secret is a file reference', () => {
    const a = byId('claude:mcp:global:atlassian');
    expect(a.warnings.map((w) => w.code)).toEqual(['oauth']);
    expect(a.drafts[0]!.doc).toMatchObject({ kind: 'ToolServer', spec: { type: 'mcp-http', url: 'https://mcp.atlassian.com/v1/mcp', runsIn: 'core' } });
    const i = byId('claude:mcp:global:internal');
    expect(i.warnings.map((w) => w.code)).toEqual(['secret-in-file']);
    const cred = i.drafts.find((x) => x.kind === 'Credential')!;
    expect(cred.doc).toMatchObject({ spec: { type: 'host-config', fromHostConfig: { tool: 'file', file: '~/.claude.json', values: { AUTHORIZATION: ['mcpServers', 'internal', 'headers', 'Authorization'] } } } });
    expect(cred.alternative).toMatchObject({ href: '#connection/new' });
    expect(i.drafts.find((x) => x.kind === 'ToolServer')!.doc).toMatchObject({ spec: { credential: 'mcp-internal-secret' } });
    // tools: reads at R first, everything else W1
    expect((a.drafts[0]!.doc.spec as { tools: { name: string; tier: string }[] }).tools.at(-1)).toEqual({ name: '*', tier: 'W1' });
  });

  it('stdio MCP servers: run in the sandbox toolbox with an egress allow-list; env secrets by reference; docker as its image', () => {
    const j = byId('claude:mcp:global:jira');
    const ts = j.drafts.find((x) => x.kind === 'ToolServer')!.doc.spec as Record<string, unknown>;
    expect(ts).toMatchObject({ type: 'mcp-stdio', command: ['npx', '-y', 'mcp-atlassian'], runsIn: 'worker', credential: 'mcp-jira-secret' });
    expect(ts.egress).toEqual(expect.arrayContaining(['*.atlassian.net', 'acme.atlassian.net']));
    expect(j.drafts.find((x) => x.kind === 'Credential')!.doc).toMatchObject({ spec: { fromHostConfig: { values: { JIRA_API_TOKEN: ['mcpServers', 'jira', 'env', 'JIRA_API_TOKEN'], JIRA_URL: ['mcpServers', 'jira', 'env', 'JIRA_URL'] } } } });
    expect(j.warnings.map((w) => w.code)).toEqual(['secret-in-file', 'needs-image']);
    const g = byId('claude:mcp:global:github');
    const gs = g.drafts.find((x) => x.kind === 'ToolServer')!;
    expect(gs.checked).toBe(false);
    expect(gs.doc.spec).toMatchObject({ image: 'ghcr.io/github/github-mcp-server', egress: ['api.github.com', 'github.com'] });
    expect(byId('claude:mcp:global:fromenv').warnings.map((w) => w.code)).toEqual(['env-ref', 'needs-image']);
    // per project: in ~/.claude.json and in the project's own .mcp.json (the old SSE transport moved to /mcp)
    const s = byId(`claude:mcp:project ~/src/shop:slack-bot`);
    expect(s.drafts.find((x) => x.kind === 'Credential')!.doc).toMatchObject({ spec: { fromHostConfig: { values: { SLACK_BOT_TOKEN: ['projects', PROJECT, 'mcpServers', 'slack-bot', 'env', 'SLACK_BOT_TOKEN'] } } } });
    const se = byId('claude:mcp:project file ~/src/shop/.mcp.json:sentry');
    expect(se.warnings.map((w) => w.code)).toContain('sse');
    expect(se.drafts[0]!.doc).toMatchObject({ spec: { url: 'https://mcp.sentry.dev/mcp' } });
  });

  it('settings.json permissions → dop permission rule proposals (Bash only; allow asks once, never runs by itself)', () => {
    const p = byId('claude:permissions:global');
    const rules = p.drafts[0]!.rules!;
    expect(rules).toEqual([
      { id: 'claude-deny-rm-rf-any', effect: 'deny', command: 'rm -rf *', note: 'from Claude Code settings.json (discover)' },
      { id: 'claude-ask-terraform-apply-any', effect: 'ask', command: 'terraform apply *', note: 'from Claude Code settings.json (discover)' },
      { id: 'claude-allow-kubectl-get-any', effect: 'allow', command: 'kubectl get *', run: 'once', note: 'from Claude Code settings.json (discover)' },
      { id: 'claude-allow-git-status', effect: 'allow', command: 'git status', run: 'once', note: 'from Claude Code settings.json (discover)' },
    ]);
    expect(p.facts.at(-1)).toMatch(/^not mapped \(no dop equivalent\): Bash\(curl \* \| sh\), Read\(~\/src\/\*\*\), WebFetch/);
    expect(permissionRules({ allow: ['Bash(*)', 'Bash(echo $TOKEN)'] }).mapped).toEqual([]);
  });

  it('memory: CLAUDE.md sections and memory notes as candidates; secret-looking pieces skipped with the reason only; MEMORY.md and transcripts never read', () => {
    const m = claudeMemory(layout());
    const titles = m.candidates.map((c) => c.title);
    expect(titles).toEqual(expect.arrayContaining(['CLAUDE.md (~/src/shop): Deploys', 'Shop deploys', 'Runbook', 'Reply style']));
    expect(m.candidates.find((c) => c.title === 'Shop deploys')).toMatchObject({ type: 'project', as: 'fact', file: '~/.claude/projects/-home-anna-src-shop/memory/shop-deploys.md' });
    expect(m.candidates.find((c) => c.title === 'Runbook')).toMatchObject({ type: 'reference', as: 'doc' });
    expect(m.candidates.find((c) => c.title === 'Reply style')).toMatchObject({ type: 'feedback', as: 'preference' });
    expect(m.candidates.some((c) => c.file.endsWith('MEMORY.md') || c.file.endsWith('.jsonl'))).toBe(false);
    expect(m.skipped.map((s) => [s.title, s.why])).toEqual(expect.arrayContaining([
      ['CLAUDE.md (~/src/shop): Secrets', 'looks like a secret (github-token)'],
      ['DB access', expect.stringMatching(/^looks like a secret/)],
      ['Contact', 'looks like a secret (a private e-mail address)'],
    ]));
    noSecret(m);
    expect(memorySecretWhy('deploy with argo')).toBeUndefined();
    expect(secretValue('${GITHUB_TOKEN}')).toBe(false);
  });
});

describe('discover: the one rule and the mounts', () => {
  it('no secret value of the fixture is in the scan', () => {
    noSecret(d);
    expect(d.problems).toEqual([]);
  });

  it('mounts only known paths, project files and memory folders, read-only; never ~/.ssh keys, transcripts or ~/.claude/.credentials.json', () => {
    const m = mountPlan(layout(), { extra: ['~/.ssh/id_ed25519', '~/notes'] , platform: 'linux' });
    const hosts = m.map((x) => x.host);
    expect(hosts).toEqual(expect.arrayContaining([`${HOME}/.config/gh`, `${HOME}/.aws`, `${HOME}/.kube/config`, `${HOME}/.ssh/config`, `${HOME}/.claude.json`, `${HOME}/.claude/settings.json`,
      `${PROJECT}/.mcp.json`, `${PROJECT}/CLAUDE.md`, `${HOME}/.claude/projects/-home-anna-src-shop/memory`]));
    expect(hosts.some((x) => x.includes('id_ed25519') || x.endsWith('.jsonl') || x.endsWith('.credentials.json') || x === HOME || x.endsWith('/.ssh') || x.endsWith('/.azure') || x.endsWith('/.claude/projects') || x.endsWith('/.claude'))).toBe(false);
    expect(m.every((x) => x.container === `/host/root${x.host}`)).toBe(true);
    expect(mountPlan(layout(), { only: ['aws'] }).map((x) => x.host)).toEqual([`${HOME}/.aws`]);
  });
});

describe('the host helper: credentials by reference, at use time', () => {
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const exec = async (argv: string[], env: Record<string, string>) => {
    calls.push({ argv, env });
    if (argv[0] === 'aws') return { code: 0, stdout: JSON.stringify({ Version: 1, AccessKeyId: 'ASIAFAKE0000', SecretAccessKey: 'short-lived-secret-fake', SessionToken: 'short-lived-session-fake', Expiration: new Date(Date.now() + 30 * 60_000).toISOString() }), stderr: '' };
    if (argv[0] === 'gcloud') { expect(existsSync(join(env.CLOUDSDK_CONFIG!, 'configurations/config_work'))).toBe(true); return { code: 0, stdout: 'ya29\x2efake-short-token-0123456789abcdef\n', stderr: '' }; }
    if (argv[0] === 'gh') return argv.includes('github.acme.example') ? { code: 1, stdout: '', stderr: 'no oauth token found for github.acme.example' } : { code: 0, stdout: `${SECRETS.ghToken}\n`, stderr: '' };
    if (argv[0] === 'kubectl') return { code: 0, stdout: `apiVersion: v1\nusers:\n- name: x\n  user:\n    token: ${SECRETS.kubeToken}\n`, stderr: '' };
    return { code: 127, stdout: '', stderr: 'not found' };
  };
  const tmp = () => mkdtempSync(join(tmpdir(), 'dop-helper-tmp-'));

  it('runs only the CLI\'s own helper against the read-only files, with their paths; nothing written but a gcloud copy it removes', async () => {
    const t = tmp();
    const hh = new LocalHostHelper({ layout: layout(), exec, tmp: t });
    const a = await hh.resolve({ tool: 'aws', profile: 'prod-read' });
    expect(calls.at(-1)!.argv).toEqual(['aws', 'configure', 'export-credentials', '--profile', 'prod-read', '--format', 'process']);
    expect(calls.at(-1)!.env).toMatchObject({ AWS_CONFIG_FILE: `${root}${HOME}/.aws/config`, AWS_SHARED_CREDENTIALS_FILE: `${root}${HOME}/.aws/credentials`, HOME: `${root}${HOME}` });
    expect(a.env).toEqual({ AWS_ACCESS_KEY_ID: 'ASIAFAKE0000', AWS_SECRET_ACCESS_KEY: 'short-lived-secret-fake', AWS_SESSION_TOKEN: 'short-lived-session-fake' });
    expect(a.secrets).toEqual(['short-lived-secret-fake', 'short-lived-session-fake']);
    const g = await hh.resolve({ tool: 'gcloud', configuration: 'work', account: 'anna@acme.example' });
    expect(calls.at(-1)!.argv).toEqual(['gcloud', 'auth', 'print-access-token', 'anna@acme.example', '--configuration', 'work', '--quiet']);
    expect(g.env.CLOUDSDK_AUTH_ACCESS_TOKEN).toBe('ya29\x2efake-short-token-0123456789abcdef');
    expect(readdirSync(t)).toEqual([]); // the copy is gone
    const k = await hh.resolve({ tool: 'kubectl', context: 'prod-admin' });
    expect(k).toMatchObject({ env: { KUBECONFIG: '~/.dop/kube/config' }, files: { 'kube/config': expect.stringContaining('token:') } });
    expect(k.secrets).toContain(SECRETS.kubeToken);
    await expect(hh.resolve({ tool: 'gh', host: 'github.acme.example' })).rejects.toThrow(/no oauth token/);
  });

  it('reads one key of ~/.claude.json or a known project .mcp.json, and no other file', async () => {
    const hh = new LocalHostHelper({ layout: layout(), exec });
    const r = await hh.resolve({ tool: 'file', file: '~/.claude.json', values: { JIRA_API_TOKEN: ['mcpServers', 'jira', 'env', 'JIRA_API_TOKEN'] } });
    expect(r.env).toEqual({ JIRA_API_TOKEN: SECRETS.mcpJira });
    await expect(hh.resolve({ tool: 'file', file: '~/.aws/credentials', values: { X: ['default'] } })).rejects.toThrow(/only ~\/.claude.json and a project's .mcp.json/);
    await expect(hh.resolve({ tool: 'file', file: `${HOME}/.ssh/id_ed25519`, values: { X: ['a'] } })).rejects.toBeInstanceOf(HostHelperError);
    await expect(hh.resolve({ tool: 'file', file: '~/.claude.json', values: { X: ['mcpServers', 'gone'] } })).rejects.toThrow(/is not there any more/);
  });

  it('the minter and the header go through the helper; over the socket the same answers, errors without values', async () => {
    const hh = new LocalHostHelper({ layout: layout(), exec });
    const m = hostConfigMinter(() => hh);
    const minted = await m.mint({ task: 'T-1', workspace: 'acme', name: 'aws-prod-read', spec: { type: 'host-config', region: 'eu-central-1', fromHostConfig: { tool: 'aws', profile: 'prod-read' } }, root: async () => { throw new Error('no root'); }, now: Date.now, dependency: async () => { throw new Error('no'); } });
    expect(minted.env).toMatchObject({ AWS_REGION: 'eu-central-1', AWS_SESSION_TOKEN: 'short-lived-session-fake' });
    await expect(hostConfigMinter(() => undefined).mint({ task: 'T', workspace: 'acme', name: 'x', spec: { type: 'host-config', fromHostConfig: { tool: 'gh' } }, root: async () => '', now: Date.now, dependency: async () => ({ secrets: [], expiresAt: 0 }) })).rejects.toThrow(/no host helper/);
    expect(await hostHeader(() => hh)({ tool: 'file', file: '~/.claude.json', values: { AUTHORIZATION: ['mcpServers', 'internal', 'headers', 'Authorization'] } })).toBe(`Bearer ${SECRETS.mcpHeader}`);
    expect(await hostHeader(() => hh)({ tool: 'file', file: '~/.claude.json', values: { T: ['mcpServers', 'jira', 'env', 'JIRA_API_TOKEN'] } })).toBe(`Bearer ${SECRETS.mcpJira}`);

    const sock = join(mkdtempSync(join(tmpdir(), 'dop-hh-')), 'helper.sock');
    const logs: string[] = [];
    const srv = hostHelperServer(hh, (s) => logs.push(s));
    await new Promise<void>((r) => srv.listen(sock, r));
    try {
      const c = new SocketHostHelper(sock);
      const scan = await c.scan();
      expect(scan.findings.length).toBe(d.findings.length);
      noSecret(scan);
      noSecret(await c.memory());
      expect((await c.resolve({ tool: 'aws', profile: 'prod-read' })).env.AWS_SECRET_ACCESS_KEY).toBe('short-lived-secret-fake');
      await expect(c.resolve({ tool: 'file', file: '~/.aws/credentials', values: { X: ['default'] } })).rejects.toMatchObject({ code: 'refused' });
      // the helper's log: what was asked and how it went, never a body
      expect(logs.join('\n')).not.toContain('short-lived');
      noSecret(logs);
    } finally { srv.close(); }
    await expect(new SocketHostHelper(join(tmpdir(), 'no-such-dop.sock')).scan()).rejects.toMatchObject({ code: 'unavailable' });
  });
});
