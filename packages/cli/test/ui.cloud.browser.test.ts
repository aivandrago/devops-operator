/**
 * Settings → Cloud accounts in the browser (SPEC §5.18): the issuer and its keys, an AWS and a Google Cloud account,
 * Check access with its steps ("read-only ✓"), the form that makes the templates (Terraform, CLI, CloudFormation;
 * Terraform, gcloud) and proposes the account (W1), the Cloud accounts of Settings → Infrastructure and the cloud feeds of Sources. A real
 * serve with a real issuer (a throwaway key); the answers of Check access and the poller's reads are stubbed with
 * page.route in the shape core sends, because no real cloud account exists here. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes screenshots (1440 and 390, dusk).
 */
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { guardRealClouds, offline } from './no-real-cloud.js';
import { safeRoute } from './route-safe.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const ACCOUNTS = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: prod-aws, workspace: acme }
spec:
  provider: aws
  title: Production (AWS)
  environment: prod
  aws: { accountId: "111122223333", roleArn: "arn:aws:iam::111122223333:role/dop-read", region: eu-central-1, regions: [eu-central-1, us-east-1] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: data-gcp, workspace: acme }
spec:
  provider: gcp
  title: Data platform (Google Cloud)
  gcp: { projectNumber: "123456789012", projectId: acme-data, pool: dop-pool, provider: dop-oidc }
`;

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-cloud-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'cloud.yaml'), ACCOUNTS);
  const keys = join(dir, 'oidc');
  mkdirSync(keys);
  writeFileSync(join(keys, 'current.pem'), generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  writeFileSync(join(keys, 'next.pem'), generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  Object.assign(process.env, { DOP_OIDC_ISSUER: 'https://dop.example.com', DOP_OIDC_KEYS: keys, DOP_CLOUD_POLLER: 'off' });
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, cloudFetch: offline }); });
  delete process.env.DOP_OIDC_ISSUER; delete process.env.DOP_OIDC_KEYS; delete process.env.DOP_CLOUD_POLLER;
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const AWS_CHECK = { account: 'prod-aws', provider: 'aws', at: now - 4 * 60_000, by: 'anna', ok: true, readOnly: 'yes', identity: 'arn:aws:sts::111122223333:assumed-role/dop-read/dop-acme-prod-aws', how: 'iam:SimulatePrincipalPolicy',
  denied: ['ec2:TerminateInstances', 'ec2:RunInstances', 'iam:CreateUser', 'iam:AttachRolePolicy', 's3:DeleteBucket', 's3:PutObject', 'rds:DeleteDBInstance', 'eks:DeleteCluster'], allowed: [], validUntil: now + 11 * 60_000, error: null,
  steps: [
    { step: 'token', ok: true, detail: 'signed as dop:acme:prod-aws for sts.amazonaws.com, valid 5 minutes, key Xq3v0bJ9kT2m…' },
    { step: 'exchange', ok: true, detail: 'AssumeRoleWithWebIdentity: credentials until 21:05 UTC, in memory only' },
    { step: 'identity', ok: true, detail: 'sts:GetCallerIdentity: arn:aws:sts::111122223333:assumed-role/dop-read/dop-acme-prod-aws' },
    { step: 'writes', ok: true, detail: 'iam:SimulatePrincipalPolicy: all 8 write actions denied (ec2:TerminateInstances, ec2:RunInstances, iam:CreateUser, …)' },
  ] };
const AWS_INV = { provider: 'aws', account: '111122223333', aliases: ['acme-prod'], at: now - 3 * 60_000, notes: [], cost: { skipped: 'off (Cost Explorer charges USD 0.01 a call)' },
  regions: [{ region: 'eu-central-1', ec2: 14, ec2Running: 12, eks: 2, rds: 3 }, { region: 'us-east-1', ec2: 3, ec2Running: 3, eks: 1, rds: 0 }], regionsInUse: ['eu-central-1', 'us-east-1'], totals: { ec2: 17, ec2Running: 15, eks: 3, rds: 3 } };
const GCP_INV = { provider: 'gcp', projectNumber: '123456789012', projectId: 'acme-data', displayName: 'Acme data', state: 'ACTIVE', services: 23, servicesSample: [], gke: [{ name: 'analytics', location: 'europe-west1', status: 'RUNNING', nodes: 4 }], instances: { total: 6, running: 5 }, notes: [], at: now - 6 * 60_000 };

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}

describe.runIf(!!PW)('Settings → Cloud accounts, in the browser', () => {
  it('issuer, accounts, Check access, templates and the proposal; Cloud accounts and Sources', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const posted: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
        const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
        page.on('pageerror', (e) => errors.push(e.message));
        let checked = false;
        // the real list, with the sample results of a check and of the poller's reads laid in
        await page.route('**/api/cloud', safeRoute(async (r) => {
          const real = await (await r.fetch()).json() as { accounts: Record<string, unknown>[] };
          await r.fulfill({ json: { ...real, accounts: real.accounts.map((a) => (a.name === 'prod-aws' ? { ...a, check: checked ? AWS_CHECK : null, inventory: AWS_INV } : { ...a, inventory: GCP_INV, readError: { at: now - 2 * 60_000, error: 'PERMISSION_DENIED: Compute Engine API has not been used in project 123456789012 before or it is disabled.' } })) } });
        }));
        // the poller does not run in tests (no cloud is reached): the sample counts one look today for each account
        await page.route('**/api/pollers?range=24h', safeRoute(async (r) => {
          const res = await r.fetch(); const body = await res.json() as { components?: Array<{ id: string; today?: { runs: number } }> };
          for (const c of body.components ?? []) if (c.id.startsWith('cloud:') && c.today) c.today.runs = 1;
          await r.fulfill({ response: res, json: body });
        }));
        await page.route('**/api/cloud/accounts/*/check', async (r) => { posted.push(new URL(r.request().url()).pathname); checked = true; await r.fulfill({ json: AWS_CHECK }); });
        await page.route('**/api/config/save', async (r) => { posted.push(`save ${r.request().postData()}`); await r.fulfill({ status: 202, json: { status: 'proposed', id: 7, approvers: [], why: ['connects an AWS account'] } }); });
        await signIn(page, w);
        // previews: no toast over the content
        if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });

        await page.goto(`${w.url}/#settings/cloud`);
        await page.waitForSelector('[data-cloud-account=prod-aws]');
        // the old address lands on Connections → All sign-ins → Keyless / cloud (owner 2026-12-28)
        await page.waitForFunction(() => location.hash === '#connections/sign-ins/cloud');
        expect(await page.getAttribute('[data-cn-view=sign-ins]', 'aria-pressed')).toBe('true');
        expect(await page.getAttribute('[data-cred-filter=cloud]', 'aria-pressed')).toBe('true');
        // the issuer: its address, discovery, JWKS and both keys (current signs, next is published ahead)
        expect(await page.textContent('[data-cloud-issuer]')).toContain('https://dop.example.com/.well-known/jwks.json');
        expect(await page.locator('[data-cloud-key]').count()).toBe(2);
        expect(await page.textContent('[data-cloud-account=prod-aws] [data-cloud-sub]')).toBe('dop:acme:prod-aws');
        expect(await page.textContent('[data-cloud-account=prod-aws] [data-cloud-state]')).toBe('not checked yet');
        await page.click('[data-cloud-check=prod-aws]');
        await page.waitForSelector('[data-cloud-account=prod-aws] [data-cloud-state=ok]');
        expect(await page.textContent('[data-cloud-account=prod-aws] [data-cloud-state]')).toBe('read-only ✓');
        expect(await page.locator('[data-cloud-account=prod-aws] [data-cloud-steps] li[data-ok=true]').count()).toBe(4);
        expect(await page.textContent('[data-cloud-account=prod-aws] [data-cloud-inv]')).toContain('EKS clusters 3');
        expect(await page.textContent('[data-cloud-account=data-gcp] [data-cloud-inv]')).toContain('GKE clusters 1');
        expect(await page.textContent('[data-cloud-account=data-gcp] [data-cloud-read-warn]')).toMatch(/^The last read did not work \(2m ago, \d\d:\d\d\): PERMISSION_DENIED\./);
        expect(await page.$('[data-cloud-account] .ferr')).toBeNull();
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `cloud-accounts-${width}.png`), fullPage: true });

        // the form: AWS ids → the three templates; then the proposal
        await page.fill('[data-cloud-form] [data-f=name]', 'shared-aws');
        await page.fill('[data-cloud-form] [data-f=accountId]', '444455556666');
        await page.click('[data-cloud-show]');
        await page.waitForSelector('[data-cloud-template=cloudformation]');
        expect(await page.textContent('[data-cloud-template-text]')).toContain('"dop.example.com:sub"');
        expect(await page.textContent('[data-cloud-template-text]')).toContain('dop:acme:shared-aws');
        await page.click('[data-cloud-template=cli]');
        expect(await page.textContent('[data-cloud-template-text]')).toContain('aws iam create-open-id-connect-provider --url https://dop.example.com --client-id-list sts.amazonaws.com');
        await page.click('[data-cloud-template=cloudformation]');
        expect(await page.textContent('[data-cloud-template-text]')).toContain('AWS::IAM::OIDCProvider');
        expect(await page.textContent('[data-cloud-yaml]')).toContain('roleArn: arn:aws:iam::444455556666:role/dop-read');
        expect(await page.textContent('[data-cloud-templates]')).toContain('Needs approval (W1)');
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `cloud-templates-aws-${width}.png`), fullPage: true });
        await page.click('[data-cloud-propose]');
        await expect.poll(() => posted.at(-1)).toMatch(/^save .*kind: CloudAccount/);
        // the page is drawn again after the proposal (a fresh form, no templates): only then the next one
        await page.waitForSelector('[data-cloud-templates] [data-cloud-template]', { state: 'detached' });
        // Google Cloud: Terraform and gcloud
        await page.click('[data-cloud-provider=gcp]');
        await page.fill('[data-cloud-form] [data-f=name]', 'ml-gcp');
        await page.fill('[data-cloud-form] [data-f=projectNumber]', '210987654321');
        await page.fill('[data-cloud-form] [data-f=projectId]', 'acme-ml');
        await page.click('[data-cloud-show]');
        await page.waitForSelector('[data-cloud-template=gcloud]');
        expect(await page.textContent('[data-cloud-template-text]')).toMatch(/attribute_condition\s+= "assertion.sub == 'dop:acme:ml-gcp'"/);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `cloud-templates-gcp-${width}.png`), fullPage: true });
        // a wrong id is refused with the reason
        await page.fill('[data-cloud-form] [data-f=projectNumber]', '12');
        await page.click('[data-cloud-show]');
        await page.waitForSelector('[data-cloud-form-error]');

        // Settings → Infrastructure → Cloud accounts (Fleet's cloud group until 2026-12-26): both, one row each
        // the Clouds chip of Servers & clusters (Settings → Infrastructure → Cloud accounts until 2026-12-26)
        await page.goto(`${w.url}/#settings/infrastructure/servers?kind=cloud`);
        await page.waitForSelector('[data-infra-table=clouds] [data-cloud=prod-aws]');
        expect(await page.locator('[data-infra-table=clouds] tr[data-cloud]').count()).toBe(2);
        expect(await page.textContent('[data-infra-table=clouds] [data-cloud=prod-aws]')).toContain('17 EC2 instances');
        expect(await page.locator('[data-infra-table=clouds] [data-cloud=prod-aws] [data-cloud-check=prod-aws]').count()).toBe(1);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `infra-clouds-${width}.png`), fullPage: true });

        // What dop reads: both as feeds with the poller's $0 pill
        await page.goto(`${w.url}/#connections/reads`);
        await page.waitForSelector('[data-cloud-feed=prod-aws]');
        expect(await page.locator('[data-kind=CloudAccount] [data-cloud-feed]').count()).toBe(2);
        if (SHOTS) { await page.locator('[data-kind=CloudAccount]').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, `sources-cloud-${width}.png`) }); }
        await page.close();
      }
      expect(posted.filter((p) => p.endsWith('/accounts/prod-aws/check'))).toHaveLength(2);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
