/**
 * What a native dop (`dop local up --native`: core as a process of the person's own user, docs/laptop.md) adds to
 * core, from its environment: the local folders of its workers and, with --whole-home, what agents get from the home (and the opt-in gate). One per
 * process; undefined when DOP_NATIVE is not 1.
 *
 * In a native dop commands never run on the host: without a working container engine (DOP_DOCKER) sandbox agents are
 * off, with a Health line that says why; chat agents still work.
 */
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { LocalFolders, makeProtected } from './local-mounts.js';
import { homeInventory, WholeHomeGate } from './whole-home.js';

export interface NativeRuntime {
  folders: LocalFolders;
  wholeHome?: WholeHomeGate;
  uid: number;
  gid: number;
  user: string;
  home: string;
  /** The engine of the workers is there (DOP_DOCKER), or why not. */
  sandbox: { on: boolean; engine?: string; why?: string };
  prepare: (paths: string[]) => void;
  /** The state files beside the data (serve, once). */
  configure(dataRoot: string, log?: (s: string) => void): void;
}

let rt: NativeRuntime | undefined;
export function nativeRuntime(env: NodeJS.ProcessEnv = process.env): NativeRuntime | undefined {
  if (env.DOP_NATIVE !== '1') return undefined;
  if (rt) return rt;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 0;
  let user = env.USER ?? '';
  try { user = userInfo().username || user; } catch { /* no passwd entry */ }
  const home = env.DOP_HOST_HOME?.trim() || homedir();
  const folders = new LocalFolders(env, { uid, gid, home, platform: process.platform });
  let log: ((s: string) => void) | undefined;
  let statePath: string | undefined;
  const wholeHome = env.DOP_WHOLE_HOME === '1' ? new WholeHomeGate({ scan: () => homeInventory({ home, user, uid, platform: process.platform }), get statePath() { return statePath; }, log: (s) => log?.(s) }) : undefined;
  const docker = env.DOP_DOCKER?.trim();
  const engine = env.DOP_WORKER_ENGINE?.trim();
  rt = {
    folders, ...(wholeHome ? { wholeHome } : {}), uid, gid, user, home,
    sandbox: docker ? { on: true, engine: `${engine === 'podman' ? `Podman${env.DOP_WORKER_ROOTLESS === '1' ? ' (rootless)' : ''}` : 'Docker'} at ${docker}` }
      : { on: false, why: env.DOP_WORKER_ENGINE_PROBLEM?.trim() || 'no container engine for this user (rootless Podman or Docker): sandbox agents are off, chat agents still work; dop local up --native again once one runs' },
    prepare: makeProtected,
    configure(dataRoot, l) {
      folders.configure(join(dataRoot, 'local-folders.json'));
      statePath ??= join(dataRoot, 'whole-home.json');
      if (l) log = l;
    },
  };
  return rt;
}
/** Tests: forget the runtime of this process. */
export function resetNativeRuntime(): void { rt = undefined; }
