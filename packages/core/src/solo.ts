/**
 * Solo owner mode: a profile used by one person only. A change that waits for a second person would wait forever, so
 * that one person may approve their own change, with an explicit confirmation, and the audit says so.
 *
 * - Turned on only where core is installed: `DOP_SOLO_OWNER=<name>` in the environment of `serve`. Never by the
 *   dashboard, the API or a resource, so a proposal can never turn it on.
 * - On only while the profile has one person: the people who sign in with a one-time code (`api user add`) are
 *   exactly that one name. A second person, or none, turns it off; so does `serve --no-auth`.
 * - Only that person, signed in with their code, may self-approve. Tokens (API tokens, DOP_TOKEN, poller, receiver,
 *   machine and source tokens) are never a person here: they cannot self-approve, whatever their name or roles.
 * - Role checks stay: the person must be an approver of the change as before. No waiting delay.
 * - In the dashboard (a browser session opened with the code) one explicit button "Approve my own change" is the
 *   confirmation: nothing is typed. A terminal (dop login) still types the name and a fresh code (owner 2026-12-25).
 */

export interface SoloState {
  /** True while the mode is in force in this profile. */
  on: boolean;
  /** The name of DOP_SOLO_OWNER, when it is set. */
  owner: string | null;
  /** Why it is on or off, in one sentence. */
  why: string;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

/** Is solo owner mode in force: `owner` from DOP_SOLO_OWNER, `people` the names that sign in with a code. */
export function soloState(owner: string | undefined, people: string[] | undefined, opts: { noAuth?: boolean } = {}): SoloState {
  const name = owner?.trim() || '';
  if (!name) return { on: false, owner: null, why: 'DOP_SOLO_OWNER is not set' };
  if (!NAME.test(name)) return { on: false, owner: name, why: `DOP_SOLO_OWNER "${name}" is not a user name` };
  if (opts.noAuth) return { on: false, owner: name, why: 'serve --no-auth: nobody signs in, so nobody is the solo owner' };
  const list = [...new Set(people ?? [])];
  if (!list.length) return { on: false, owner: name, why: `nobody signs in with a code; add the owner: api user add ${name}` };
  if (list.length > 1) return { on: false, owner: name, why: `${list.length} people sign in (${list.join(', ')}): a second person approves` };
  if (list[0] !== name) return { on: false, owner: name, why: `the one person who signs in is ${list[0]}, not ${name}` };
  return { on: true, owner: name, why: `${name} is the only person in this profile` };
}

/** A self-approval as the API hands it to core: the mode as it is now, how the person signed in, and what they typed. */
export interface SoloApproval {
  state: SoloState;
  /** 'code': signed in with a one-time code as a person. Anything else (a token, no sign-in) never self-approves. */
  via: 'code' | 'token' | 'none';
  /** What the person typed to confirm: the resource or step name. */
  confirm?: string;
  /**
   * True: the dashboard, a browser session opened with the person's one-time code. The button "Approve my own change"
   * is the confirmation there, so `confirm` is not needed. Absent (a terminal, any other caller): the name is typed.
   */
  dashboard?: boolean;
}

export class SoloError extends Error {
  readonly code = 'forbidden';
}

/**
 * Throws unless `by` may approve their own change `expected` (a resource or step name) now. `own`: `by` made the
 * change; a change of someone else is approved the usual way.
 */
export function checkSolo(a: SoloApproval, by: string, own: boolean, expected: string): void {
  if (!a.state.on) throw new SoloError(`solo owner mode is off: ${a.state.why}`);
  if (by !== a.state.owner) throw new SoloError(`only the solo owner ${a.state.owner} may approve their own change`);
  if (a.via !== 'code') throw new SoloError('a self-approval needs the solo owner signed in with a code, not a token');
  if (!own) throw new SoloError('this change is not your own: approve it the usual way');
  // the dashboard: the explicit button confirms; a name sent anyway must still be the right one
  if (a.dashboard && a.confirm === undefined) return;
  if ((a.confirm ?? '').trim() !== expected) throw new SoloError(`type "${expected}" to confirm your own approval`);
}
