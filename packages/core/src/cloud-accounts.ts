/**
 * Cloud accounts, level 1 (SPEC §5.18, docs/cloud-identity.md): dop reads AWS and Google Cloud accounts by federation,
 * read-only, and never holds a cloud key.
 *
 * - AWS: dop signs a token (aud sts.amazonaws.com, sub dop:<profile>:<account>), STS AssumeRoleWithWebIdentity trades
 *   it for credentials of 15 minutes, the reads are signed with SigV4 (below: no SDK, a page of code).
 * - Google Cloud: the token goes to STS token exchange of the Workload Identity pool provider; the federated token
 *   reads directly, or impersonates a service account (generateAccessToken, 15 minutes).
 * - Credentials live in this process's memory only, keyed by the account and its settings, and are refreshed two
 *   minutes before they end. They are never written, logged, audited or returned: every error text passes a redactor
 *   that knows them.
 * - Check access: the exchange, an identity call, and a probe that proves writes are denied without writing anything
 *   (iam:SimulatePrincipalPolicy or an EC2 DryRun; testIamPermissions on Google Cloud).
 * - The `cloud` poller: a small read set per account on a timer, plain code, no model ($0).
 */
import { createHash, createHmac } from 'node:crypto';
import type { Catalogue, CloudAccount } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import type { OidcIssuer } from './cloud-identity.js';
import type { Pollers } from './pollers.js';
import { makeRedactor, type Redactor } from './redact.js';

export type CloudFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export const AWS_AUDIENCE = 'sts.amazonaws.com';
/** What a write probe asks about: none of these may be allowed for a read-only account. */
export const AWS_WRITE_ACTIONS = ['ec2:TerminateInstances', 'ec2:RunInstances', 'iam:CreateUser', 'iam:AttachRolePolicy', 's3:DeleteBucket', 's3:PutObject', 'rds:DeleteDBInstance', 'eks:DeleteCluster'] as const;
export const GCP_READ_PERMISSIONS = ['resourcemanager.projects.get', 'serviceusage.services.list', 'container.clusters.list', 'compute.instances.list'] as const;
export const GCP_WRITE_PERMISSIONS = ['resourcemanager.projects.setIamPolicy', 'resourcemanager.projects.delete', 'compute.instances.create', 'compute.instances.delete', 'container.clusters.update', 'storage.buckets.delete', 'iam.serviceAccountKeys.create'] as const;
/** Reads dop never needs from a read-only role: secrets, object data, decryption. The AWS templates deny them. */
export const AWS_DATA_DENY = ['s3:GetObject', 's3:GetObjectVersion', 'secretsmanager:GetSecretValue', 'ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath', 'kms:Decrypt', 'dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:Scan'] as const;

export const subjectOf = (workspace: string, name: string) => `dop:${workspace}:${name}`;
export const gcpProviderName = (g: NonNullable<CloudAccount['spec']['gcp']>) => `//iam.googleapis.com/projects/${g.projectNumber}/locations/global/workloadIdentityPools/${g.pool}/providers/${g.provider}`;
export const gcpPrincipal = (g: NonNullable<CloudAccount['spec']['gcp']>, sub: string) => `principal://iam.googleapis.com/projects/${g.projectNumber}/locations/global/workloadIdentityPools/${g.pool}/subject/${sub}`;
/** The `aud` of dop's token: what the cloud expects by default (an IAM OIDC provider's client id; a pool provider's full name). */
export function audienceOf(spec: CloudAccount['spec']): string {
  return spec.provider === 'aws' ? AWS_AUDIENCE : `https:${gcpProviderName(spec.gcp!)}`;
}
const roleName = (arn: string) => arn.slice(arn.indexOf(':role/') + 6).split('/').pop()!;

// ---------------------------------------------------------------- templates to copy (Settings → Cloud accounts)
export interface TemplateInput { issuer: string; workspace: string; name: string; spec: CloudAccount['spec'] }
export interface CloudTemplates { subject: string; audience: string; files: { id: string; title: string; lang: string; text: string }[] }

const hostOf = (issuer: string) => issuer.replace(/^https?:\/\//, '');
const ind = (s: string, n: number) => s.split('\n').map((l) => (l ? ' '.repeat(n) + l : l)).join('\n');

/** AWS: the trust policy of the role, exact on aud and sub. */
export function awsTrustPolicy(t: TemplateInput, providerArn: string): Record<string, unknown> {
  const h = hostOf(t.issuer);
  return {
    Version: '2012-10-17',
    Statement: [{
      Sid: 'DopReadOnly', Effect: 'Allow', Principal: { Federated: providerArn }, Action: 'sts:AssumeRoleWithWebIdentity',
      Condition: { StringEquals: { [`${h}:aud`]: AWS_AUDIENCE, [`${h}:sub`]: subjectOf(t.workspace, t.name) } },
    }],
  };
}
/** AWS: what the role may do besides the managed read policies: the write probe, and no data reads. */
export function awsGuardPolicy(roleArn: string): Record<string, unknown> {
  return {
    Version: '2012-10-17',
    Statement: [
      { Sid: 'DopWriteProbe', Effect: 'Allow', Action: 'iam:SimulatePrincipalPolicy', Resource: roleArn },
      { Sid: 'DopNoDataReads', Effect: 'Deny', Action: [...AWS_DATA_DENY], Resource: '*' },
    ],
  };
}

export function cloudTemplates(t: TemplateInput): CloudTemplates {
  const sub = subjectOf(t.workspace, t.name);
  const aud = audienceOf(t.spec);
  const h = hostOf(t.issuer);
  if (t.spec.provider === 'aws') {
    const a = t.spec.aws!;
    const role = roleName(a.roleArn);
    const providerArn = `arn:aws:iam::${a.accountId}:oidc-provider/${h}`;
    const trust = JSON.stringify(awsTrustPolicy(t, providerArn), null, 2);
    const guard = JSON.stringify(awsGuardPolicy(a.roleArn), null, 2);
    const tf = `# dop reads AWS account ${a.accountId} by federation: no access key is made or stored.
# Its token: iss ${t.issuer}, aud ${AWS_AUDIENCE}, sub ${sub}.
resource "aws_iam_openid_connect_provider" "dop" {
  url            = "${t.issuer}"
  client_id_list = ["${AWS_AUDIENCE}"]
}

data "aws_iam_policy_document" "dop_trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.dop.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${h}:aud"
      values   = ["${AWS_AUDIENCE}"]
    }
    condition {
      test     = "StringEquals"
      variable = "${h}:sub"
      values   = ["${sub}"]
    }
  }
}

resource "aws_iam_role" "dop" {
  name                 = "${role}"
  assume_role_policy   = data.aws_iam_policy_document.dop_trust.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "dop_read_only" {
  role       = aws_iam_role.dop.name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

resource "aws_iam_role_policy_attachment" "dop_security_audit" {
  role       = aws_iam_role.dop.name
  policy_arn = "arn:aws:iam::aws:policy/SecurityAudit"
}

# lets Check access prove that writes are denied; and no secrets or object data, even read-only
resource "aws_iam_role_policy" "dop_guard" {
  name   = "dop-guard"
  role   = aws_iam_role.dop.name
  policy = <<-JSON
${ind(guard, 4)}
  JSON
}
`;
    const cli = `# dop reads AWS account ${a.accountId} by federation: no access key is made or stored.
aws iam create-open-id-connect-provider --url ${t.issuer} --client-id-list ${AWS_AUDIENCE}

cat > dop-trust.json <<'JSON'
${trust}
JSON
aws iam create-role --role-name ${role} --max-session-duration 3600 --assume-role-policy-document file://dop-trust.json
aws iam attach-role-policy --role-name ${role} --policy-arn arn:aws:iam::aws:policy/ReadOnlyAccess
aws iam attach-role-policy --role-name ${role} --policy-arn arn:aws:iam::aws:policy/SecurityAudit

cat > dop-guard.json <<'JSON'
${guard}
JSON
aws iam put-role-policy --role-name ${role} --policy-name dop-guard --policy-document file://dop-guard.json
`;
    const cfn = `# dop reads AWS account ${a.accountId} by federation: no access key is made or stored.
AWSTemplateFormatVersion: '2010-09-09'
Description: dop read-only access by OIDC federation (${sub})
Resources:
  DopOidcProvider:
    Type: AWS::IAM::OIDCProvider
    Properties:
      Url: ${t.issuer}
      ClientIdList: [${AWS_AUDIENCE}]
  DopRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: ${role}
      MaxSessionDuration: 3600
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Sid: DopReadOnly
            Effect: Allow
            Principal: { Federated: !Ref DopOidcProvider }
            Action: sts:AssumeRoleWithWebIdentity
            Condition:
              StringEquals:
                '${h}:aud': ${AWS_AUDIENCE}
                '${h}:sub': '${sub}'
      ManagedPolicyArns:
        - arn:aws:iam::aws:policy/ReadOnlyAccess
        - arn:aws:iam::aws:policy/SecurityAudit
      Policies:
        - PolicyName: dop-guard
          PolicyDocument:
            Version: '2012-10-17'
            Statement:
              - Sid: DopWriteProbe
                Effect: Allow
                Action: iam:SimulatePrincipalPolicy
                Resource: !Sub 'arn:aws:iam::\${AWS::AccountId}:role/${role}'
              - Sid: DopNoDataReads
                Effect: Deny
                Action: [${AWS_DATA_DENY.join(', ')}]
                Resource: '*'
Outputs:
  RoleArn:
    Value: !GetAtt DopRole.Arn
`;
    return { subject: sub, audience: aud, files: [
      { id: 'terraform', title: 'Terraform', lang: 'hcl', text: tf },
      { id: 'cli', title: 'AWS CLI', lang: 'sh', text: cli },
      { id: 'cloudformation', title: 'CloudFormation', lang: 'yaml', text: cfn },
    ] };
  }
  const g = t.spec.gcp!;
  const project = g.projectId ?? 'PROJECT_ID';
  const principal = gcpPrincipal(g, sub);
  const cond = `assertion.sub == '${sub}'`;
  const sa = g.serviceAccount;
  const saId = sa ? sa.split('@')[0]! : '';
  const tf = `# dop reads Google Cloud project ${project} (${g.projectNumber}) by Workload Identity Federation: no key is made or stored.
# Its token: iss ${t.issuer}, aud https:${gcpProviderName(g)}, sub ${sub}.
resource "google_iam_workload_identity_pool" "dop" {
  project                   = "${project}"
  workload_identity_pool_id = "${g.pool}"
  display_name              = "dop"
}

resource "google_iam_workload_identity_pool_provider" "dop" {
  project                            = "${project}"
  workload_identity_pool_id          = google_iam_workload_identity_pool.dop.workload_identity_pool_id
  workload_identity_pool_provider_id = "${g.provider}"
  attribute_mapping                  = { "google.subject" = "assertion.sub" }
  # only this one dop account; any other token of the same issuer is refused
  attribute_condition                = "${cond}"
  oidc {
    issuer_uri = "${t.issuer}"
  }
}
${sa ? `
resource "google_service_account" "dop" {
  project      = "${project}"
  account_id   = "${saId}"
  display_name = "dop read-only"
}

resource "google_project_iam_member" "dop_viewer" {
  project = "${project}"
  role    = "roles/viewer"
  member  = "serviceAccount:\${google_service_account.dop.email}"
}

resource "google_service_account_iam_member" "dop_federation" {
  service_account_id = google_service_account.dop.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${principal}"
}
` : `
# the federated identity itself gets read access: no service account in between
resource "google_project_iam_member" "dop_viewer" {
  project = "${project}"
  role    = "roles/viewer"
  member  = "${principal}"
}
`}`;
    const gc = `# dop reads Google Cloud project ${project} (${g.projectNumber}) by Workload Identity Federation: no key is made or stored.
gcloud iam workload-identity-pools create ${g.pool} --project=${project} --location=global --display-name=dop

gcloud iam workload-identity-pools providers create-oidc ${g.provider} --project=${project} --location=global \\
  --workload-identity-pool=${g.pool} --issuer-uri=${t.issuer} \\
  --attribute-mapping=google.subject=assertion.sub \\
  --attribute-condition="${cond}"
${sa ? `
gcloud iam service-accounts create ${saId} --project=${project} --display-name="dop read-only"
gcloud projects add-iam-policy-binding ${project} --role=roles/viewer --member=serviceAccount:${sa}
gcloud iam service-accounts add-iam-policy-binding ${sa} --project=${project} --role=roles/iam.workloadIdentityUser \\
  --member="${principal}"
` : `
gcloud projects add-iam-policy-binding ${project} --role=roles/viewer \\
  --member="${principal}"
`}`;
  return { subject: sub, audience: aud, files: [
    { id: 'terraform', title: 'Terraform', lang: 'hcl', text: tf },
    { id: 'gcloud', title: 'gcloud', lang: 'sh', text: gc },
  ] };
}

/** The resource a person proposes from the form, as YAML (the editor and /api/config/save take it). */
export function cloudAccountYaml(t: { workspace: string; name: string; spec: CloudAccount['spec'] }): string {
  const s = t.spec;
  const lines = ['apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: CloudAccount', 'metadata:', `  name: ${t.name}`, `  workspace: ${t.workspace}`, 'spec:', `  provider: ${s.provider}`];
  if (s.title) lines.push(`  title: ${JSON.stringify(s.title)}`);
  lines.push('  mode: read-only');
  if (s.environment) lines.push(`  environment: ${s.environment}`);
  if (s.aws) {
    lines.push('  aws:', `    accountId: "${s.aws.accountId}"`, `    roleArn: ${s.aws.roleArn}`, `    region: ${s.aws.region}`);
    if (s.aws.regions?.length) lines.push(`    regions: [${s.aws.regions.join(', ')}]`);
    if (s.aws.costExplorer) lines.push('    costExplorer: true');
  }
  if (s.gcp) {
    lines.push('  gcp:', `    projectNumber: "${s.gcp.projectNumber}"`);
    if (s.gcp.projectId) lines.push(`    projectId: ${s.gcp.projectId}`);
    lines.push(`    pool: ${s.gcp.pool}`, `    provider: ${s.gcp.provider}`);
    if (s.gcp.serviceAccount) lines.push(`    serviceAccount: ${s.gcp.serviceAccount}`);
  }
  if (s.pollEvery) lines.push(`  pollEvery: ${s.pollEvery}`);
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- SigV4 (no SDK)
export interface AwsCreds { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration: number }
const sha256hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
/** RFC 3986 encoding, as SigV4 wants it. */
export const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The headers of a SigV4-signed request (host, x-amz-date, x-amz-security-token, authorization). */
export function signV4(r: { method: string; url: string; headers?: Record<string, string>; body?: string; region: string; service: string; creds: Pick<AwsCreds, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>; now: number }): Record<string, string> {
  const u = new URL(r.url);
  const amz = new Date(r.now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amz.slice(0, 8);
  const headers: Record<string, string> = { ...(r.headers ?? {}), host: u.host, 'x-amz-date': amz };
  if (r.creds.sessionToken) headers['x-amz-security-token'] = r.creds.sessionToken;
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')]));
  const names = Object.keys(lower).sort();
  const query = [...u.searchParams.entries()].map(([k, v]) => [uriEncode(k), uriEncode(v)]).sort(([a, x], [b, y]) => (a! < b! ? -1 : a! > b! ? 1 : x! < y! ? -1 : x! > y! ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('&');
  const path = u.pathname.split('/').map((p) => uriEncode(decodeURIComponent(p))).join('/') || '/';
  const canonical = [r.method, path, query, names.map((n) => `${n}:${lower[n]}`).join('\n') + '\n', names.join(';'), sha256hex(r.body ?? '')].join('\n');
  const scope = `${day}/${r.region}/${r.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${r.creds.secretAccessKey}`, day), r.region), r.service), 'aws4_request');
  const sig = createHmac('sha256', key).update(toSign).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${r.creds.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` };
}

/** One tag of an AWS XML answer; small and enough for the few calls made here. */
export const xmlTag = (xml: string, tag: string): string | undefined => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1]?.trim();
export const xmlAll = (xml: string, tag: string): string[] => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]!.trim());
const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export class CloudError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) { super(message); }
}

/** Where each AWS service answers; tests and an STS emulator replace it. */
export type AwsEndpoint = (service: 'sts' | 'iam' | 'ec2' | 'eks' | 'rds' | 'ce', region: string) => { url: string; region: string };
export const awsEndpoint: AwsEndpoint = (service, region) => {
  if (service === 'iam') return { url: 'https://iam.amazonaws.com/', region: 'us-east-1' };
  if (service === 'ce') return { url: 'https://ce.us-east-1.amazonaws.com/', region: 'us-east-1' };
  return { url: `https://${service}.${region}.amazonaws.com/`, region };
};
export type GcpEndpoint = (service: 'sts' | 'iamcredentials' | 'cloudresourcemanager' | 'serviceusage' | 'container' | 'compute') => string;
export const gcpEndpoint: GcpEndpoint = (service) => `https://${service}.googleapis.com`;

function awsError(status: number, text: string): CloudError {
  const code = xmlTag(text, 'Code') ?? (() => { try { const j = JSON.parse(text) as { __type?: string; code?: string }; return (j.__type ?? j.code ?? '').split('#').pop(); } catch { return undefined; } })();
  const msg = xmlTag(text, 'Message') ?? (() => { try { const j = JSON.parse(text) as { message?: string; Message?: string }; return j.message ?? j.Message; } catch { return undefined; } })();
  return new CloudError(`${code ?? `HTTP ${status}`}${msg ? `: ${unxml(msg)}` : ''}`, code, status);
}

export class AwsClient {
  constructor(private readonly o: { fetch: CloudFetch; endpoint: AwsEndpoint; now: () => number; timeoutMs: number }) {}

  private async send(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<{ status: number; text: string }> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), this.o.timeoutMs);
    try {
      const r = await this.o.fetch(url, { ...init, signal: ac.signal });
      return { status: r.status, text: await r.text() };
    } catch (e) {
      throw new CloudError(ac.signal.aborted ? `no answer from ${new URL(url).host} in ${this.o.timeoutMs / 1000} s` : `cannot reach ${new URL(url).host}: ${(e as Error).message}`);
    } finally { clearTimeout(t); }
  }

  /** STS AssumeRoleWithWebIdentity: unsigned, the token is the proof. */
  async assume(o: { roleArn: string; region: string; token: string; session: string; seconds: number }): Promise<{ creds: AwsCreds; arn: string }> {
    const ep = this.o.endpoint('sts', o.region);
    const body = new URLSearchParams({ Action: 'AssumeRoleWithWebIdentity', Version: '2011-06-15', RoleArn: o.roleArn, RoleSessionName: o.session, WebIdentityToken: o.token, DurationSeconds: String(o.seconds) }).toString();
    const r = await this.send(ep.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', accept: 'application/xml' }, body });
    if (r.status !== 200) throw awsError(r.status, r.text);
    const c = xmlTag(r.text, 'Credentials') ?? '';
    const creds = { accessKeyId: xmlTag(c, 'AccessKeyId') ?? '', secretAccessKey: xmlTag(c, 'SecretAccessKey') ?? '', sessionToken: xmlTag(c, 'SessionToken') ?? '', expiration: Date.parse(xmlTag(c, 'Expiration') ?? '') };
    if (!creds.accessKeyId || !creds.secretAccessKey || !Number.isFinite(creds.expiration)) throw new CloudError('STS answered without credentials');
    return { creds, arn: xmlTag(xmlTag(r.text, 'AssumedRoleUser') ?? '', 'Arn') ?? '' };
  }

  /** A query-protocol call (STS, IAM, EC2, RDS): form body, signed, XML back. */
  async query(service: 'sts' | 'iam' | 'ec2' | 'rds', region: string, creds: AwsCreds, params: Record<string, string>): Promise<string> {
    const ep = this.o.endpoint(service, region);
    const body = new URLSearchParams(params).toString();
    const base = { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' };
    const headers = signV4({ method: 'POST', url: ep.url, headers: base, body, region: ep.region, service, creds, now: this.o.now() });
    const r = await this.send(ep.url, { method: 'POST', headers, body });
    if (r.status !== 200) throw awsError(r.status, r.text);
    return r.text;
  }

  /** A JSON call: REST (EKS, a GET) or JSON-RPC with a target (Cost Explorer). */
  async json(service: 'eks' | 'ce', region: string, creds: AwsCreds, o: { method: 'GET' | 'POST'; path: string; target?: string; body?: unknown }): Promise<Record<string, unknown>> {
    const ep = this.o.endpoint(service, region);
    const url = new URL(o.path.replace(/^\//, ''), ep.url).toString();
    const body = o.body === undefined ? '' : JSON.stringify(o.body);
    const base: Record<string, string> = o.target ? { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': o.target } : { accept: 'application/json' };
    const headers = signV4({ method: o.method, url, headers: base, body, region: ep.region, service, creds, now: this.o.now() });
    const r = await this.send(url, { method: o.method, headers, ...(o.method === 'POST' ? { body } : {}) });
    if (r.status !== 200) throw awsError(r.status, r.text);
    try { return JSON.parse(r.text) as Record<string, unknown>; } catch { throw new CloudError(`${service}: not JSON`); }
  }
}

export class GcpClient {
  constructor(private readonly o: { fetch: CloudFetch; endpoint: GcpEndpoint; timeoutMs: number }) {}

  async call(url: string, init: { method: 'GET' | 'POST'; token?: string; body?: unknown; form?: Record<string, string> }): Promise<Record<string, unknown>> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), this.o.timeoutMs);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    let body: string | undefined;
    if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); } else if (init.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.body); }
    let status: number, text: string;
    try {
      const r = await this.o.fetch(url, { method: init.method, headers, ...(body !== undefined ? { body } : {}), signal: ac.signal });
      status = r.status; text = await r.text();
    } catch (e) {
      throw new CloudError(ac.signal.aborted ? `no answer from ${new URL(url).host} in ${this.o.timeoutMs / 1000} s` : `cannot reach ${new URL(url).host}: ${(e as Error).message}`);
    } finally { clearTimeout(t); }
    let j: Record<string, unknown> = {};
    try { j = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* below */ }
    if (status !== 200) {
      const err = j.error as { message?: string; status?: string; details?: { reason?: string }[] } | string | undefined;
      const reason = typeof err === 'object' ? err?.details?.find((d) => d.reason)?.reason ?? err?.status : (j.error as string | undefined);
      const msg = typeof err === 'object' ? err?.message : (j.error_description as string | undefined);
      throw new CloudError(`${reason ?? `HTTP ${status}`}${msg ? `: ${msg}` : ''}`, reason, status);
    }
    return j;
  }

  /** STS token exchange: dop's JWT for a federated access token of the pool. */
  async exchange(o: { providerName: string; token: string }): Promise<{ token: string; expiration: number }> {
    const j = await this.call(`${this.o.endpoint('sts')}/v1/token`, { method: 'POST', form: {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', audience: o.providerName, scope: 'https://www.googleapis.com/auth/cloud-platform',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token', subject_token: o.token, subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    } });
    const token = typeof j.access_token === 'string' ? j.access_token : '';
    if (!token) throw new CloudError('STS answered without a token');
    return { token, expiration: Date.now() + Number(j.expires_in ?? 3600) * 1000 };
  }

  /** The federated identity becomes the service account for a while (roles/iam.workloadIdentityUser). */
  async impersonate(o: { federated: string; serviceAccount: string; seconds: number }): Promise<{ token: string; expiration: number }> {
    const j = await this.call(`${this.o.endpoint('iamcredentials')}/v1/projects/-/serviceAccounts/${encodeURIComponent(o.serviceAccount)}:generateAccessToken`, {
      method: 'POST', token: o.federated, body: { scope: ['https://www.googleapis.com/auth/cloud-platform'], lifetime: `${o.seconds}s` },
    });
    const token = typeof j.accessToken === 'string' ? j.accessToken : '';
    if (!token) throw new CloudError('generateAccessToken answered without a token');
    return { token, expiration: Date.parse(String(j.expireTime ?? '')) || Date.now() + o.seconds * 1000 };
  }
}

// ---------------------------------------------------------------- the service
export interface CheckStep { step: 'token' | 'exchange' | 'identity' | 'writes'; ok: boolean; detail: string }
export interface CheckResult {
  account: string; provider: 'aws' | 'gcp'; at: number; by: string; ok: boolean;
  /** yes: the probe proved writes are denied; no: some write is allowed; unknown: the probe could not tell. */
  readOnly: 'yes' | 'no' | 'unknown';
  identity: string | null;
  how: string | null;
  denied: string[]; allowed: string[];
  steps: CheckStep[];
  /** Until when the cached credentials of this check live (memory only). */
  validUntil: number | null;
  error: string | null;
}
export interface AwsInventory {
  provider: 'aws'; account: string; aliases: string[];
  regions: { region: string; ec2: number; ec2Running: number; eks: number; rds: number; error?: string }[];
  regionsInUse: string[]; totals: { ec2: number; ec2Running: number; eks: number; rds: number };
  cost: { amount: number; unit: string; from: string; to: string; at: number } | { skipped: string } | null;
  notes: string[];
}
export interface GcpInventory {
  provider: 'gcp'; projectNumber: string; projectId: string | null; displayName: string | null; state: string | null;
  services: number | null; servicesSample: string[];
  gke: { name: string; location: string; status: string; nodes: number }[] | null;
  instances: { total: number; running: number } | null;
  notes: string[];
}
export type Inventory = AwsInventory | GcpInventory;
export interface CloudAccountView {
  name: string; provider: 'aws' | 'gcp'; title: string; environment: string | null; mode: 'read-only'; enabled: boolean;
  /** The account id, or the project id (number when the id is not known). */
  target: string; subject: string; audience: string;
  role: string | null; serviceAccount: string | null; region: string | null;
  pollEvery: string; poller: string;
  check: CheckResult | null;
  inventory: (Inventory & { at: number }) | null;
  readError: { at: number; error: string } | null;
}

export interface CloudServiceOptions {
  workspace: string;
  catalogue: () => Catalogue;
  /** dop's issuer, when the keys are mounted; without it nothing is minted and every account says why. */
  issuer?: OidcIssuer;
  store?: Pick<StateStore, 'audit'>;
  pollers?: Pollers;
  fetch?: CloudFetch;
  aws?: AwsEndpoint;
  gcp?: GcpEndpoint;
  now?: () => number;
  timeoutMs?: number;
  log?: (s: string) => void;
}

const durMs = (d: string | undefined, dflt: number) => { const m = /^(\d+)(m|h)$/.exec(d ?? ''); return m ? Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000) : dflt; };
const DEFAULT_FETCH: CloudFetch = (url, init) => fetch(url, init);
/** Credentials are taken again this long before they end. */
const REFRESH_MS = 2 * 60_000;

type Cred = { kind: 'aws'; creds: AwsCreds; arn: string } | { kind: 'gcp'; token: string; expiration: number; via: 'federated' | 'service-account' };

export class CloudService {
  /** Short-lived credentials: memory only, by account and the hash of its settings. */
  private readonly cache = new Map<string, { key: string; cred: Cred; until: number }>();
  private readonly checks = new Map<string, CheckResult>();
  private readonly inv = new Map<string, Inventory & { at: number }>();
  private readonly readErr = new Map<string, { at: number; error: string }>();
  private readonly nextAt = new Map<string, number>();
  private readonly costAt = new Map<string, number>();
  private readonly redact: Redactor = makeRedactor();
  private readonly aws: AwsClient;
  private readonly gcp: GcpClient;
  private readonly now: () => number;

  constructor(private readonly o: CloudServiceOptions) {
    this.now = o.now ?? Date.now;
    const timeoutMs = o.timeoutMs ?? 15_000;
    this.aws = new AwsClient({ fetch: o.fetch ?? DEFAULT_FETCH, endpoint: o.aws ?? awsEndpoint, now: this.now, timeoutMs });
    this.gcp = new GcpClient({ fetch: o.fetch ?? DEFAULT_FETCH, endpoint: o.gcp ?? gcpEndpoint, timeoutMs });
  }

  get issuer(): OidcIssuer | undefined { return this.o.issuer; }

  /** The cloud accounts of this profile (its own only: the token names the profile). */
  entries(): { name: string; spec: CloudAccount['spec'] }[] {
    return this.o.catalogue().ofKind('CloudAccount').filter((e) => e.resource && e.workspace === this.o.workspace).map((e) => ({ name: e.name, spec: (e.resource as CloudAccount).spec }));
  }
  private entry(name: string) {
    const e = this.entries().find((x) => x.name === name);
    if (!e) throw new CloudError(`no cloud account ${name} in this profile`, 'NotFound', 404);
    return e;
  }

  list(): CloudAccountView[] {
    return this.entries().map(({ name, spec }) => ({
      name, provider: spec.provider, title: spec.title ?? name, environment: spec.environment ?? null, mode: 'read-only', enabled: spec.enabled !== false,
      target: spec.provider === 'aws' ? spec.aws!.accountId : spec.gcp!.projectId ?? spec.gcp!.projectNumber,
      subject: subjectOf(this.o.workspace, name), audience: audienceOf(spec),
      role: spec.aws?.roleArn ?? null, serviceAccount: spec.gcp?.serviceAccount ?? null, region: spec.aws?.region ?? null,
      pollEvery: spec.pollEvery ?? '15m', poller: `cloud:${name}`,
      check: this.checks.get(name) ?? null, inventory: this.inv.get(name) ?? null, readError: this.readErr.get(name) ?? null,
    }));
  }

  /** Why nothing can be minted, or null. */
  whyOff(spec?: CloudAccount['spec']): string | null {
    if (!this.o.issuer) return 'the OIDC issuer has no signing key here (DOP_OIDC_ISSUER and DOP_OIDC_KEYS)';
    if (spec && spec.enabled === false) return 'switched off';
    return null;
  }

  private specKey(name: string, spec: CloudAccount['spec']) { return `${name}\n${JSON.stringify({ p: spec.provider, a: spec.aws ? { r: spec.aws.roleArn, g: spec.aws.region, s: spec.aws.sessionSeconds } : null, g: spec.gcp ?? null })}`; }

  /** The token dop signs for one account (never kept, never shown). */
  private mint(name: string, spec: CloudAccount['spec']): string {
    const why = this.whyOff(spec);
    if (why) throw new CloudError(why, 'Off');
    const t = this.o.issuer!.mint({ sub: subjectOf(this.o.workspace, name), aud: audienceOf(spec) });
    this.redact.add(t);
    return t;
  }

  /** Credentials for one account: from memory while they live, else a new exchange. */
  private async creds(name: string, spec: CloudAccount['spec'], fresh = false): Promise<Cred> {
    const key = this.specKey(name, spec);
    const had = this.cache.get(name);
    if (!fresh && had && had.key === key && had.until - REFRESH_MS > this.now()) return had.cred;
    this.cache.delete(name);
    const token = this.mint(name, spec);
    let cred: Cred, until: number;
    if (spec.provider === 'aws') {
      const a = spec.aws!;
      // the session name shows in CloudTrail next to the role: which dop account it was
      const session = `dop-${this.o.workspace}-${name}`.slice(0, 64);
      const r = await this.aws.assume({ roleArn: a.roleArn, region: a.region, token, session, seconds: a.sessionSeconds ?? 900 });
      this.redact.add(r.creds.accessKeyId, r.creds.secretAccessKey, r.creds.sessionToken);
      cred = { kind: 'aws', creds: r.creds, arn: r.arn }; until = r.creds.expiration;
    } else {
      const g = spec.gcp!;
      const fed = await this.gcp.exchange({ providerName: gcpProviderName(g), token });
      this.redact.add(fed.token);
      if (g.serviceAccount) {
        const sa = await this.gcp.impersonate({ federated: fed.token, serviceAccount: g.serviceAccount, seconds: g.tokenSeconds ?? 900 });
        this.redact.add(sa.token);
        cred = { kind: 'gcp', token: sa.token, expiration: sa.expiration, via: 'service-account' }; until = sa.expiration;
      } else { cred = { kind: 'gcp', token: fed.token, expiration: fed.expiration, via: 'federated' }; until = fed.expiration; }
    }
    this.cache.set(name, { key, cred, until });
    return cred;
  }

  /** Forget the credentials of an account (or all): the next call exchanges a new token. */
  forget(name?: string): void { if (name) this.cache.delete(name); else this.cache.clear(); }
  /** For tests: whether credentials of this account are in memory now (never their values). */
  cached(name: string): boolean { const c = this.cache.get(name); return !!c && c.until > this.now(); }

  private clean(e: unknown): string { return this.redact((e as Error)?.message ?? String(e)).replace(/\s+/g, ' ').slice(0, 400); }

  /** Check access: the exchange, who dop is there, and a probe that writes are denied. Nothing is written in the cloud. */
  async check(name: string, by: string): Promise<CheckResult> {
    const { spec } = this.entry(name);
    const r: CheckResult = { account: name, provider: spec.provider, at: this.now(), by, ok: false, readOnly: 'unknown', identity: null, how: null, denied: [], allowed: [], steps: [], validUntil: null, error: null };
    const step = (s: CheckStep['step'], ok: boolean, detail: string) => { r.steps.push({ step: s, ok, detail: this.redact(detail) }); };
    try {
      const why = this.whyOff(spec);
      if (why) { step('token', false, why); throw new CloudError(why); }
      step('token', true, `signed as ${subjectOf(this.o.workspace, name)} for ${audienceOf(spec)}, valid 5 minutes, key ${this.o.issuer!.info().keys.find((k) => k.role === 'current')!.kid.slice(0, 12)}…`);
      let cred: Cred;
      try { cred = await this.creds(name, spec, true); } catch (e) { step('exchange', false, this.clean(e)); throw e; }
      r.validUntil = cred.kind === 'aws' ? cred.creds.expiration : cred.expiration;
      if (cred.kind === 'aws') {
        step('exchange', true, `AssumeRoleWithWebIdentity: credentials until ${new Date(r.validUntil).toISOString().slice(11, 16)} UTC, in memory only`);
        try {
          const x = await this.aws.query('sts', spec.aws!.region, cred.creds, { Action: 'GetCallerIdentity', Version: '2011-06-15' });
          r.identity = xmlTag(x, 'Arn') ?? cred.arn;
          const acct = xmlTag(x, 'Account');
          step('identity', true, `sts:GetCallerIdentity: ${r.identity}`);
          if (acct && acct !== spec.aws!.accountId) { step('identity', false, `the role is in account ${acct}, not ${spec.aws!.accountId}`); throw new CloudError('wrong account'); }
        } catch (e) { if (!r.steps.some((s) => s.step === 'identity')) step('identity', false, this.clean(e)); throw e; }
        await this.awsWriteProbe(spec, cred.creds, r);
      } else {
        step('exchange', true, `STS token exchange${cred.via === 'service-account' ? ` and impersonation of ${spec.gcp!.serviceAccount}` : ' (federated identity, no service account)'}: token until ${new Date(r.validUntil).toISOString().slice(11, 16)} UTC, in memory only`);
        const g = spec.gcp!;
        try {
          const p = await this.gcp.call(`${this.o.gcp?.('cloudresourcemanager') ?? gcpEndpoint('cloudresourcemanager')}/v3/projects/${g.projectNumber}`, { method: 'GET', token: cred.token });
          r.identity = cred.via === 'service-account' ? g.serviceAccount! : gcpPrincipal(g, subjectOf(this.o.workspace, name));
          step('identity', true, `projects.get: ${String(p.projectId ?? g.projectNumber)} (${String(p.displayName ?? '')}) as ${r.identity}`);
        } catch (e) { step('identity', false, this.clean(e)); throw e; }
        const all = [...GCP_READ_PERMISSIONS, ...GCP_WRITE_PERMISSIONS];
        try {
          const t = await this.gcp.call(`${this.o.gcp?.('cloudresourcemanager') ?? gcpEndpoint('cloudresourcemanager')}/v3/projects/${g.projectNumber}:testIamPermissions`, { method: 'POST', token: cred.token, body: { permissions: all } });
          const granted = new Set(Array.isArray(t.permissions) ? (t.permissions as string[]) : []);
          r.how = 'testIamPermissions';
          r.allowed = GCP_WRITE_PERMISSIONS.filter((p) => granted.has(p));
          r.denied = GCP_WRITE_PERMISSIONS.filter((p) => !granted.has(p));
          r.readOnly = r.allowed.length ? 'no' : 'yes';
          const reads = GCP_READ_PERMISSIONS.filter((p) => granted.has(p));
          step('writes', r.readOnly === 'yes', r.readOnly === 'yes' ? `testIamPermissions: all ${r.denied.length} write permissions denied; reads granted: ${reads.join(', ') || 'none'}` : `testIamPermissions: writes allowed: ${r.allowed.join(', ')}`);
        } catch (e) { step('writes', false, `testIamPermissions failed: ${this.clean(e)}`); }
      }
      r.ok = r.steps.every((s) => s.ok) && r.readOnly === 'yes';
    } catch (e) {
      r.error = this.clean(e);
    }
    this.checks.set(name, r);
    this.o.store?.audit({ actor: by, kind: 'cloud.check', data: { account: name, provider: spec.provider, ok: r.ok, readOnly: r.readOnly, ...(r.identity ? { identity: r.identity } : {}), ...(r.error ? { error: r.error } : {}) } });
    return r;
  }

  private async awsWriteProbe(spec: CloudAccount['spec'], creds: AwsCreds, r: CheckResult): Promise<void> {
    const a = spec.aws!;
    // 1: ask IAM what the role's policies decide for write actions (the template allows this one call on the role)
    try {
      const params: Record<string, string> = { Action: 'SimulatePrincipalPolicy', Version: '2010-05-08', PolicySourceArn: a.roleArn };
      AWS_WRITE_ACTIONS.forEach((x, i) => { params[`ActionNames.member.${i + 1}`] = x; });
      const x = await this.aws.query('iam', a.region, creds, params);
      const results = xmlAll(x, 'member').filter((m) => m.includes('<EvalActionName>'));
      for (const m of results) {
        const act = xmlTag(m, 'EvalActionName') ?? '';
        const dec = xmlTag(m, 'EvalDecision') ?? '';
        (dec === 'allowed' ? r.allowed : r.denied).push(act);
      }
      if (results.length) {
        r.how = 'iam:SimulatePrincipalPolicy';
        r.readOnly = r.allowed.length ? 'no' : 'yes';
        r.steps.push({ step: 'writes', ok: r.readOnly === 'yes', detail: r.readOnly === 'yes' ? `iam:SimulatePrincipalPolicy: all ${r.denied.length} write actions denied (${r.denied.slice(0, 3).join(', ')}, …)` : `iam:SimulatePrincipalPolicy: writes allowed: ${r.allowed.join(', ')}` });
        return;
      }
    } catch { /* not allowed to simulate: the dry run below */ }
    // 2: an EC2 DryRun of a write: AWS checks the permission and changes nothing
    try {
      await this.aws.query('ec2', a.region, creds, { Action: 'TerminateInstances', Version: '2016-11-15', DryRun: 'true', 'InstanceId.1': 'i-00000000000000000' });
      r.readOnly = 'no'; r.allowed.push('ec2:TerminateInstances');
    } catch (e) {
      const code = (e as CloudError).code;
      if (code === 'DryRunOperation') { r.readOnly = 'no'; r.allowed.push('ec2:TerminateInstances'); } else if (code === 'UnauthorizedOperation' || code === 'AccessDenied' || code === 'AccessDeniedException') { r.readOnly = 'yes'; r.denied.push('ec2:TerminateInstances'); }
    }
    r.how = 'ec2 DryRun';
    r.steps.push({ step: 'writes', ok: r.readOnly === 'yes', detail: r.readOnly === 'yes' ? 'ec2:TerminateInstances with DryRun: denied (UnauthorizedOperation); nothing was changed' : r.readOnly === 'no' ? 'ec2:TerminateInstances with DryRun: would be ALLOWED; this role can write' : 'the write probe could not tell (no simulate permission, the dry run gave no answer)' });
  }

  /** The small read set of one account (the `cloud` poller, and "Read now"). */
  async read(name: string): Promise<Inventory & { at: number }> {
    const { spec } = this.entry(name);
    const t0 = this.now();
    try {
      const cred = await this.creds(name, spec);
      const inv = cred.kind === 'aws' ? await this.readAws(name, spec, cred.creds) : await this.readGcp(spec, cred.token);
      const out = { ...inv, at: this.now() };
      this.inv.set(name, out);
      this.readErr.delete(name);
      const n = out.provider === 'aws' ? out.totals.ec2 + out.totals.eks + out.totals.rds : (out.instances?.total ?? 0) + (out.gke?.length ?? 0) + (out.services ?? 0);
      this.o.pollers?.report(`cloud:${name}`, { ok: true, read: n, byCode: n, byModel: 0, ms: this.now() - t0 });
      return out;
    } catch (e) {
      const error = this.clean(e);
      // a refused exchange is not retried with the same credentials
      if ((e as CloudError).status === 401 || (e as CloudError).status === 403) this.cache.delete(name);
      this.readErr.set(name, { at: this.now(), error });
      this.o.pollers?.report(`cloud:${name}`, { ok: false, error, ms: this.now() - t0 });
      throw new CloudError(error);
    }
  }

  private async readAws(name: string, spec: CloudAccount['spec'], creds: AwsCreds): Promise<AwsInventory> {
    const a = spec.aws!;
    const notes: string[] = [];
    const soft = async <T>(what: string, f: () => Promise<T>, dflt: T): Promise<T> => { try { return await f(); } catch (e) { notes.push(`${what}: ${this.clean(e)}`); return dflt; } };
    const aliases = await soft('iam:ListAccountAliases', async () => xmlAll(xmlTag(await this.aws.query('iam', a.region, creds, { Action: 'ListAccountAliases', Version: '2010-05-08' }), 'AccountAliases') ?? '', 'member'), [] as string[]);
    const regions: AwsInventory['regions'] = [];
    for (const region of (a.regions?.length ? a.regions : [a.region]).slice(0, 20)) {
      const row: AwsInventory['regions'][number] = { region, ec2: 0, ec2Running: 0, eks: 0, rds: 0 };
      const errs: string[] = [];
      try {
        let next: string | undefined;
        for (let page = 0; page < 5; page++) {
          const x = await this.aws.query('ec2', region, creds, { Action: 'DescribeInstances', Version: '2016-11-15', MaxResults: '1000', ...(next ? { NextToken: next } : {}) });
          row.ec2 += xmlAll(x, 'instanceId').length;
          row.ec2Running += xmlAll(x, 'instanceState').filter((s) => xmlTag(s, 'name') === 'running').length;
          next = xmlTag(x.replace(/<reservationSet>[\s\S]*<\/reservationSet>/, ''), 'nextToken');
          if (!next) break;
        }
      } catch (e) { errs.push(`ec2 ${this.clean(e)}`); }
      try { const j = await this.aws.json('eks', region, creds, { method: 'GET', path: '/clusters?maxResults=100' }); row.eks = Array.isArray(j.clusters) ? j.clusters.length : 0; } catch (e) { errs.push(`eks ${this.clean(e)}`); }
      try { row.rds = xmlAll(await this.aws.query('rds', region, creds, { Action: 'DescribeDBInstances', Version: '2014-10-31', MaxRecords: '100' }), 'DBInstanceIdentifier').length; } catch (e) { errs.push(`rds ${this.clean(e)}`); }
      if (errs.length) row.error = errs.join('; ').slice(0, 300);
      regions.push(row);
    }
    const totals = regions.reduce((t, x) => ({ ec2: t.ec2 + x.ec2, ec2Running: t.ec2Running + x.ec2Running, eks: t.eks + x.eks, rds: t.rds + x.rds }), { ec2: 0, ec2Running: 0, eks: 0, rds: 0 });
    let cost: AwsInventory['cost'] = a.costExplorer ? null : { skipped: 'off (Cost Explorer charges USD 0.01 a call)' };
    if (a.costExplorer) {
      const last = this.costAt.get(name) ?? 0;
      const had = this.inv.get(name);
      if (this.now() - last < 24 * 3_600_000 && had?.provider === 'aws' && had.cost && 'amount' in had.cost) cost = had.cost;
      else {
        const d = new Date(this.now());
        const from = `${d.toISOString().slice(0, 8)}01`;
        const to = d.toISOString().slice(0, 10);
        if (from === to) cost = { skipped: 'the first day of the month: nothing to sum yet' };
        else {
          try {
            const j = await this.aws.json('ce', 'us-east-1', creds, { method: 'POST', path: '/', target: 'AWSInsightsIndexService.GetCostAndUsage', body: { TimePeriod: { Start: from, End: to }, Granularity: 'MONTHLY', Metrics: ['UnblendedCost'] } });
            const tot = ((j.ResultsByTime as { Total?: { UnblendedCost?: { Amount?: string; Unit?: string } } }[] | undefined)?.[0]?.Total?.UnblendedCost) ?? {};
            cost = { amount: Number(tot.Amount ?? 0), unit: tot.Unit ?? 'USD', from, to, at: this.now() };
            this.costAt.set(name, this.now());
          } catch (e) { cost = { skipped: `not permitted or failed: ${this.clean(e)}` }; this.costAt.set(name, this.now()); }
        }
      }
    }
    return { provider: 'aws', account: a.accountId, aliases, regions, regionsInUse: regions.filter((x) => x.ec2 + x.eks + x.rds > 0).map((x) => x.region), totals, cost, notes };
  }

  private async readGcp(spec: CloudAccount['spec'], token: string): Promise<GcpInventory> {
    const g = spec.gcp!;
    const ep = (s: Parameters<GcpEndpoint>[0]) => this.o.gcp?.(s) ?? gcpEndpoint(s);
    const notes: string[] = [];
    const p = await this.gcp.call(`${ep('cloudresourcemanager')}/v3/projects/${g.projectNumber}`, { method: 'GET', token });
    const projectId = typeof p.projectId === 'string' ? p.projectId : g.projectId ?? null;
    const id = projectId ?? g.projectNumber;
    let services: string[] | null = null;
    try {
      services = [];
      let next = '';
      for (let page = 0; page < 5; page++) {
        const j = await this.gcp.call(`${ep('serviceusage')}/v1/projects/${g.projectNumber}/services?filter=state:ENABLED&pageSize=200${next ? `&pageToken=${encodeURIComponent(next)}` : ''}`, { method: 'GET', token });
        for (const s of (j.services ?? []) as { config?: { name?: string } ; name?: string }[]) services.push(s.config?.name ?? (s.name ?? '').split('/').pop() ?? '');
        next = typeof j.nextPageToken === 'string' ? j.nextPageToken : '';
        if (!next) break;
      }
    } catch (e) { notes.push(`services: ${this.clean(e)}`); services = null; }
    const on = (api: string) => services === null || services.includes(api);
    let gke: GcpInventory['gke'] = null;
    if (on('container.googleapis.com')) {
      try {
        const j = await this.gcp.call(`${ep('container')}/v1/projects/${id}/locations/-/clusters`, { method: 'GET', token });
        gke = ((j.clusters ?? []) as { name?: string; location?: string; status?: string; currentNodeCount?: number }[]).map((c) => ({ name: c.name ?? '?', location: c.location ?? '?', status: c.status ?? '?', nodes: Number(c.currentNodeCount ?? 0) }));
      } catch (e) { notes.push(`GKE: ${this.clean(e)}`); }
    } else notes.push('GKE: the Kubernetes Engine API is not enabled');
    let instances: GcpInventory['instances'] = null;
    if (on('compute.googleapis.com')) {
      try {
        instances = { total: 0, running: 0 };
        let next = '';
        for (let page = 0; page < 5; page++) {
          const j = await this.gcp.call(`${ep('compute')}/compute/v1/projects/${id}/aggregated/instances?maxResults=500&returnPartialSuccess=true${next ? `&pageToken=${encodeURIComponent(next)}` : ''}`, { method: 'GET', token });
          for (const z of Object.values((j.items ?? {}) as Record<string, { instances?: { status?: string }[] }>)) for (const i of z.instances ?? []) { instances.total++; if (i.status === 'RUNNING') instances.running++; }
          next = typeof j.nextPageToken === 'string' ? j.nextPageToken : '';
          if (!next) break;
        }
      } catch (e) { notes.push(`Compute: ${this.clean(e)}`); instances = null; }
    } else notes.push('Compute: the Compute Engine API is not enabled');
    return { provider: 'gcp', projectNumber: g.projectNumber, projectId, displayName: typeof p.displayName === 'string' ? p.displayName : null, state: typeof p.state === 'string' ? p.state : null,
      services: services ? services.length : null, servicesSample: (services ?? []).slice(0, 12), gke, instances, notes };
  }

  /** The Pollers page and Sources: one `cloud:<name>` component per account. */
  register(): void {
    this.o.pollers?.replaceGroup('cloud', this.entries().map(({ name, spec }) => ({
      id: `cloud:${name}`, name: `Cloud account ${name}`, service: spec.provider === 'aws' ? 'AWS APIs (STS, IAM, EC2, EKS, RDS)' : 'Google Cloud APIs (STS, Resource Manager, Service Usage, GKE, Compute)',
      kind: 'operator-read' as const, unit: 'resource', everyMs: durMs(spec.pollEvery, 15 * 60_000),
      link: { href: '#settings/cloud', label: `Cloud account ${name}` }, perRun: 'look' as const, perItem: 'object' as const,
      // Run now: due at once, and the poller's minute sleep ends
      runNow: () => { this.nextAt.delete(name); this.nudge?.(); },
      does: `Signs a five-minute token as ${subjectOf(this.o.workspace, name)}, trades it for read-only credentials of 15 minutes (kept in memory only) and counts what runs there: ${spec.provider === 'aws' ? 'account aliases, EC2 instances, EKS clusters and RDS databases per region' : 'the project, its enabled services, GKE clusters and Compute instances'}. Nothing is written in the cloud.`,
      saves: 'Code reads the cloud APIs and counts; no answer is summarised for a model.',
      calls: spec.provider === 'aws' ? [
        { method: 'POST', path: 'sts: AssumeRoleWithWebIdentity', note: 'when the credentials end, about every 15 minutes' },
        { method: 'POST', path: 'iam: ListAccountAliases', note: 'every read' },
        { method: 'POST', path: 'ec2: DescribeInstances', note: 'per region' }, { method: 'GET', path: '/clusters (eks)', note: 'per region' }, { method: 'POST', path: 'rds: DescribeDBInstances', note: 'per region' },
        ...(spec.aws?.costExplorer ? [{ method: 'POST', path: 'ce: GetCostAndUsage', note: 'once a day, USD 0.01' }] : []),
      ] : [
        { method: 'POST', path: 'sts.googleapis.com/v1/token', note: 'when the token ends' },
        ...(spec.gcp?.serviceAccount ? [{ method: 'POST', path: 'iamcredentials: generateAccessToken', note: 'when the token ends' }] : []),
        { method: 'GET', path: '/v3/projects/{number}', note: 'every read' }, { method: 'GET', path: '/v1/projects/{number}/services?filter=state:ENABLED', note: 'every read' },
        { method: 'GET', path: '/v1/projects/{id}/locations/-/clusters', note: 'every read' }, { method: 'GET', path: '/compute/v1/projects/{id}/aggregated/instances', note: 'every read' },
      ],
      state: () => {
        const now = this.entries().find((x) => x.name === name);
        if (!now) return { on: false, why: 'deleted' };
        const why = this.whyOff(now.spec);
        return why ? { on: false, why } : { on: true };
      },
    })));
  }

  /** One round of the poller: every account that is due. */
  async tick(): Promise<void> {
    this.register();
    const names = new Set<string>();
    for (const { name, spec } of this.entries()) {
      names.add(name);
      if (this.whyOff(spec)) continue;
      if ((this.nextAt.get(name) ?? 0) > this.now()) continue;
      this.nextAt.set(name, this.now() + durMs(spec.pollEvery, 15 * 60_000));
      try { await this.read(name); } catch (e) { this.o.log?.(`cloud ${name}: ${(e as Error).message}`); }
    }
    // a deleted account: its credentials and results leave memory
    for (const n of [...this.cache.keys(), ...this.inv.keys(), ...this.checks.keys()]) if (!names.has(n)) { this.cache.delete(n); this.inv.delete(n); this.checks.delete(n); this.readErr.delete(n); this.nextAt.delete(n); }
  }

  /** Ends the poller's sleep (Run now); unset while it reads. */
  private nudge?: () => void;

  /** The poller's loop: a look every minute for accounts that are due (at once after a Run now), until the signal ends. */
  async run(signal: AbortSignal, everyMs = 60_000): Promise<void> {
    while (!signal.aborted) {
      try { await this.tick(); } catch (e) { this.o.log?.(`cloud poller: ${this.clean(e)}`); }
      await new Promise<void>((r) => {
        const end = () => { clearTimeout(t); this.nudge = undefined; r(); };
        const t = setTimeout(end, everyMs);
        signal.addEventListener('abort', end, { once: true });
        this.nudge = end;
      });
    }
    this.cache.clear();
  }
}
