/**
 * The seal of a profile file of sign-ins (owner 2026-12-31): each entry carries an HMAC under a key derived from the
 * install's store key, so an entry written into the store by hand, without the key, counts for nothing once the file
 * is marked sealed. The mark lives outside the file (the profile's config meta); only serve, which holds the key the
 * entries are checked with, seals a file and marks it. Additive: an older dop reads the file as before and ignores
 * the seals.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { basename } from 'node:path';
import { canonicalJson } from '@devops-operator/state';

export interface FileSeal {
  /** The install's master key (the credential store's), or undefined when this process has none. */
  key(): Buffer | undefined;
  /** Has this file been sealed? */
  sealed(): boolean;
  markSealed(): void;
  /** May this process seal the file (serve)? false for a command: it never marks it. */
  writer?: boolean;
}

/** The key of one file's seal: `kind` names what is sealed (api-users, api-tokens), with the file's name. */
export function sealKey(seal: FileSeal | undefined, kind: string, path: string): Buffer | undefined {
  let k: Buffer | undefined;
  try { k = seal?.key(); } catch { return undefined; }
  if (!k || k.length !== 32) return undefined;
  return Buffer.from(hkdfSync('sha256', k, Buffer.alloc(0), `devops-operator/${kind}/v1/${basename(path)}`, 32));
}

export function sealMac(key: Buffer, fields: Record<string, unknown>): string {
  return createHmac('sha256', key).update(canonicalJson(fields)).digest('base64url');
}

export function sealHolds(key: Buffer, fields: Record<string, unknown>, mac: string | undefined): boolean {
  const want = Buffer.from(sealMac(key, fields));
  const got = Buffer.from(mac ?? '');
  return got.length === want.length && timingSafeEqual(got, want);
}
