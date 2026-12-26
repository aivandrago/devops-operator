/**
 * Actors that are not the profile's own people (SPEC §5.3 b, §5.14): an MCP token acts as `mcp:<name>`, a Hyperhands
 * seat as `hyperhands:<seat>`. A person's token or sign-in name never has a colon, so these names cannot be taken by
 * a person, and a Policy that lists one as an approver gives it nothing.
 *
 * They read and they write into the intake; they never approve or reject anything: a step of any tier (W1 above all),
 * a settings proposal, a SQL change, an SSH command, an issue from the chat, a profile request. Every approval path
 * calls refuseSeat first, whatever the Policy says.
 *
 * The Claude connector (oauth.ts) is not a seat: it is a person who signed in with their own code and allowed
 * `control`. Its calls act under the person's own name (no colon), go through these same approval paths with the
 * person's roles, after a spoken confirmation (voice.ts), and are audited with `via: claude`. A static MCP token
 * (`mcp:<name>`) stays a seat and never gets `control`.
 */
export const SEAT_PREFIXES = ['mcp:', 'hyperhands:'] as const;

export function isSeat(name: string | undefined): boolean {
  return !!name && SEAT_PREFIXES.some((p) => name.toLowerCase().startsWith(p));
}

export class SeatError extends Error {
  readonly code = 'forbidden';
  readonly status = 403;
}

/** Throws when `by` (or any of its roles) is a seat: approvals stay with the profile's own people. */
export function refuseSeat(by: string, what = 'approve', roles: string[] = []): void {
  if (isSeat(by) || roles.some(isSeat)) throw new SeatError(`${by} may not ${what}: approvals are made by the profile's own people, never by an MCP token or the Hyperhands service`);
}
