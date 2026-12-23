/**
 * Cloud identity, level 1 (SPEC §5.18): dop's own OIDC issuer (discovery, JWKS, claims, rotation with overlap), the
 * CloudAccount kind and its approval tier, the templates, SigV4 against AWS's published test vector, and the exchange
 * + Check access + read of AWS and Google Cloud against a local emulator of their STS and APIs over real HTTP. The
 * emulator checks dop's token the way the clouds do (signature by kid from the JWKS, iss, aud, sub, times). No real
 * cloud account is used. A run against moto (AWS emulator) is at the end, with DOP_MOTO_URL.
 */
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogue, parseResources, type Catalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  AWS_AUDIENCE, CloudService, OidcIssuer, IssuerError, Pollers, audienceOf, awsTrustPolicy, checkIssuerUrl, cloudAccountYaml, cloudTemplates, gcpProviderName, signV4, thumbprint, verifyJwt,
  type AwsEndpoint, type GcpEndpoint,
} from '../src/index.js';
import { configTier } from '../src/editor.js';
import { guardRealClouds } from './no-real-cloud.js';

// no test here reaches a real cloud: emulators only (moto with DOP_MOTO_URL)
const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const pem = (bits = 2048) => generateKeyPairSync('rsa', { modulusLength: bits }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const K1 = pem();
const K2 = pem();
const ISS = 'https://dop.example.com';

describe('the OIDC issuer', () => {
  it('publishes a discovery document and the public keys only', () => {
    const iss = new OidcIssuer(ISS, { current: K1 });
    const d = iss.discovery();
    expect(d.issuer).toBe(ISS);
    expect(d.jwks_uri).toBe(`${ISS}/.well-known/jwks.json`);
    expect(d.id_token_signing_alg_values_supported).toEqual(['RS256']);
    const j = iss.jwks();
    expect(j.keys).toHaveLength(1);
    expect(Object.keys(j.keys[0]!).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
    expect(JSON.stringify(j)).not.toMatch(/"d"|"p"|"q"|"dp"|"dq"|"qi"|PRIVATE/);
    expect(j.keys[0]!.kid).toBe(thumbprint(j.keys[0]!));
  });

  it('signs short tokens with exact claims that verify against the JWKS', () => {
    let now = Date.parse('2026-12-20T10:00:00Z');
    const iss = new OidcIssuer(ISS, { current: K1 }, () => now);
    const t = iss.mint({ sub: 'dop:hs:prod-aws', aud: AWS_AUDIENCE });
    const v = verifyJwt(t, iss.jwks(), { iss: ISS, aud: AWS_AUDIENCE, now });
    expect(v.header).toMatchObject({ alg: 'RS256', typ: 'JWT', kid: iss.jwks().keys[0]!.kid });
    expect(v.claims).toMatchObject({ iss: ISS, sub: 'dop:hs:prod-aws', aud: AWS_AUDIENCE });
    expect((v.claims.exp as number) - (v.claims.iat as number)).toBe(300);
    expect(v.claims.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect(() => verifyJwt(t, iss.jwks(), { iss: ISS, aud: 'other', now })).toThrow(/aud/);
    expect(() => verifyJwt(t, iss.jwks(), { iss: 'https://evil.example', aud: AWS_AUDIENCE, now })).toThrow(/iss/);
    now += 10 * 60_000;
    expect(() => verifyJwt(t, iss.jwks(), { iss: ISS, aud: AWS_AUDIENCE, now })).toThrow(/expired/);
    // a token changed by one character does not verify
    const [h, c, s] = t.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(c!, 'base64url').toString()), sub: 'dop:hs:other' })).toString('base64url')}.${s}`;
    expect(() => verifyJwt(forged, iss.jwks(), { iss: ISS, aud: AWS_AUDIENCE, now: now - 10 * 60_000 })).toThrow(/signature/);
  });

  it('refuses what it must not sign', () => {
    const iss = new OidcIssuer(ISS, { current: K1 });
    expect(() => iss.mint({ sub: 'someone-else', aud: AWS_AUDIENCE })).toThrow(/dop:<profile>:<account>/);
    expect(() => iss.mint({ sub: 'dop:hs:a', aud: AWS_AUDIENCE, ttlSec: 3600 })).toThrow(/ttl/);
    expect(() => iss.mint({ sub: 'dop:hs:a', aud: AWS_AUDIENCE, extra: { sub: 'x' } })).toThrow(/extra claim sub/);
    expect(() => new OidcIssuer(ISS, {})).toThrow(/current.pem/);
    expect(() => new OidcIssuer(ISS, { current: pem(1024) })).toThrow(/2048/);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => new OidcIssuer(ISS, { current: ec })).toThrow(/only RSA/);
    expect(() => new OidcIssuer(ISS, { current: K1, next: K1 })).toThrow(/same key/);
    expect(() => checkIssuerUrl('http://dop.example.com')).toThrow(/https/);
    expect(() => checkIssuerUrl('https://dop.example.com/?x=1')).toThrow(/query/);
    expect(checkIssuerUrl('https://dop.example.com/')).toBe('https://dop.example.com');
    expect(checkIssuerUrl('http://127.0.0.1:8080', { allowHttp: true })).toBe('http://127.0.0.1:8080');
    expect(() => new OidcIssuer(ISS, { current: K1 }).mint({ sub: 'dop:hs:a', aud: '' })).toThrow(IssuerError);
  });

  it('rotates with overlap: next is published before it signs, previous stays published after', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-oidc-'));
    writeFileSync(join(dir, 'current.pem'), K1);
    const before = OidcIssuer.fromDir(ISS, dir);
    const oldToken = before.mint({ sub: 'dop:hs:a', aud: AWS_AUDIENCE });
    const kid1 = before.jwks().keys[0]!.kid;
    // step 1: the new key is published, the old one still signs
    writeFileSync(join(dir, 'next.pem'), K2);
    const step1 = OidcIssuer.fromDir(ISS, dir);
    expect(step1.jwks().keys.map((k) => k.kid)).toHaveLength(2);
    expect(JSON.parse(Buffer.from(step1.mint({ sub: 'dop:hs:a', aud: AWS_AUDIENCE }).split('.')[0]!, 'base64url').toString()).kid).toBe(kid1);
    // step 2: the new key signs, the old one is previous: tokens of both verify against the same JWKS
    writeFileSync(join(dir, 'current.pem'), K2);
    writeFileSync(join(dir, 'previous.pem'), K1);
    writeFileSync(join(dir, 'next.pem'), '');
    const step2 = new OidcIssuer(ISS, { current: K2, previous: K1 });
    const newToken = step2.mint({ sub: 'dop:hs:a', aud: AWS_AUDIENCE });
    expect(JSON.parse(Buffer.from(newToken.split('.')[0]!, 'base64url').toString()).kid).not.toBe(kid1);
    expect(() => verifyJwt(oldToken, step2.jwks(), { iss: ISS, aud: AWS_AUDIENCE })).not.toThrow();
    expect(() => verifyJwt(newToken, step2.jwks(), { iss: ISS, aud: AWS_AUDIENCE })).not.toThrow();
    expect(step2.info().keys.map((k) => k.role)).toEqual(['current', 'previous']);
    // step 3: previous dropped: old tokens no longer verify
    const step3 = new OidcIssuer(ISS, { current: K2 });
    expect(() => verifyJwt(oldToken, step3.jwks(), { iss: ISS, aud: AWS_AUDIENCE })).toThrow(/kid/);
  });
});

describe('SigV4', () => {
  it('matches the get-vanilla vector of the AWS SigV4 test suite', () => {
    const h = signV4({ method: 'GET', url: 'https://example.amazonaws.com/', region: 'us-east-1', service: 'service', now: Date.parse('2015-08-30T12:36:00Z'),
      creds: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' } });
    expect(h.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  });
  it('matches the get-vanilla-query-order-key-case vector (sorted query)', () => {
    const h = signV4({ method: 'GET', url: 'https://example.amazonaws.com/?Param2=value2&Param1=value1', region: 'us-east-1', service: 'service', now: Date.parse('2015-08-30T12:36:00Z'),
      creds: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' } });
    expect(h.authorization).toContain('Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
  });
  it('signs the session token', () => {
    const h = signV4({ method: 'POST', url: 'https://sts.eu-central-1.amazonaws.com/', body: 'Action=GetCallerIdentity', region: 'eu-central-1', service: 'sts', now: Date.now(),
      creds: { accessKeyId: 'ASI\x41EXAMPLEEXAMPLE12', secretAccessKey: 'x'.repeat(40), sessionToken: 'tok' } });
    expect(h['x-amz-security-token']).toBe('tok');
    expect(h.authorization).toMatch(/SignedHeaders=host;x-amz-date;x-amz-security-token/);
  });
});

const KINDS = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: prod-aws, workspace: acme }
spec:
  provider: aws
  aws: { accountId: "111122223333", roleArn: "arn:aws:iam::111122223333:role/dop-read", region: eu-central-1, regions: [eu-central-1, us-east-1] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: prod-gcp, workspace: acme }
spec:
  provider: gcp
  gcp: { projectNumber: "123456789012", projectId: acme-prod, pool: dop-pool, provider: dop-oidc }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: gcp-sa, workspace: acme }
spec:
  provider: gcp
  gcp: { projectNumber: "123456789012", projectId: acme-prod, pool: dop-pool, provider: dop-oidc, serviceAccount: dop-read@acme-prod.iam.gserviceaccount.com }
`;
function catalogue(extra = ''): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cloud-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'agents/cloud.yaml'), KINDS + extra);
  return loadCatalogue(dir);
}

describe('the CloudAccount kind', () => {
  it('loads valid accounts and refuses wrong ones', () => {
    const cat = catalogue(`---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: wrong-acct, workspace: acme }
spec:
  provider: aws
  aws: { accountId: "111122223333", roleArn: "arn:aws:iam::999988887777:role/x", region: eu-central-1 }
  gcp: { projectNumber: "123456789012", pool: dop-pool, provider: dop-oidc }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: no-ws }
spec: { provider: gcp, pollEvery: 1m, gcp: { projectNumber: "123456789012", pool: dop-pool, provider: dop-oidc } }
`);
    expect(cat.find('CloudAccount', 'prod-aws', 'acme')?.status).toBe('Ready');
    expect(cat.find('CloudAccount', 'gcp-sa', 'acme')?.status).toBe('Ready');
    const bad = cat.entries.find((e) => e.name === 'wrong-acct')!;
    expect(bad.errors.join('\n')).toMatch(/role is in account 999988887777/);
    expect(bad.errors.join('\n')).toMatch(/spec.gcp: only for provider gcp/);
    const nows = cat.entries.find((e) => e.name === 'no-ws')!;
    expect(nows.errors.join('\n')).toMatch(/belongs to one profile/);
    expect(nows.errors.join('\n')).toMatch(/at least 5m/);
    // only the standard partition, never a key in the resource
    expect(parseResources(KINDS.replace('arn:aws:iam::111122223333', 'arn:aws-cn:iam::111122223333'), 'x')[0]!.status).toBe('Invalid');
    expect(parseResources(KINDS.replace('region: eu-central-1,', 'region: eu-central-1, secretAccessKey: abc,'), 'x')[0]!.status).toBe('Invalid');
  });

  it('connecting one is W1; who it signs in as is W1; the title, interval and regions are not', () => {
    const doc = (spec: Record<string, unknown>) => ({ kind: 'CloudAccount', metadata: { name: 'a', workspace: 'acme' }, spec });
    const aws = { provider: 'aws', aws: { accountId: '111122223333', roleArn: 'arn:aws:iam::111122223333:role/dop-read', region: 'eu-central-1' } };
    expect(configTier('CloudAccount', undefined, doc(aws))).toMatchObject({ tier: 'W1', why: [expect.stringMatching(/connects an AWS account/)] });
    expect(configTier('CloudAccount', doc(aws), doc({ ...aws, title: 'Prod', pollEvery: '30m', aws: { ...aws.aws, regions: ['us-east-1'] } })).tier).toBe('now');
    expect(configTier('CloudAccount', doc(aws), doc({ ...aws, enabled: false })).tier).toBe('now');
    expect(configTier('CloudAccount', doc({ ...aws, enabled: false }), doc(aws)).why).toEqual(['turns the cloud account on again']);
    expect(configTier('CloudAccount', doc(aws), doc({ ...aws, aws: { ...aws.aws, roleArn: 'arn:aws:iam::111122223333:role/admin' } })).why).toEqual(['changes which role, project or identity dop signs in as']);
    expect(configTier('CloudAccount', doc(aws), doc({ ...aws, aws: { ...aws.aws, costExplorer: true } })).why).toEqual([expect.stringMatching(/Cost Explorer/)]);
  });
});

describe('templates', () => {
  it('AWS: the trust policy is exact on aud and sub; Terraform, CLI and CloudFormation say the same', () => {
    const spec = { provider: 'aws' as const, aws: { accountId: '111122223333', roleArn: 'arn:aws:iam::111122223333:role/dop-read', region: 'eu-central-1' } };
    const t = cloudTemplates({ issuer: ISS, workspace: 'acme', name: 'prod-aws', spec });
    expect(t.subject).toBe('dop:acme:prod-aws');
    expect(t.audience).toBe(AWS_AUDIENCE);
    const trust = awsTrustPolicy({ issuer: ISS, workspace: 'acme', name: 'prod-aws', spec }, 'arn:aws:iam::111122223333:oidc-provider/dop.example.com');
    expect(trust).toMatchObject({ Statement: [{ Action: 'sts:AssumeRoleWithWebIdentity', Condition: { StringEquals: { 'dop.example.com:aud': AWS_AUDIENCE, 'dop.example.com:sub': 'dop:acme:prod-aws' } } }] });
    expect(JSON.stringify(trust)).not.toMatch(/StringLike|\*/);
    expect(t.files.map((f) => f.id)).toEqual(['terraform', 'cli', 'cloudformation']);
    for (const f of t.files) {
      expect(f.text).toContain('dop:acme:prod-aws');
      expect(f.text).toContain('ReadOnlyAccess');
      expect(f.text).toContain('SecurityAudit');
      expect(f.text).toContain('secretsmanager:GetSecretValue');
      expect(f.text).not.toMatch(/AdministratorAccess|PowerUser|access-key|create-access-key/i);
    }
    expect(t.files[0]!.text).toMatch(/variable = "dop.example.com:sub"\n\s+values\s+= \["dop:acme:prod-aws"\]/);
  });
  it('Google Cloud: the provider allows only this subject; direct access or one service account', () => {
    const g = { projectNumber: '123456789012', projectId: 'acme-prod', pool: 'dop-pool', provider: 'dop-oidc' };
    const direct = cloudTemplates({ issuer: ISS, workspace: 'acme', name: 'prod-gcp', spec: { provider: 'gcp', gcp: g } });
    expect(direct.audience).toBe('https://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/dop-pool/providers/dop-oidc');
    for (const f of direct.files) {
      expect(f.text).toContain("assertion.sub == 'dop:acme:prod-gcp'");
      expect(f.text).toContain('principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/dop-pool/subject/dop:acme:prod-gcp');
      expect(f.text).toContain('roles/viewer');
      expect(f.text).not.toMatch(/roles\/(owner|editor)|keys create/);
    }
    const sa = cloudTemplates({ issuer: ISS, workspace: 'acme', name: 'prod-gcp', spec: { provider: 'gcp', gcp: { ...g, serviceAccount: 'dop-read@acme-prod.iam.gserviceaccount.com' } } });
    expect(sa.files[0]!.text).toContain('roles/iam.workloadIdentityUser');
    expect(sa.files[1]!.text).toContain('gcloud iam service-accounts add-iam-policy-binding dop-read@acme-prod.iam.gserviceaccount.com');
  });
  it('the YAML of the form is a valid resource', () => {
    const y = cloudAccountYaml({ workspace: 'acme', name: 'prod-aws', spec: { provider: 'aws', aws: { accountId: '011122223333', roleArn: 'arn:aws:iam::011122223333:role/dop-read', region: 'eu-central-1', costExplorer: true } } });
    const e = parseResources(y, 'x')[0]!;
    expect(e.errors).toEqual([]);
    expect((e.resource as { spec: { aws: { accountId: string } } }).spec.aws.accountId).toBe('011122223333');
  });
});

// ---------------------------------------------------------------- a local emulator of the clouds' STS and APIs
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const AKID = 'ASI\x41QEXAMPLEEXAMPLE1';
const SESSION = `FwoGZXIvYXdzE${'Q'.repeat(120)}`;
const GTOKEN = `ya29.federated-${'g'.repeat(40)}`;
const SATOKEN = `ya29.sa-${'s'.repeat(40)}`;
type Mode = { simulate: 'deny' | 'allow' | 'forbidden'; dryRun: 'Unauthorized' | 'DryRunOperation'; leak: boolean; gcpWrites: string[] };
const mode: Mode = { simulate: 'deny', dryRun: 'Unauthorized', leak: false, gcpWrites: [] };
const calls: { svc: string; action: string; auth?: string; at: number }[] = [];
let issuer: OidcIssuer;
let srv: http.Server;
let base = '';

function stsRefuses(token: string, aud: string, sub: RegExp): string | null {
  try {
    const v = verifyJwt(token, issuer.jwks(), { iss: ISS, aud });
    if (!sub.test(String(v.claims.sub))) return `sub ${String(v.claims.sub)} not allowed`;
    return null;
  } catch (e) { return (e as Error).message; }
}

beforeAll(async () => {
  issuer = new OidcIssuer(ISS, { current: K1 });
  srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url!, 'http://x');
      const [, cloud, svc] = u.pathname.split('/');
      const form = new URLSearchParams(body);
      const xml = (s: string, status = 200) => { res.writeHead(status, { 'Content-Type': 'text/xml' }); res.end(s); };
      const json = (o: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const err = (code: string, msg: string, status = 403) => xml(`<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${msg}</Message></Error></ErrorResponse>`, status);
      calls.push({ svc: `${cloud}/${svc}`, action: form.get('Action') ?? `${req.method} ${u.pathname}`, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), at: Date.now() });
      if (cloud === 'aws') {
        if (svc === 'sts' && form.get('Action') === 'AssumeRoleWithWebIdentity') {
          const why = stsRefuses(form.get('WebIdentityToken') ?? '', AWS_AUDIENCE, /^dop:acme:prod-aws$/);
          if (why) return err('InvalidIdentityToken', why, 400);
          if (form.get('RoleArn') !== 'arn:aws:iam::111122223333:role/dop-read') return err('AccessDenied', 'Not authorized to perform sts:AssumeRoleWithWebIdentity');
          const exp = new Date(Date.now() + Number(form.get('DurationSeconds')) * 1000).toISOString();
          return xml(`<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>${AKID}</AccessKeyId><SecretAccessKey>${SECRET}</SecretAccessKey><SessionToken>${SESSION}</SessionToken><Expiration>${exp}</Expiration></Credentials><AssumedRoleUser><Arn>arn:aws:sts::111122223333:assumed-role/dop-read/${form.get('RoleSessionName')}</Arn></AssumedRoleUser></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`);
        }
        // every other call must be signed with the credentials STS gave out
        const auth = req.headers.authorization ?? '';
        if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${AKID}/`) || req.headers['x-amz-security-token'] !== SESSION) return err('InvalidClientTokenId', 'The security token included in the request is invalid');
        if (mode.leak) return err('AccessDenied', `request with key ${AKID} secret ${SECRET} session ${SESSION} denied`);
        const a = form.get('Action');
        if (svc === 'sts' && a === 'GetCallerIdentity') return xml(`<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::111122223333:assumed-role/dop-read/dop-acme-prod-aws</Arn><UserId>AROA:dop</UserId><Account>111122223333</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`);
        if (svc === 'iam' && a === 'SimulatePrincipalPolicy') {
          if (mode.simulate === 'forbidden') return err('AccessDenied', 'not authorized to perform iam:SimulatePrincipalPolicy');
          const names = [...form.entries()].filter(([k]) => k.startsWith('ActionNames.member.')).map(([, v]) => v);
          return xml(`<SimulatePrincipalPolicyResponse><SimulatePrincipalPolicyResult><EvaluationResults>${names.map((n, i) => `<member><EvalActionName>${n}</EvalActionName><EvalResourceName>*</EvalResourceName><EvalDecision>${mode.simulate === 'allow' && i === 0 ? 'allowed' : 'implicitDeny'}</EvalDecision><MatchedStatements/></member>`).join('')}</EvaluationResults><IsTruncated>false</IsTruncated></SimulatePrincipalPolicyResult></SimulatePrincipalPolicyResponse>`);
        }
        if (svc === 'iam' && a === 'ListAccountAliases') return xml('<ListAccountAliasesResponse><ListAccountAliasesResult><AccountAliases><member>acme-prod</member></AccountAliases></ListAccountAliasesResult></ListAccountAliasesResponse>');
        if (svc === 'ec2' && a === 'TerminateInstances') return mode.dryRun === 'DryRunOperation' ? err('DryRunOperation', 'Request would have succeeded, but DryRun flag is set.', 412) : err('UnauthorizedOperation', 'You are not authorized to perform this operation.');
        if (svc === 'ec2' && a === 'DescribeInstances') {
          const region = /\/(\w+-\w+-\d)\/ec2\//.exec(auth)?.[1];
          const inst = region === 'eu-central-1' ? ['running', 'running', 'stopped'] : [];
          return xml(`<DescribeInstancesResponse><reservationSet>${inst.map((s, i) => `<item><instancesSet><item><instanceId>i-0${i}</instanceId><instanceState><code>16</code><name>${s}</name></instanceState></item></instancesSet></item>`).join('')}</reservationSet></DescribeInstancesResponse>`);
        }
        if (svc === 'eks') return json({ clusters: auth.includes('/us-east-1/') ? ['edge'] : ['main', 'batch'] });
        if (svc === 'rds' && a === 'DescribeDBInstances') return xml('<DescribeDBInstancesResponse><DescribeDBInstancesResult><DBInstances><DBInstance><DBInstanceIdentifier>orders</DBInstanceIdentifier></DBInstance></DBInstances></DescribeDBInstancesResult></DescribeDBInstancesResponse>');
        return err('InvalidAction', `unknown ${String(a)}`, 400);
      }
      // Google Cloud
      if (svc === 'sts' && u.pathname === '/gcp/sts/v1/token') {
        const want = 'https://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/dop-pool/providers/dop-oidc';
        if (form.get('audience') !== gcpProviderName({ projectNumber: '123456789012', pool: 'dop-pool', provider: 'dop-oidc' })) return json({ error: 'invalid_request', error_description: 'bad audience' }, 400);
        const why = stsRefuses(form.get('subject_token') ?? '', want, /^dop:acme:(prod-gcp|gcp-sa)$/);
        if (why) return json({ error: 'invalid_grant', error_description: why }, 400);
        return json({ access_token: GTOKEN, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', token_type: 'Bearer', expires_in: 3600 });
      }
      if (svc === 'iamcredentials') {
        if (req.headers.authorization !== `Bearer ${GTOKEN}`) return json({ error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }, 403);
        return json({ accessToken: SATOKEN, expireTime: new Date(Date.now() + 900_000).toISOString() });
      }
      if (req.headers.authorization !== `Bearer ${GTOKEN}` && req.headers.authorization !== `Bearer ${SATOKEN}`) return json({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }, 401);
      if (mode.leak) return json({ error: { code: 403, message: `token ${GTOKEN} / ${SATOKEN} has no access`, status: 'PERMISSION_DENIED' } }, 403);
      if (svc === 'cloudresourcemanager' && u.pathname.endsWith(':testIamPermissions')) {
        const asked = (JSON.parse(body) as { permissions: string[] }).permissions;
        return json({ permissions: asked.filter((p) => p.endsWith('.get') || p.endsWith('.list') || mode.gcpWrites.includes(p)) });
      }
      if (svc === 'cloudresourcemanager') return json({ name: 'projects/123456789012', projectId: 'acme-prod', displayName: 'Acme prod', state: 'ACTIVE' });
      if (svc === 'serviceusage') return json({ services: [{ config: { name: 'compute.googleapis.com' } }, { config: { name: 'container.googleapis.com' } }, { config: { name: 'storage.googleapis.com' } }] });
      if (svc === 'container') return json({ clusters: [{ name: 'main', location: 'europe-west1', status: 'RUNNING', currentNodeCount: 3 }] });
      if (svc === 'compute') return json({ items: { 'zones/europe-west1-b': { instances: [{ status: 'RUNNING' }, { status: 'TERMINATED' }] }, 'zones/us-central1-a': { warning: {} } } });
      json({ error: { code: 404, message: 'not found', status: 'NOT_FOUND' } }, 404);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => { srv.close(); });

const awsAt: AwsEndpoint = (service, region) => ({ url: `${base}/aws/${service}/`, region: service === 'iam' || service === 'ce' ? 'us-east-1' : region });
const gcpAt: GcpEndpoint = (service) => `${base}/gcp/${service}`;
function service(opts: { issuer?: OidcIssuer | null; extra?: string } = {}) {
  const store = new SqliteStateStore(':memory:');
  const pollers = new Pollers({ store });
  const logs: string[] = [];
  const cat = catalogue(opts.extra);
  const c = new CloudService({ workspace: 'acme', catalogue: () => cat, ...(opts.issuer === null ? {} : { issuer: opts.issuer ?? issuer }), store, pollers, aws: awsAt, gcp: gcpAt, log: (s) => logs.push(s) });
  return { c, store, pollers, logs };
}
const reset = () => { Object.assign(mode, { simulate: 'deny', dryRun: 'Unauthorized', leak: false, gcpWrites: [] }); calls.length = 0; };

describe('AWS through the emulator', () => {
  it('Check access: the token is accepted, the identity read, writes proven denied (simulate)', async () => {
    reset();
    const { c, store } = service();
    const r = await c.check('prod-aws', 'anna');
    expect(r.error).toBeNull();
    expect(r).toMatchObject({ ok: true, readOnly: 'yes', how: 'iam:SimulatePrincipalPolicy', identity: 'arn:aws:sts::111122223333:assumed-role/dop-read/dop-acme-prod-aws' });
    expect(r.steps.map((s) => [s.step, s.ok])).toEqual([['token', true], ['exchange', true], ['identity', true], ['writes', true]]);
    expect(r.denied).toContain('ec2:TerminateInstances');
    // the exchange is unsigned, everything after it is SigV4 with the session token
    expect(calls[0]).toMatchObject({ svc: 'aws/sts', action: 'AssumeRoleWithWebIdentity' });
    expect(calls[0]!.auth).toBeUndefined();
    expect(calls.slice(1).every((x) => x.auth?.startsWith('AWS4-HMAC-SHA256'))).toBe(true);
    expect(c.cached('prod-aws')).toBe(true);
    expect(store.auditOf(['cloud.check'])[0]).toMatchObject({ actor: 'anna', data: { account: 'prod-aws', ok: true, readOnly: 'yes' } });
  });

  it('falls back to an EC2 dry run; says so when a write would be allowed', async () => {
    reset();
    mode.simulate = 'forbidden';
    const { c } = service();
    expect(await c.check('prod-aws', 'anna')).toMatchObject({ ok: true, readOnly: 'yes', how: 'ec2 DryRun' });
    mode.dryRun = 'DryRunOperation';
    const bad = await c.check('prod-aws', 'anna');
    expect(bad).toMatchObject({ ok: false, readOnly: 'no', allowed: ['ec2:TerminateInstances'] });
    expect(bad.steps.at(-1)!.detail).toMatch(/would be ALLOWED/);
    mode.simulate = 'allow';
    expect(await c.check('prod-aws', 'anna')).toMatchObject({ ok: false, readOnly: 'no', how: 'iam:SimulatePrincipalPolicy' });
  });

  it('reads the small set, then reuses the credentials from memory', async () => {
    reset();
    const { c, pollers } = service();
    c.register();
    const inv = await c.read('prod-aws');
    expect(inv).toMatchObject({ provider: 'aws', account: '111122223333', aliases: ['acme-prod'], regionsInUse: ['eu-central-1', 'us-east-1'], totals: { ec2: 3, ec2Running: 2, eks: 3, rds: 2 }, cost: { skipped: expect.stringMatching(/off/) } });
    const sts = () => calls.filter((x) => x.action === 'AssumeRoleWithWebIdentity').length;
    expect(sts()).toBe(1);
    await c.read('prod-aws');
    expect(sts()).toBe(1);
    const row = pollers.view('24h').components.find((x) => x.id === 'cloud:prod-aws')!;
    expect(row).toMatchObject({ kind: 'operator-read', on: true, today: { runs: 2, errors: 0, read: 16, byModel: 0 } });
  });

  it('a token for another account or audience is refused by STS; nothing is cached', async () => {
    reset();
    const other = new OidcIssuer(ISS, { current: K2 });
    const { c } = service({ issuer: other });
    const r = await c.check('prod-aws', 'anna');
    expect(r).toMatchObject({ ok: false, readOnly: 'unknown' });
    expect(r.error).toMatch(/InvalidIdentityToken: kid .* not in the JWKS/);
    expect(c.cached('prod-aws')).toBe(false);
  });

  it('without an issuer nothing is minted and every account says why', async () => {
    reset();
    const { c, pollers } = service({ issuer: null });
    const r = await c.check('prod-aws', 'anna');
    expect(r.error).toMatch(/no signing key/);
    expect(calls).toHaveLength(0);
    await c.tick();
    expect(pollers.view('24h').components.find((x) => x.id === 'cloud:prod-aws')).toMatchObject({ on: false, why: expect.stringMatching(/DOP_OIDC_KEYS/) });
  });
});

describe('Google Cloud through the emulator', () => {
  it('direct federated access: exchange, project, testIamPermissions, the read set', async () => {
    reset();
    const { c } = service();
    const r = await c.check('prod-gcp', 'anna');
    expect(r).toMatchObject({ ok: true, readOnly: 'yes', how: 'testIamPermissions', identity: 'principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/dop-pool/subject/dop:acme:prod-gcp' });
    const inv = await c.read('prod-gcp');
    expect(inv).toMatchObject({ provider: 'gcp', projectId: 'acme-prod', displayName: 'Acme prod', services: 3, gke: [{ name: 'main', nodes: 3 }], instances: { total: 2, running: 1 } });
  });
  it('through a service account; a granted write permission is reported', async () => {
    reset();
    mode.gcpWrites = ['compute.instances.delete'];
    const { c } = service();
    const r = await c.check('gcp-sa', 'anna');
    expect(calls.map((x) => x.svc)).toContain('gcp/iamcredentials');
    expect(r).toMatchObject({ ok: false, readOnly: 'no', allowed: ['compute.instances.delete'], identity: 'dop-read@acme-prod.iam.gserviceaccount.com' });
  });
});

describe('no credential is ever shown, logged or stored', () => {
  it('errors that echo keys and tokens are redacted everywhere', async () => {
    reset();
    const { c, store, pollers, logs } = service();
    await c.check('prod-aws', 'anna'); // credentials in memory
    mode.leak = true;
    c.forget();
    const r1 = await c.check('prod-aws', 'anna');
    await c.read('prod-aws').catch(() => undefined);
    await c.check('gcp-sa', 'anna');
    await c.read('prod-gcp').catch(() => undefined);
    await c.tick();
    const everything = JSON.stringify({ r1, list: c.list(), audit: store.auditRows(), pollers: pollers.view('24h'), logs });
    for (const s of [SECRET, SESSION, AKID, GTOKEN, SATOKEN]) expect(everything).not.toContain(s);
    expect(everything).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\.eyJ/);
    expect(everything).toContain('[REDACTED');
  });
});

describe.runIf(!!process.env.DOP_MOTO_URL)('against moto (an AWS emulator)', () => {
  it('AssumeRoleWithWebIdentity, GetCallerIdentity and the read set work with real AWS wire formats', async () => {
    const moto = process.env.DOP_MOTO_URL!.replace(/\/$/, '');
    const store = new SqliteStateStore(':memory:');
    const cat = catalogue();
    const c = new CloudService({ workspace: 'acme', catalogue: () => cat, issuer, store, aws: (s, region) => ({ url: `${moto}/`, region: s === 'iam' || s === 'ce' ? 'us-east-1' : region }) });
    const r = await c.check('prod-aws', 'anna');
    expect(r.steps.slice(0, 3).map((s) => [s.step, s.ok])).toEqual([['token', true], ['exchange', true], ['identity', true]]);
    expect(r.identity).toMatch(/^arn:aws:sts::\d{12}:assumed-role\/dop-read\/dop-acme-prod-aws$/);
    // moto enforces no IAM: the probe must find that writes would be allowed, never claim read-only
    expect(r.readOnly).not.toBe('yes');
    const inv = await c.read('prod-aws');
    expect(inv).toMatchObject({ provider: 'aws', totals: { ec2: expect.any(Number), eks: expect.any(Number), rds: expect.any(Number) } });
    expect(audienceOf((cat.find('CloudAccount', 'prod-aws', 'acme')!.resource as { spec: never }).spec)).toBe(AWS_AUDIENCE);
  }, 60_000);
});
