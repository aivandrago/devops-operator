/**
 * The credential store of one work profile (SPEC §9.1.5): a table of the profile's own record.
 *
 * - Secret fields are encrypted with AES-256-GCM under a key derived for this workspace from the install's master key.
 *   The master key is never in the database or its folder, so a copy or a backup of the database opens nothing.
 * - The name, provider, version and the public fields (a site, a host) are authenticated with the secret: a row moved
 *   to another profile, or a secret whose site was changed behind its back, does not decrypt.
 * - Listing never decrypts. `open` is the only way to a secret, and only core calls it.
 */
export interface Connection {
  name: string;
  provider: string;
  /** Not secret: shown in the dashboard (site, host, account name). */
  public: Record<string, string>;
  /** Names of the secret fields that are stored; never their values. */
  secretFields: string[];
  version: number;
  createdBy: string;
  createdAt: number;
  updatedBy: string;
  updatedAt: number;
  test?: { ok: boolean; at: number; note: string };
}

export interface OpenedConnection extends Connection { secret: Record<string, string> }


export class ConnectionError extends Error {
  constructor(readonly code: 'no-key' | 'wrong-key' | 'not-found' | 'damaged' | 'bad-name', message: string) {
    super(message);
    this.name = 'ConnectionError';
  }
}

/** The credential store of a profile; its rows are the store's (record-config.ts). */
export abstract class ConnectionStore {
  abstract list(): Connection[];
  abstract get(name: string): Connection | undefined;
  /** Store or replace a connection. A replacement always brings every secret field again. */
  abstract put(i: { name: string; provider: string; public: Record<string, string>; secret: Record<string, string>; by: string }): Connection;
  /** Decrypt one connection. */
  abstract open(name: string): OpenedConnection;
  /** The result of a connection test, if the connection is still the version that was tested. */
  abstract recordTest(name: string, version: number, ok: boolean, note: string): void;
  abstract remove(name: string): boolean;
}
