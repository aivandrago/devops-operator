/**
 * The profile's sealed files under its own key (owner 2026-12-31, issue 574; state/profile-key.ts): after the move of
 * the config record, each entry of the token files and of api-users.json whose seal held under the old key is sealed
 * under the new one; an entry whose seal did not hold stays as it is (it counts for nothing either way). Run again
 * after a stop: an entry that holds under the new key already is kept. Then the old key is dropped.
 */
import { join } from 'node:path';
import { finishProfileFiles, previousMaster, profileFile, profileKeyState, profileMaster, type ConfigStoreApi } from '@devops-operator/state';
import { sealHolds, sealKey, sealMac } from './file-seal.js';
import { userSealFields } from './totp.js';

export const TOKEN_FILES = ['api-tokens.json', 'machine-tokens.json', 'source-tokens.json', 'poller-tokens.json', 'mcp-tokens.json'] as const;
export const SEALED_FILES = [...TOKEN_FILES, 'api-users.json'] as const;

type Entry = Record<string, unknown> & { mac?: string };
const tokenFields = (e: Entry) => ({ name: e.name, hash: e.hash, roles: (e.roles as string[] | undefined) ?? [], created: e.created });
const fieldsOf = (file: string) => (file === 'api-users.json' ? (e: Entry) => userSealFields(e as never) : tokenFields);
const kindOf = (file: string) => (file === 'api-users.json' ? 'api-users' : 'api-tokens');
const fixed = (k: Buffer) => ({ key: () => k, sealed: () => true, markSealed: () => {} });

/** Is this entry of that file sealed under `key` (a profile's store key)? */
export function entrySealHolds(key: Buffer, path: string, file: string, e: Entry): boolean {
  const k = sealKey(fixed(key), kindOf(file), path);
  return !!k && sealHolds(k, fieldsOf(file)(e), e.mac);
}

/** Seal the profile's files under its new key, then mark it ready. Undefined when nothing waits. */
export function resealProfileFiles(dir: string, config: ConfigStoreApi, master: Buffer): Record<string, number> | undefined {
  if (profileKeyState(config) !== 'files' || (config as { profile?: { readOnly?: string } }).profile?.readOnly) return undefined;
  const prev = previousMaster(config, master);
  const next = profileMaster(config, () => master)(false)!;
  const out: Record<string, number> = {};
  for (const file of SEALED_FILES) {
    const path = join(dir, file);
    const f = profileFile(path);
    const text = f.read();
    if (text === undefined) continue;
    const list = JSON.parse(text) as Entry[];
    const kp = prev ? sealKey(fixed(prev), kindOf(file), path) : undefined, kn = sealKey(fixed(next), kindOf(file), path)!;
    const fields = fieldsOf(file);
    let n = 0;
    const moved = list.map((e) => {
      if (!e.mac || sealHolds(kn, fields(e), e.mac)) return e;
      if (kp && sealHolds(kp, fields(e), e.mac)) { n++; return { ...e, mac: sealMac(kn, fields(e)) }; }
      return e;
    });
    if (n) f.write(JSON.stringify(moved, null, 2));
    out[file] = n;
  }
  finishProfileFiles(config);
  return out;
}

/**
 * A sign-in file of one profile for a new profile (ProfileHost.signinsFor): only the entries whose seal holds under
 * the source's key, without their seals; all of them when the source is not sealed with a key.
 */
export function signinsForCopy(path: string, file: string, text: string, sourceKey: Buffer | undefined, sealed: boolean): string {
  const list = JSON.parse(text) as Entry[];
  const keep = !sealed ? list : sourceKey ? list.filter((e) => entrySealHolds(sourceKey, path, file, e)) : [];
  return JSON.stringify(keep.map(({ mac: _mac, ...e }) => e), null, 2);
}
