/**
 * dop's OIDC issuer and the cloud API in a real serve (SPEC §5.18): the discovery document and the JWKS are public at the
 * root address (also with several profiles), carry public keys only, and are not served without keys; Settings →
 * Cloud accounts lists an account, makes the templates of the form, and proposing a new account is W1. No cloud is
 * reached (a guard fails the file on any call to *.amazonaws.com or *.googleapis.com): Check access fails at the
 * exchange and says so, redacted.
 */
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const ACCOUNT = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: CloudAccount\nmetadata: { name: prod-aws, workspace: acme }\nspec:\n  provider: aws\n  aws: { accountId: "111122223333", roleArn: "arn:aws:iam::111122223333:role/dop-read", region: eu-central-1 }\n';

async function world(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cloud-api-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'cloud.yaml'), ACCOUNT);
  const token = 'c'.repeat(40);
  const keys = join(dir, 'oidc');
  mkdirSync(keys);
  writeFileSync(join(keys, 'current.pem'), generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const vars = { DOP_CLOUD_POLLER: 'off', DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead', ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace('$KEYS', keys)])) };
  Object.assign(process.env, vars);
  const ac = new AbortController();
  let done!: Promise<number>;
  const errs: string[] = [];
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: (s) => errs.push(s) }, { signal: ac.signal, onListen: r, cloudFetch: offline }); });
  for (const k of Object.keys(vars)) delete process.env[k];
  const url = `http://127.0.0.1:${port}`;
  const H = { Authorization: `Bearer ${token}`, 'X-DOP': '1', 'Content-Type': 'application/json' };
  return { url, errs, H, stop: async () => { ac.abort(); await done; } };
}

describe('the OIDC issuer and the cloud API', () => {
  it('serves discovery and JWKS publicly, lists accounts, makes templates, proposes W1', async () => {
    const w = await world({ DOP_OIDC_ISSUER: 'https://dop.example.com', DOP_OIDC_KEYS: '$KEYS' });
    try {
      // public: no sign-in, at the root, the same under a profile's address is not the issuer
      const d = await fetch(`${w.url}/.well-known/openid-configuration`);
      expect(d.status).toBe(200);
      expect(d.headers.get('cache-control')).toBe('public, max-age=3600');
      const doc = await d.json() as Record<string, unknown>;
      expect(doc).toMatchObject({ issuer: 'https://dop.example.com', jwks_uri: 'https://dop.example.com/.well-known/jwks.json', id_token_signing_alg_values_supported: ['RS256'] });
      const j = await fetch(`${w.url}/.well-known/jwks.json`);
      expect(j.headers.get('content-type')).toBe('application/jwk-set+json');
      const jwks = await j.json() as { keys: Record<string, string>[] };
      expect(jwks.keys).toHaveLength(1);
      expect(Object.keys(jwks.keys[0]!).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
      expect((await fetch(`${w.url}/.well-known/jwks.json`, { method: 'POST' })).status).toBe(405);
      expect(w.errs.join('\n')).toMatch(/OIDC issuer https:\/\/dop.example.com: current /);

      // the API needs a sign-in
      expect((await fetch(`${w.url}/api/cloud`)).status).toBe(401);
      const cl = await (await fetch(`${w.url}/api/cloud`, { headers: w.H })).json() as any;
      expect(cl.issuer).toMatchObject({ issuer: 'https://dop.example.com', keys: [{ role: 'current', bits: 2048 }] });
      expect(cl.accounts).toEqual([expect.objectContaining({ name: 'prod-aws', provider: 'aws', subject: 'dop:acme:prod-aws', audience: 'sts.amazonaws.com', mode: 'read-only', check: null })]);

      const t = await fetch(`${w.url}/api/cloud/templates`, { method: 'POST', headers: w.H, body: JSON.stringify({ name: 'prod-gcp', spec: { provider: 'gcp', gcp: { projectNumber: '123456789012', projectId: 'acme-prod', pool: 'dop-pool', provider: 'dop-oidc' } } }) });
      expect(t.status).toBe(200);
      const tp = await t.json() as any;
      expect(tp).toMatchObject({ tier: 'W1', subject: 'dop:acme:prod-gcp', issuer: 'https://dop.example.com' });
      expect(tp.files.map((f: { id: string }) => f.id)).toEqual(['terraform', 'gcloud']);
      expect(tp.files[0].text).toContain('issuer_uri = "https://dop.example.com"');
      const bad = await fetch(`${w.url}/api/cloud/templates`, { method: 'POST', headers: w.H, body: JSON.stringify({ name: 'x1', spec: { provider: 'aws', aws: { accountId: '12' } } }) });
      expect(bad.status).toBe(422);

      const saved = await fetch(`${w.url}/api/config/save`, { method: 'POST', headers: w.H, body: JSON.stringify({ yaml: tp.yaml, why: 'connect gcp' }) });
      expect(saved.status).toBe(202);
      expect(await saved.json()).toMatchObject({ status: 'proposed' });

      // Check access reaches no cloud here: it fails at the exchange, and says so
      const c = await (await fetch(`${w.url}/api/cloud/accounts/prod-aws/check`, { method: 'POST', headers: w.H, body: '{}' })).json() as any;
      expect(c).toMatchObject({ ok: false, readOnly: 'unknown' });
      expect(c.steps[0]).toMatchObject({ step: 'token', ok: true });
      expect(c.steps[1]).toMatchObject({ step: 'exchange', ok: false, detail: expect.stringMatching(/offline in tests/) });
      expect(JSON.stringify(c)).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\.eyJ/);
      expect((await fetch(`${w.url}/api/cloud/accounts/nope/check`, { method: 'POST', headers: w.H, body: '{}' })).status).toBe(404);
    } finally { await w.stop(); }
  }, 60_000);

  it('without keys there is no issuer: the well-known addresses are 404 and accounts say why', async () => {
    const w = await world({});
    try {
      expect((await fetch(`${w.url}/.well-known/openid-configuration`)).status).toBe(404);
      expect((await fetch(`${w.url}/.well-known/jwks.json`)).status).toBe(404);
      const cl = await (await fetch(`${w.url}/api/cloud`, { headers: w.H })).json() as any;
      expect(cl.issuer).toBeNull();
      expect(cl.why).toMatch(/DOP_OIDC_ISSUER and DOP_OIDC_KEYS/);
    } finally { await w.stop(); }
  }, 60_000);

  it('refuses half a setting', async () => {
    const errs: string[] = [];
    process.env.DOP_OIDC_ISSUER = 'https://dop.example.com';
    const dir = mkdtempSync(join(tmpdir(), 'dop-cloud-half-'));
    try { expect(await serve(['--listen', '127.0.0.1:0', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--store-key', join(dir, 'k'), '--ws', 'acme', '--model', 'none'], { out: () => undefined, err: (s) => errs.push(s) })).toBe(2); } finally { delete process.env.DOP_OIDC_ISSUER; }
    expect(errs.join('\n')).toMatch(/go together/);
  });
});
