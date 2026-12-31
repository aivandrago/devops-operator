/**
 * The config store of a profile (SPEC §5.10.6): one row per resource version, never overwritten.
 * A version is `running` (in force), `proposed` (W1, waits for a second person), `rejected`, or `superseded`
 * (a running version that a later one replaced). The version in force for a resource is its running row.
 */

export type ConfigStatus = 'running' | 'proposed' | 'rejected' | 'superseded';

export interface ConfigVersion {
  id: number;
  kind: string;
  /** '' for a shared resource. */
  workspace: string;
  name: string;
  version: number;
  doc: Record<string, unknown>;
  hash: string;
  by: string;
  at: number;
  why: string;
  status: ConfigStatus;
  /** For a proposal: the running version it was made against (0: none). */
  base: number;
  decidedBy?: string;
  decidedAt?: number;
  comment?: string;
  /** The folder file the resource came from: relative paths in it (an agent's instructions) resolve from there. */
  file?: string;
  /** Approved by its own author in solo owner mode (the profile has one person). */
  solo?: boolean;
}

export interface ConfigInput {
  kind: string;
  workspace?: string;
  name: string;
  doc: Record<string, unknown>;
  by: string;
  why: string;
  file?: string;
}

/** The versions of a profile's resources; their rows are the store's (record-config.ts). */
export interface ConfigStoreApi {
  /** A setting of the store itself, e.g. when the folder was imported. */
  meta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  /** No version at all: a fresh store. */
  isEmpty(): boolean;
  close(): void;
  /** Several saves in one transaction: all or none, and one sync to disk (the folder import). */
  batch<T>(fn: () => T): T;
  /** The version in force, if the store has one. */
  current(kind: string, workspace: string | undefined, name: string): ConfigVersion | undefined;
  /** Every version in force: what overlays the resource folder. */
  running(): ConfigVersion[];
  pending(): ConfigVersion[];
  get(id: number): ConfigVersion | undefined;
  /**
   * Rewrite the apiVersion of every stored version (running, proposed, superseded, rejected) from one of `from` to
   * `to`, with its hash; nothing else of a version changes. Idempotent: a second run finds nothing. `dryRun` only
   * counts.
   * The rename to dop (docs/cli.md); dop reads both, so this is tidiness, and `from`/`to` swapped undoes it.
   */
  rewriteApiVersion(from: readonly string[], to: string, o?: { dryRun?: boolean }): { versions: number; rewritten: number };
  history(kind: string, workspace: string | undefined, name: string): ConfigVersion[];
  /** Save a version that takes effect at once; the version in force before it is kept as superseded. */
  save(i: ConfigInput): ConfigVersion;
  /** Store a W1 version as proposed: it counts only when a second person approves it. */
  propose(i: ConfigInput): ConfigVersion;
  /**
   * Decide a proposal. Approving makes it the version in force, but only if nothing changed since it was proposed
   * ("version changed, reload"); the author never approves their own proposal, except with `self` (solo owner mode,
   * checked by the caller: the profile has one person and they confirmed it). Such a version is marked solo.
   */
  decide(id: number, by: string, decision: 'approved' | 'rejected', comment?: string, opts?: { self?: boolean }): ConfigVersion;
}
