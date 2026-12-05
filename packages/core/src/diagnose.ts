/**
 * Why did a command fail? Rules, no model (SPEC §5.4.2). The agent keeps trying to fix ordinary errors; a cause here is
 * one only a person can fix: a session that expired, or a permission the role does not have. Twice the same such
 * cause in one step (three times for the rest) stops the agent; the task goes Blocked with the evidence and the fix.
 */

export type Cause = 'expired-session' | 'missing-permission' | 'egress-denied' | 'throttled' | 'not-found' | 'network';

export interface Diagnosis {
  cause: Cause;
  system: 'aws' | 'aws-sso' | 'gcp' | 'kubernetes' | 'github' | 'atlassian' | 'generic';
  /** e.g. ec2:DescribeInstances, compute.instances.list, list pods */
  action?: string;
  resource?: string;
  principal?: string;
  /** What a person should do; one or two sentences. */
  fix: string;
  /** Same signature = same problem, for the loop guard. */
  signature: string;
}

type Rule = { re: RegExp; make: (m: RegExpMatchArray) => Omit<Diagnosis, 'signature'> };

const RULES: Rule[] = [
  // ---- expired sessions
  { re: /(The SSO session associated with this profile has expired|Error when retrieving token from sso: Token has expired|the SSO session .* (?:is|has) expired)/i,
    make: () => ({ cause: 'expired-session', system: 'aws-sso', fix: 'The AWS SSO session on the host expired. On the host run `aws sso login --profile <profile>`; the operator mints from it again on the next try.' }) },
  { re: /\b(ExpiredToken(?:Exception)?|RequestExpired|The security token included in the request is expired)\b/i,
    make: () => ({ cause: 'expired-session', system: 'aws', fix: 'The task\'s AWS session expired before the step ended. Retry the step: a fresh session is minted. If it happens again, raise the credential\'s ttl (max 60m for STS).' }) },
  { re: /(Reauthentication required|invalid_grant|There was a problem refreshing your current auth tokens|Your current active account .* does not have any valid credentials)/i,
    make: () => ({ cause: 'expired-session', system: 'gcp', fix: 'The gcloud login behind this credential expired. On the host run `gcloud auth login` (or `gcloud auth application-default login`), then `devops-operator secret set <workspace> <keychain item>` with the new refresh token.' }) },
  { re: /error: You must be logged in to the server \(Unauthorized\)|\bUnauthorized\b.*kube|the server has asked for the client to provide credentials/i,
    make: () => ({ cause: 'expired-session', system: 'kubernetes', fix: 'The cluster refused the token. Retry the step: the kubeconfig exec plugin asks for a fresh token. If it repeats, check the cloud session it rides on.' }) },
  { re: /\bBad credentials\b|HTTP 401.*github|gh: .*authentication/i,
    make: () => ({ cause: 'expired-session', system: 'github', fix: 'GitHub refused the token. Retry the step to mint a new installation token; if it repeats, check the GitHub App private key in the keychain.' }) },
  // ---- missing permissions (most specific first)
  { re: /User: (\S+) is not authorized to perform: (\S+?)(?: on resource: (\S+?))?(?: because| with|$|\s)/,
    make: (m) => ({ cause: 'missing-permission', system: 'aws', principal: m[1]!, action: m[2]!, ...(m[3] ? { resource: m[3] } : {}),
      fix: `Allow \`${m[2]}\`${m[3] ? ` on \`${m[3]}\`` : ''} for the role${roleOf(m[1]!) ? ` \`${roleOf(m[1]!)}\`` : ''}, or change the plan so the step does not need it. The operator does not widen its own permissions.` }) },
  { re: /\((AccessDenied(?:Exception)?|UnauthorizedOperation|AuthorizationError)\)[^:]*: ?(.*)/,
    make: (m) => ({ cause: 'missing-permission', system: 'aws', fix: `AWS denied the call (${m[1]}): ${m[2]!.slice(0, 160)}. Add the permission to the task's role, or change the plan.` }) },
  { re: /Permission '([\w.]+)' denied on resource '([^']+)'/,
    make: (m) => ({ cause: 'missing-permission', system: 'gcp', action: m[1]!, resource: m[2]!,
      fix: `Grant \`${m[1]}\` on \`${m[2]}\` to the service account the task impersonates (through a role), or change the plan.` }) },
  { re: /PERMISSION_DENIED.*?permission[s]? '?([\w.]+)'?/i,
    make: (m) => ({ cause: 'missing-permission', system: 'gcp', action: m[1]!,
      fix: `Grant \`${m[1]}\` to the service account the task impersonates (through a role), or change the plan.` }) },
  { re: /forbidden: User "([^"]+)" cannot (\w+) resource "([^"]+)"(?: in API group "([^"]*)")?(?: in the namespace "([^"]+)")?/i,
    make: (m) => ({ cause: 'missing-permission', system: 'kubernetes', principal: m[1]!, action: `${m[2]} ${m[3]}`, ...(m[5] ? { resource: `namespace ${m[5]}` } : {}),
      fix: `RBAC: ${m[1]} may not ${m[2]} ${m[3]}${m[5] ? ` in ${m[5]}` : ''}. Add a Role/RoleBinding for it, or change the plan.` }) },
  { re: /Resource not accessible by integration|HTTP 403.*github|must have (?:admin|push) access/i,
    make: () => ({ cause: 'missing-permission', system: 'github', fix: 'The GitHub App installation lacks a permission or the repository. Add it in the App settings (or the Credential\'s repos), then retry.' }) },
  { re: /\b(403|Forbidden)\b.*atlassian|You do not have permission to/i,
    make: () => ({ cause: 'missing-permission', system: 'atlassian', fix: 'The Jira bot user lacks a project permission. Grant it in the project\'s permission scheme.' }) },
  // ---- the worker's egress proxy refused the host (SPEC §4)
  { re: /egress: (\S+) is not in the task's egress allow-list|CONNECT tunnel failed, response 403|Tunnel connection failed: 403|Received HTTP code 403 from proxy after CONNECT|proxyconnect tcp[^\n]*403/i,
    make: (m) => ({ cause: 'egress-denied', system: 'generic', ...(m[1] ? { resource: m[1] } : {}),
      fix: `The worker may not reach ${m[1] ? `\`${m[1]}\`` : 'that host'}. If the step needs it, add it to the egress of the ToolServer that uses it (and to the Workspace's egress), or change the plan. The audit has the refused host (egress.denied).` }) },
  // ---- the rest: the agent may still fix these, they only feed the loop guard
  { re: /\b(Throttling(?:Exception)?|Rate exceeded|TooManyRequests|RESOURCE_EXHAUSTED|429 Too Many Requests|QuotaExceeded|LimitExceeded)\b/i,
    make: () => ({ cause: 'throttled', system: 'generic', fix: 'The provider is throttling or a quota is used up. Wait, or ask for a quota increase; the operator does not retry in a tight loop.' }) },
  { re: /\b(NoSuchEntity|NoSuchBucket|ResourceNotFoundException|NotFound|404 Not Found|not found)\b/i,
    make: () => ({ cause: 'not-found', system: 'generic', fix: 'Something the step refers to does not exist. Check the ticket\'s names (account, project, cluster, repo).' }) },
  { re: /(Could not connect to the endpoint URL|connection (?:refused|reset|timed out)|i\/o timeout|Temporary failure in name resolution|no such host|ETIMEDOUT|ECONNREFUSED|ECONNRESET)/i,
    make: () => ({ cause: 'network', system: 'generic', fix: 'The endpoint is not reachable from the worker. Check the egress allow-list and the endpoint.' }) },
];

function roleOf(principal: string): string | undefined {
  // arn:aws:sts::111111111111:assumed-role/devops-operator-nonprod/PLAT-1 -> devops-operator-nonprod
  return /assumed-role\/([^/]+)\//.exec(principal)?.[1];
}

export function diagnose(text: string): Diagnosis | undefined {
  for (const r of RULES) {
    const m = text.match(r.re);
    if (m) {
      const d = r.make(m);
      return { ...d, signature: [d.cause, d.system, d.action ?? '', d.resource ?? ''].join('|') };
    }
  }
  return undefined;
}

/** Causes only a person can fix: the step stops at the second occurrence (one retry); other causes at the third. */
export const NEEDS_PERSON: Cause[] = ['expired-session', 'missing-permission', 'egress-denied'];

export interface Failure { argv: string[]; code: number; excerpt: string; diagnosis?: Diagnosis; at: number }

/** The tail that matters, at most `max` characters, cut at a line start. */
export function tail(s: string, max = 2000): string {
  if (s.length <= max) return s;
  const t = s.slice(-max);
  const nl = t.indexOf('\n');
  return `…${nl >= 0 && nl < 200 ? t.slice(nl + 1) : t}`;
}
