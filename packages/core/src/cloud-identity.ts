/**
 * dop's own OpenID Connect issuer (SPEC §5.18, docs/cloud-identity.md). Clouds trust it the way they trust a CI
 * system's identity tokens: AWS through an IAM OIDC identity provider and a role's trust policy, Google Cloud through a
 * Workload Identity Federation pool provider. dop then never holds a cloud key: it signs a short JWT for one cloud
 * account, trades it at the cloud's STS for credentials of 15–60 minutes, keeps them in memory only and throws them away.
 *
 * - The signing keys are files (a Kubernetes Secret mounted read-only): `current.pem` signs; `next.pem` and
 *   `previous.pem`, when present, are published only. Rotation with overlap: put the new key in next.pem and wait at
 *   least a day (clouds cache the JWKS), make it current.pem and the old one previous.pem, drop previous.pem a day later.
 * - Only RSA keys (RS256): the one algorithm every cloud's STS takes.
 * - What is public: `/.well-known/openid-configuration` and the JWKS (public keys only). Never a private part.
 */
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const KEY_ROLES = ['current', 'next', 'previous'] as const;
export type KeyRole = typeof KEY_ROLES[number];

export interface PublicJwk { kty: 'RSA'; n: string; e: string; kid: string; alg: 'RS256'; use: 'sig' }
export interface IssuerKey { role: KeyRole; kid: string; bits: number }

/** The shortest and longest life of a token dop signs: STS only needs it for the one exchange. */
export const TOKEN_TTL = { min: 60, max: 600, default: 300 } as const;

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** RFC 7638 thumbprint of an RSA public key: the key id, stable for the key and never a secret. */
export function thumbprint(jwk: { n: string; e: string }): string {
  return createHash('sha256').update(`{"e":"${jwk.e}","kty":"RSA","n":"${jwk.n}"}`).digest('base64url');
}

export class IssuerError extends Error {}

interface Loaded { role: KeyRole; kid: string; priv?: KeyObject; jwk: PublicJwk; bits: number }

function loadKey(role: KeyRole, pem: string): Loaded {
  let priv: KeyObject;
  try { priv = createPrivateKey(pem); } catch { throw new IssuerError(`${role}.pem is not a private key in PEM`); }
  if (priv.asymmetricKeyType !== 'rsa') throw new IssuerError(`${role}.pem: only RSA keys (RS256) are taken, not ${priv.asymmetricKeyType}`);
  const bits = priv.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < 2048) throw new IssuerError(`${role}.pem: an RSA key of at least 2048 bits, not ${bits}`);
  const pub = createPublicKey(priv).export({ format: 'jwk' }) as { n: string; e: string };
  const kid = thumbprint(pub);
  return { role, kid, priv, bits, jwk: { kty: 'RSA', n: pub.n, e: pub.e, kid, alg: 'RS256', use: 'sig' } };
}

/** The issuer URL: https, no query, no fragment, no trailing slash (the `iss` of every token must equal it exactly). */
export function checkIssuerUrl(u: string, opts: { allowHttp?: boolean } = {}): string {
  let url: URL;
  try { url = new URL(u); } catch { throw new IssuerError(`issuer ${u}: not a URL`); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(opts.allowHttp && url.protocol === 'http:' && local)) throw new IssuerError(`issuer ${u}: must be https (clouds fetch its keys over TLS)`);
  if (url.search || url.hash || url.username || url.password) throw new IssuerError(`issuer ${u}: no query, fragment or user`);
  return u.replace(/\/+$/, '');
}

export interface MintRequest {
  /** `dop:<profile>:<account>`. */
  sub: string;
  /** The cloud's audience: sts.amazonaws.com, or the Workload Identity provider's full name. */
  aud: string;
  ttlSec?: number;
  /** Extra claims (level 2 later: source identity, session tags). Never iss, sub, aud or the times. */
  extra?: Record<string, unknown>;
}

export class OidcIssuer {
  private readonly keys: Loaded[];
  constructor(readonly issuer: string, pems: Partial<Record<KeyRole, string>>, private readonly now: () => number = Date.now) {
    if (!pems.current) throw new IssuerError('no current.pem: the issuer needs a key to sign with');
    this.keys = KEY_ROLES.filter((r) => pems[r]).map((r) => loadKey(r, pems[r]!));
    const kids = new Set(this.keys.map((k) => k.kid));
    if (kids.size !== this.keys.length) throw new IssuerError('the same key is in two of current.pem, next.pem, previous.pem');
  }

  /** Read the keys of a mounted Secret: `<dir>/current.pem`, and next.pem, previous.pem when they are there. */
  static fromDir(issuer: string, dir: string, opts: { allowHttp?: boolean; now?: () => number } = {}): OidcIssuer {
    const pems: Partial<Record<KeyRole, string>> = {};
    for (const r of KEY_ROLES) { const f = join(dir, `${r}.pem`); if (existsSync(f)) pems[r] = readFileSync(f, 'utf8'); }
    return new OidcIssuer(checkIssuerUrl(issuer, opts), pems, opts.now);
  }

  get jwksUri(): string { return `${this.issuer}/.well-known/jwks.json`; }

  /** What is published, for Settings → Cloud accounts: the key ids and roles, never a key. */
  info(): { issuer: string; jwksUri: string; discovery: string; keys: IssuerKey[] } {
    return { issuer: this.issuer, jwksUri: this.jwksUri, discovery: `${this.issuer}/.well-known/openid-configuration`, keys: this.keys.map((k) => ({ role: k.role, kid: k.kid, bits: k.bits })) };
  }

  discovery(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      jwks_uri: this.jwksUri,
      // no browser flow: dop is the only client of this issuer, and it signs its own tokens for clouds
      response_types_supported: ['id_token'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      claims_supported: ['iss', 'sub', 'aud', 'exp', 'iat', 'nbf', 'jti'],
      scopes_supported: ['openid'],
    };
  }

  /** The public keys: current first, then next and previous (a cloud may still hold a token of the previous one). */
  jwks(): { keys: PublicJwk[] } {
    return { keys: this.keys.map((k) => k.jwk) };
  }

  /** A signed token for one exchange. It lives minutes; it is a secret while it lives, so it is never logged. */
  mint(r: MintRequest): string {
    if (!/^dop:[a-z0-9-]{1,63}:[a-z0-9-]{1,63}$/.test(r.sub)) throw new IssuerError(`sub ${r.sub}: must be dop:<profile>:<account>`);
    if (!r.aud || r.aud.length > 300) throw new IssuerError('aud: required, at most 300 characters');
    const ttl = r.ttlSec ?? TOKEN_TTL.default;
    if (!Number.isInteger(ttl) || ttl < TOKEN_TTL.min || ttl > TOKEN_TTL.max) throw new IssuerError(`ttl: ${TOKEN_TTL.min}–${TOKEN_TTL.max} seconds`);
    for (const k of Object.keys(r.extra ?? {})) if (['iss', 'sub', 'aud', 'exp', 'iat', 'nbf', 'jti'].includes(k)) throw new IssuerError(`extra claim ${k}: not allowed`);
    const key = this.keys.find((k) => k.role === 'current')!;
    const now = Math.floor(this.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: key.kid };
    // nbf a little in the past: the cloud's clock may be behind ours
    const claims = { ...(r.extra ?? {}), iss: this.issuer, sub: r.sub, aud: r.aud, iat: now, nbf: now - 30, exp: now + ttl, jti: randomUUID() };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
    return `${input}.${b64u(cryptoSign('sha256', Buffer.from(input), key.priv!))}`;
  }
}

export interface VerifiedJwt { header: Record<string, unknown>; claims: Record<string, unknown> }

/**
 * Check a token the way a cloud's STS does: the key by kid from the JWKS, RS256, iss, aud, the times. For tests and the
 * stub STS; dop itself never has to verify its own tokens.
 */
export function verifyJwt(token: string, jwks: { keys: PublicJwk[] }, want: { iss: string; aud: string; now?: number; leewaySec?: number }): VerifiedJwt {
  const parts = token.split('.');
  if (parts.length !== 3) throw new IssuerError('not a JWT');
  const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  if (header.alg !== 'RS256') throw new IssuerError(`alg ${String(header.alg)}: not RS256`);
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new IssuerError(`kid ${String(header.kid)}: not in the JWKS`);
  const pub = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
  if (!cryptoVerify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), pub, Buffer.from(parts[2]!, 'base64url'))) throw new IssuerError('bad signature');
  if (claims.iss !== want.iss) throw new IssuerError(`iss ${String(claims.iss)}: not ${want.iss}`);
  if (claims.aud !== want.aud) throw new IssuerError(`aud ${String(claims.aud)}: not ${want.aud}`);
  const now = Math.floor((want.now ?? Date.now()) / 1000);
  const leeway = want.leewaySec ?? 60;
  if (typeof claims.exp !== 'number' || claims.exp + leeway < now) throw new IssuerError('expired');
  if (typeof claims.nbf === 'number' && claims.nbf - leeway > now) throw new IssuerError('not valid yet');
  return { header, claims };
}
