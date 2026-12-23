/**
 * A FAKE home folder for discover's tests: config files of every tool it reads, with made-up names and made-up
 * secrets (never a real config). `SECRETS` lists every secret value in it: a test asserts none of them ever shows up
 * in a finding, a proposal, a log, an API answer or the state files.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const HOME = '/home/anna';
export const PROJECT = '/home/anna/src/shop';

const fake = (p: string, n: number) => `${p}${'Zq7'.repeat(Math.ceil(n / 3)).slice(0, n)}`;
export const SECRETS = {
  ghToken: fake('gho_', 36),
  awsSecret: 'wJalrXUtnFEMIK7MDENGbPxRfiCYFAKEFAKEFAKE',
  awsKeyId: 'AKI\x41FAKEFAKEFAKE0000',
  kubeToken: 'ey\x4ahbGciOiJSUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIifQ.c2lnbmF0dXJlLWZha2UtZmFrZQ',
  glabToken: fake('glpat-', 20),
  doctlToken: fake('dop_v1_', 64),
  dockerAuth: Buffer.from('anna:fake-registry-password-123').toString('base64'),
  mcpJira: fake('ATATT', 40),
  mcpGithub: fake('ghp_', 36),
  mcpHeader: fake('sk-', 40),
  projectMcp: fake('xoxb-', 30),
  memoryToken: fake('ghp_', 40),
  memoryPassword: 'hunter2-fake-password',
  sshKey: '-----BEGIN OPENSSH PRIVATE\x20KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAFAKEFAKEFAKE\n-----END OPENSSH PRIVATE KEY-----',
  adcRefresh: fake('1//0fake', 40),
  azToken: fake('eyJ0eXAiOi', 40),
};
export const SECRET_VALUES = Object.values(SECRETS).flatMap((v) => [v, ...v.split('\n').filter((x) => x.length > 12 && !/^-----/.test(x))]);

/** Write the fake home under `root` (the container's /host/root, or a test's temp folder): `root` + /home/anna/... */
export function fakeHome(root: string): void {
  const w = (abs: string, text: string, mode = 0o600) => { const p = join(root, abs); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text, { mode }); };
  const h = (rel: string, text: string) => w(join(HOME, rel), text);
  h('.config/gh/hosts.yml', `github.com:\n  user: anna-dev\n  oauth_token: ${SECRETS.ghToken}\n  git_protocol: https\n  users:\n    anna-dev:\n      oauth_token: ${SECRETS.ghToken}\ngithub.acme.example:\n  user: anna\n  git_protocol: ssh\n`);
  h('.config/gcloud/active_config', 'work\n');
  h('.config/gcloud/configurations/config_work', '[core]\naccount = anna@acme.example\nproject = acme-data\n\n[compute]\nregion = europe-west1\n');
  h('.config/gcloud/configurations/config_admin', '[core]\naccount = admin@acme.example\nproject = acme-prod\n');
  h('.config/gcloud/credentials.db', 'SQLite fake');
  h('.config/gcloud/application_default_credentials.json', JSON.stringify({ type: 'authorized_user', client_id: 'fake.apps.googleusercontent.com', refresh_token: SECRETS.adcRefresh }));
  h('.aws/config', [
    '[default]', 'region = eu-central-1', '',
    '[sso-session acme]', 'sso_start_url = https://acme.awsapps.com/start', 'sso_region = eu-central-1', 'sso_registration_scopes = sso:account:access', '',
    '[profile prod-admin]', 'sso_session = acme', 'sso_account_id = 111122223333', 'sso_role_name = AdministratorAccess', 'region = eu-central-1', '',
    '[profile prod-read]', 'sso_session = acme', 'sso_account_id = 111122223333', 'sso_role_name = ReadOnlyAccess', 'region = eu-central-1', '',
    '[profile ops]', 'role_arn = arn:aws:iam::444455556666:role/dop-read', 'source_profile = default', 'region = eu-west-1', '',
  ].join('\n'));
  h('.aws/credentials', `[default]\naws_access_key_id = ${SECRETS.awsKeyId}\naws_secret_access_key = ${SECRETS.awsSecret}\n`);
  h('.kube/config', [
    'apiVersion: v1', 'kind: Config', 'current-context: staging',
    'clusters:', '- name: staging', '  cluster: { server: "https://staging.k8s.acme.example:6443" }', '- name: prod', '  cluster: { server: "https://prod.k8s.acme.example" }',
    'contexts:', '- name: staging', '  context: { cluster: staging, user: anna-oidc, namespace: shop }', '- name: prod-admin', '  context: { cluster: prod, user: cluster-admin }',
    'users:', '- name: anna-oidc', '  user:', '    exec: { apiVersion: client.authentication.k8s.io/v1beta1, command: aws, args: [eks, get-token, --cluster-name, staging] }',
    '- name: cluster-admin', `  user: { token: "${SECRETS.kubeToken}" }`,
  ].join('\n'));
  h('.config/.jira/.config.yml', 'installation: Cloud\nserver: https://acme.atlassian.net\nlogin: anna@acme.example\nproject:\n  key: PLAT\n  type: classic\nauth_type: basic\n');
  h('.config/glab-cli/config.yml', `hosts:\n  gitlab.com:\n    token: ${SECRETS.glabToken}\n    user: anna\n`);
  h('.config/doctl/config.yaml', `access-token: ${SECRETS.doctlToken}\ncontext: default\n`);
  h('.azure/azureProfile.json', JSON.stringify({ subscriptions: [{ id: '00000000-0000-0000-0000-000000000001', name: 'Acme Dev', isDefault: true, user: { name: 'anna@acme.example', type: 'user' } }] }));
  h('.azure/msal_token_cache.json', JSON.stringify({ AccessToken: { x: { secret: SECRETS.azToken } } }));
  h('.ssh/config', 'Host bastion\n  HostName bastion.acme.example\n  User anna\n  IdentityFile ~/.ssh/id_ed25519\n\nHost db-1\n  HostName 10.0.0.5\n  ProxyJump bastion\n\nHost *\n  ServerAliveInterval 30\n');
  h('.ssh/id_ed25519', SECRETS.sshKey);
  h('.docker/config.json', JSON.stringify({ auths: { 'registry.acme.example': { auth: SECRETS.dockerAuth }, 'ghcr.io': {} }, credsStore: 'osxkeychain' }));
  h('.gitconfig', '[user]\n  name = Anna Example\n  email = anna@acme.example\n[credential]\n  helper = osxkeychain\n');
  h('.claude.json', JSON.stringify({
    oauthAccount: { emailAddress: 'anna@acme.example' },
    mcpServers: {
      atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v1/mcp' },
      internal: { type: 'http', url: 'https://mcp.acme.example/mcp', headers: { Authorization: `Bearer ${SECRETS.mcpHeader}` } },
      jira: { command: 'npx', args: ['-y', 'mcp-atlassian'], env: { JIRA_URL: 'https://acme.atlassian.net', JIRA_USERNAME: 'anna@acme.example', JIRA_API_TOKEN: SECRETS.mcpJira } },
      github: { command: 'docker', args: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'ghcr.io/github/github-mcp-server'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: SECRETS.mcpGithub } },
      fromenv: { command: 'uvx', args: ['some-mcp'], env: { SOME_TOKEN: '${SOME_TOKEN}' } },
    },
    projects: { [PROJECT]: { mcpServers: { 'slack-bot': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-slack'], env: { SLACK_BOT_TOKEN: SECRETS.projectMcp, SLACK_TEAM_ID: 'T0FAKE' } } } } },
  }));
  w(join(PROJECT, '.mcp.json'), JSON.stringify({ mcpServers: { sentry: { type: 'sse', url: 'https://mcp.sentry.dev/sse' } } }));
  w(join(PROJECT, 'CLAUDE.md'), '# Shop\n\n## Deploys\nThe shop service deploys with Argo CD from the main branch; staging first.\n\n## Secrets\nThe deploy token is ' + SECRETS.memoryToken + '\n');
  h('.claude/settings.json', JSON.stringify({ permissions: { allow: ['Bash(kubectl get:*)', 'Bash(git status)', 'Read(~/src/**)', 'WebFetch(domain:docs.acme.example)'], ask: ['Bash(terraform apply:*)'], deny: ['Bash(rm -rf:*)', 'Bash(curl * | sh)'] } }));
  h('.claude/CLAUDE.md', '# Me\n\nAnswer in English. Keep commits small.\n');
  h('.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: fake('sk-ant-oat01-', 40) } }));
  const mem = '.claude/projects/-home-anna-src-shop/memory';
  h(`${mem}/MEMORY.md`, '- [Shop deploys](shop-deploys.md) — how shop deploys\n');
  h(`${mem}/shop-deploys.md`, '---\nname: Shop deploys\ndescription: how the shop service deploys\ntype: project\n---\nThe shop service runs in the payments team cluster; deploy windows are Tue/Thu.\n');
  h(`${mem}/runbook-link.md`, '---\nname: Runbook\ndescription: where the payments runbook is\ntype: reference\n---\nPayments runbook: https://wiki.acme.example/payments/runbook\n');
  h(`${mem}/style.md`, '---\nname: Reply style\ndescription: how Anna likes answers\ntype: feedback\n---\nShort answers, no emojis.\n');
  h(`${mem}/db-pass.md`, `---\nname: DB access\ntype: project\n---\npassword: ${SECRETS.memoryPassword}\n`);
  h(`${mem}/contact.md`, '---\nname: Contact\ntype: project\n---\nAsk bob.private@mail.test for prod access.\n');
  h('.claude/projects/-home-anna-src-shop/0b6c-session.jsonl', `{"type":"user","message":"my token is ${SECRETS.memoryToken}"}\n`);
}

/** A knowledge tree for the fixture's texts: company acme-co, team payments, service shop (workspace acme). */
export const TREE = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company, title: Acme }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: OrgUnit
metadata: { name: payments, workspace: acme }
spec: { level: team, title: Payments, parent: acme-co }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Service
metadata: { name: shop, workspace: acme }
spec: { title: Shop, team: payments }
`;
