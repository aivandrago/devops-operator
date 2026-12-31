/**
 * The master key of the credential store (SPEC §9.1.5): 32 random bytes in a file only its owner reads, outside the
 * data folder, so a copy or a backup of the data holds no usable credential. Made with the first stored connection;
 * lost, the connections must be entered again.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

export function storeKeyPath(flag?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (flag || env.DOP_STORE_KEY_FILE) return resolve(flag || env.DOP_STORE_KEY_FILE!);
  // a container's home is gone with the container: there the key file must be said explicitly (compose.yaml does)
  if (env.DOP_IN_CONTAINER === '1') return undefined;
  const cfg = env.XDG_CONFIG_HOME ?? (platform() === 'darwin' ? join(homedir(), 'Library', 'Application Support') : join(homedir(), '.config'));
  return join(cfg, 'devops-operator', 'connections.key');
}

/** The real path of a file that may not exist yet (links in its existing part are followed). */
function real(path: string): string {
  let p = resolve(path);
  const rest: string[] = [];
  while (!existsSync(p)) { rest.unshift(basename(p)); p = dirname(p); }
  return join(realpathSync(p), ...rest);
}

export function storeKey(path: string | undefined, dataDir: string, env: NodeJS.ProcessEnv = process.env): (create: boolean) => Buffer | undefined {
  return (create) => {
    if (!path) throw new Error('the credential store needs a key file that outlives the container: set DOP_STORE_KEY_FILE (compose.yaml has it)');
    if (real(path).startsWith(real(dataDir) + sep)) throw new Error(`the key ${path} is inside the data folder: a backup of the data would carry the key too; move it`);
    if (!existsSync(path)) {
      if (!create) return undefined;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // wx: two processes that start at once must not make two keys
      try { writeFileSync(path, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600, flag: 'wx' }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
    // a mounted secret is often world-readable inside its container, where nobody else is
    if (statSync(path).mode & 0o077 && env.DOP_IN_CONTAINER !== '1') throw new Error(`other users may read the key ${path}: chmod 600 it`);
    const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error(`${path} is not a key of the credential store`);
    return key;
  };
}

/**
 * The seal of one profile file of sign-ins (core FileSeal, owner 2026-12-31): the store key, and the mark that it was
 * sealed in the profile's config meta (`mark`, outside the file it guards). `writer`: serve only; a command never
 * marks a file sealed (it may run with another key, or none).
 */
export function fileSeal(key: (create: boolean) => Buffer | undefined, config: { meta(k: string): string | undefined; setMeta(k: string, v: string): void }, mark: string, writer = true) {
  // `key`: the profile's own (state profileMaster over the store key, issue 574), so a seal holds in this profile only
  return { key: () => key(false), sealed: () => config.meta(mark) === '1', markSealed: () => config.setMeta(mark, '1'), writer };
}

/** The marks of the sealed files: the tokens' (api-tokens.json kept its mark of #581), and the people file's. */
export const tokensSealMark = (file: string) => `tokens.sealed/${file}`;
export const USERS_SEAL_MARK = 'users.sealed/api-users.json';
