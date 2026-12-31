/**
 * The people of one work profile who sign in with a one-time code (SPEC §11): a table of the profile's own record,
 * next to the credential store, and like it encrypted at rest.
 *
 * - The TOTP seed is encrypted with AES-256-GCM under a key derived for this workspace from the install's master key
 *   (the key of the credential store). The name is authenticated with it: a seed moved to another person does not open.
 * - The roles are sealed with an HMAC under a key derived from the same master key: roles changed in the store, not
 *   through dop, count as none (fails closed).
 * - Nothing here returns a seed except `secret`, which only the sign-in check and a one-time invite call.
 * - An invite is kept as the SHA-256 of its token, with its expiry; taking it burns it.
 */

export interface Person {
  name: string;
  roles: string[];
  email?: string;
  created: number;
  lastSignIn?: number;
  /** An invite that is not taken yet: until when it works. */
  invite?: number;
  /** When the seed was made: a newer one in the older file replaces it. */
  seeded: number;
  /**
   * The roles in the store do not match their seal (record-config.ts): changed outside dop, or by an older dop after
   * the seal began. The person then has no roles until an admin sets them again.
   */
  rolesUnsealed?: boolean;
}


export class PeopleError extends Error {
  constructor(readonly code: 'no-key' | 'wrong-key' | 'not-found' | 'damaged', message: string) {
    super(message);
    this.name = 'PeopleError';
  }
}

/** The people of a profile; their rows are the store's (record-config.ts). */
export abstract class PeopleStore {
  abstract list(): Person[];
  abstract get(name: string): Person | undefined;
  /** Add a person, or give one a new seed (their sign-in state starts again). Roles and e-mail are kept unless given. */
  abstract put(i: { name: string; secret: string; roles?: string[]; email?: string | null; created?: number; seeded?: number }): Person;
  abstract setRoles(name: string, roles: string[]): boolean;
  abstract setEmail(name: string, email: string | null): boolean;
  abstract remove(name: string): boolean;
  /** The seed, decrypted: for the sign-in check and a one-time invite only. */
  abstract secret(name: string): string;
  /** The sign-in state of a person: the last code step used and recent misses. */
  abstract signState(name: string): { lastStep?: number; fails: number[] } | undefined;
  abstract setSignState(name: string, s: { lastStep?: number; fails: number[]; signedIn?: number }): void;
  /** A new invite for a person: every earlier one stops working. Returns the token, kept here only as its hash. */
  abstract invite(name: string, ttlMs: number): { token: string; expires: number };
  /** Take an invite once: the person it is for, or why not. It is gone after this, used or not. */
  abstract takeInvite(token: string): { name: string } | { why: 'unknown' | 'expired' };
}
