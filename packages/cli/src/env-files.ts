/**
 * Settings that may come from a file instead of the environment (Docker/Kubernetes secrets mounted as files): for
 * each NAME below, NAME_FILE names a file whose content (without the final newline) becomes NAME. A secret passed
 * as an environment variable shows up in /proc/<pid>/environ, crash dumps and `kubectl describe`; a mounted file
 * does not. Setting both NAME and NAME_FILE is an error, so the two can never disagree silently.
 */
import { readFileSync } from 'node:fs';

export const FILE_ENV = ['DOP_TOKEN', 'DOP_TOKEN_NAME', 'DOP_TOKEN_ROLES'] as const;

/** Fills NAME from NAME_FILE for every name above. Returns an error message, or undefined when all is well. */
export function envFromFiles(env: NodeJS.ProcessEnv = process.env, names: readonly string[] = FILE_ENV): string | undefined {
  for (const name of names) {
    const file = env[`${name}_FILE`];
    if (!file) continue;
    if (env[name] !== undefined && env[name] !== '') return `${name} and ${name}_FILE are both set: keep one`;
    let v: string;
    try { v = readFileSync(file, 'utf8'); } catch (e) { return `${name}_FILE: cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`; }
    env[name] = v.replace(/\r?\n$/, '');
  }
  return undefined;
}
