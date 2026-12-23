/**
 * The two-person rule (SPEC §5.17): a change that gives more access (W1) waits for a second person, never its author,
 * and only the Policy's W1 approvers approve it.
 *
 * - On by default. It is the product's default because an install starts with people who do not know each other's
 *   changes yet, an agent proposes on their behalf, and one mistaken or stolen sign-in should not be enough to widen
 *   what dop may do. A team turns it off when it has decided so.
 * - Off: any person signed in to the dashboard with a code (`api user add`) approves any proposal or step, their own
 *   included, whatever the Policy's approvers say. Agents, MCP tokens and the Hyperhands service (seats) and API tokens
 *   still never approve; a dashboard session opened with a token is a token, not a person. The kill switch and an
 *   ended licence still stop everything. Every such approval is in the audit with `twoPerson: false`, and with
 *   `self: true` when the author approved it.
 * - Where it is set: the Policy's `approvals.twoPerson` wins; else `DOP_TWO_PERSON` in the environment of `serve`; else
 *   on. Turning it off in the Policy is a W1 change (it is decided under the rule still in force); turning it on again
 *   takes effect at once (editor.ts configTier).
 */

export interface TwoPersonRule {
  /** True: W1 waits for a second person who may approve W1. */
  on: boolean;
  /** Where the value comes from. */
  from: 'policy' | 'environment' | 'default';
  /** In one sentence. */
  why: string;
}

/** DOP_TWO_PERSON: true/false (also 1/0, on/off, yes/no); empty is not set. Anything else is an error. */
export function parseTwoPerson(v: string | undefined): boolean | undefined {
  const s = (v ?? '').trim().toLowerCase();
  if (!s) return undefined;
  if (['true', '1', 'on', 'yes'].includes(s)) return true;
  if (['false', '0', 'off', 'no'].includes(s)) return false;
  throw new Error(`DOP_TWO_PERSON is true or false, not "${v}"`);
}

/** The rule in force: the Policy's `approvals.twoPerson`, else the environment's, else on. */
export function twoPersonRule(policy: boolean | undefined, environment: boolean | undefined): TwoPersonRule {
  if (policy !== undefined) return { on: policy, from: 'policy', why: policy ? 'the Policy keeps the two-person rule' : 'the Policy turns the two-person rule off' };
  if (environment !== undefined) return { on: environment, from: 'environment', why: environment ? 'DOP_TWO_PERSON=true' : 'DOP_TWO_PERSON=false' };
  return { on: true, from: 'default', why: 'the default: a second person approves W1 changes' };
}

/** The audit fields of an approval made with the rule off: always `twoPerson: false`, `self: true` for one's own. */
export function openAudit(own: boolean): { twoPerson: false; self?: true } {
  return { twoPerson: false, ...(own ? { self: true as const } : {}) };
}
