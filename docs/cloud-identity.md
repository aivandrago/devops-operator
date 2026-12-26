# Cloud identity: how dop reaches AWS and Google Cloud without keeping keys

Status: **level 1 built** (read-only federation for AWS and Google Cloud). Levels 2 and 3 are specified here and not
built. SPEC §5.18 is the short version of this document.

## 1. The rule

dop **never stores** a person's password, a cloud access key, a service account key, or a second factor (TOTP seed,
recovery code, push approval). Not encrypted, not in memory longer than one task, not in a backup, not in the audit.

What dop does instead depends on what it needs:

| Level | What dop does | Who proves it | Credential life | Built |
|---|---|---|---|---|
| 1 | reads (inventory, health, cost, logs later) | dop's own machine identity (OIDC federation) | 15–60 min, memory only | yes |
| 2 | one risky write for one task | the approving person's own SSO and 2FA, at approval time | the task, at most 1 h | spec |
| 3 | standing elevation (break-glass, admin role) | the company's own JIT tool (IAM Identity Center / TEAM, GCP PAM, Azure PIM) | as that tool grants | spec |

## 2. Threat model

Assets: the cloud accounts dop is connected to; the credentials dop obtains; the signing key of dop's issuer; the audit.

| Threat | What it would do | What stops it |
|---|---|---|
| dop's database, backup or a profile export leaks | an attacker reuses cloud credentials | none are stored: a `CloudAccount` holds ids (account, role ARN, project number, pool), never a secret. The issuer key is a Kubernetes Secret mounted read-only, not in the database or exports. |
| dop's process memory is read (core dump, debugger) | short-lived credentials are copied | they end after 15 minutes (AWS `DurationSeconds=900`, GCP `lifetime: 900s`) and are read-only; a dump is as bad as the process itself, which is why the role is read-only. |
| logs, the dashboard, the audit or a model prompt show a credential | the same | every error text goes through a redactor that knows each token and key it received (exact values) plus the AWS, GCP and JWT shapes; a test feeds a cloud emulator that echoes the secrets back in its errors and checks that no output, audit row, poller row or log line contains them. Credentials are never passed to a model or to a worker. |
| the signing key leaks | anyone can mint `dop:*` tokens | the trust is narrow: AWS trust policies match the exact `sub` and `aud`, GCP providers have an `attribute_condition` on the exact `sub`; the roles are read-only. Rotation (§3.8) replaces the key with an overlap; removing the key from `current/next/previous` revokes it within the clouds' JWKS cache time. |
| another tenant of the same issuer (another dop profile) tries an account | it reads an account that is not its own | `sub` is `dop:<profile>:<account>`; the trust policy names one `sub`. A profile can only mint for its own `CloudAccount` names, which are W1 to add. |
| someone adds a `CloudAccount` that points at a powerful role | dop gets admin rights | connecting an account is W1 (a person approves; with the two-person rule on, a second person). Check access proves the role cannot write (`iam:SimulatePrincipalPolicy` or an EC2 `DryRun`; `testIamPermissions` on GCP) and shows `writes allowed ✗` in red when it can. The poller only calls read APIs whatever the role allows. |
| the issuer's address is taken over (DNS, TLS) | an attacker publishes their own JWKS | the clouds fetch the JWKS over TLS from the exact issuer URL; protect the DNS and certificate of the dop address like any production endpoint. Level 1 roles are read-only, which bounds the damage. |
| replay of a token | reuse within its life | tokens live 5 minutes (`exp`), carry a `jti`, and are only accepted by STS for the one audience; the credentials they buy are read-only. |

Out of scope at level 1: protecting data the role can legitimately read. The AWS template therefore also **denies**
object data, secret values, parameters, KMS decrypt and DynamoDB item reads, even though `ReadOnlyAccess` would allow
some of them.

## 3. Level 1: machine identity, read-only (built)

### 3.1 The flow

AWS:

1. dop signs a JWT: `iss` = its issuer URL, `aud` = `sts.amazonaws.com`, `sub` = `dop:<profile>:<account>`, `exp` 5 min.
2. `sts:AssumeRoleWithWebIdentity` (unsigned: the token is the proof) with the role ARN, session name
   `dop-<profile>-<account>`, `DurationSeconds=900`.
3. The reads are signed with SigV4 using the returned key, secret and session token.

Google Cloud:

1. dop signs a JWT: `aud` = `https://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`,
   same `iss` and `sub`.
2. `POST https://sts.googleapis.com/v1/token` (token exchange) → a federated access token.
3. Either the federated principal reads directly (it was granted `roles/viewer`), or it impersonates one service account
   (`iamcredentials … :generateAccessToken`, `lifetime: 900s`; the principal has `roles/iam.workloadIdentityUser` on it).

The credentials stay in a map in core's memory, keyed by the account and its settings (a changed role or project
invalidates them), and are exchanged again two minutes before they end. They are never written anywhere.

### 3.2 Why dop's own issuer, not the Kubernetes service-account issuer

Two ways to give dop an identity that clouds trust:

- **(a) dop's own issuer** (chosen). dop signs its tokens with a key from a mounted Secret and publishes
  `/.well-known/openid-configuration` and `/.well-known/jwks.json` at its public address.
- **(b) the k3s service-account issuer made public**: the API server's `--service-account-issuer` set to a public URL,
  its JWKS published, projected service account tokens with a cloud audience.

Why (a):

- **No cluster exposure.** (b) needs the cluster's issuer discovery and keys served publicly and the API server's issuer
  reconfigured (a restart of the control plane, and every existing projected token changes issuer). (a) publishes two
  small JSON documents from the dashboard that is public already.
- **One subject per cloud account, not per pod.** With (b) the subject is `system:serviceaccount:<ns>:<sa>`: all
  accounts dop reads would share one identity unless each got its own service account, and the cloud trust would name
  cluster internals. With (a) the subject names the profile and the account, and adding an account needs no cluster
  change.
- **Works the same outside Kubernetes** (compose, a laptop with a tunnel): the product runs in both.
- **Rotation is ours**: next/current/previous keys with overlap (§3.8), independent of the cluster's key.
- Cost: dop holds a signing key. It is mounted read-only from a Secret, never in the database or exports, RSA 2048+,
  and its leak is bounded by the exact-`sub` trust and read-only roles (§2).

### 3.3 The resource

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: CloudAccount
metadata: { name: prod-aws, workspace: acme }
spec:
  provider: aws                     # aws | gcp
  title: Production                 # optional
  mode: read-only                   # the only mode of level 1
  environment: prod                 # optional
  aws:
    accountId: "111122223333"
    roleArn: arn:aws:iam::111122223333:role/dop-read
    region: eu-central-1
    regions: [eu-central-1, us-east-1]   # optional: where EC2, EKS, RDS are counted
    sessionSeconds: 900                  # optional, 900–3600
    costExplorer: false                  # optional: USD 0.01 a call, once a day
  pollEvery: 15m                    # optional, at least 5m
  enabled: true
---
kind: CloudAccount
metadata: { name: data-gcp, workspace: acme }
spec:
  provider: gcp
  gcp:
    projectNumber: "123456789012"
    projectId: acme-data             # optional
    pool: dop-pool
    provider: dop-oidc
    serviceAccount: dop-read@acme-data.iam.gserviceaccount.com   # optional
```

Rules: a `CloudAccount` belongs to one profile (no shared ones: the token names the profile); the provider block must
match `provider`; the role must be in `accountId`; only the standard AWS partition at level 1.

Approval tiers (`configTier`): a new account is **W1**; changing the provider, role, project, pool, provider, service
account or mode is W1; turning Cost Explorer on is W1 (it costs money); turning an account on again is W1. The title,
environment, interval, regions and turning it off take effect at once.

### 3.4 Check access

`POST /api/cloud/accounts/<name>/check` (Settings → Access → Credentials → Cloud accounts, button **Check access**). Four steps, each shown
with ✓ or ✗ and one line:

1. **token**: signed as `dop:<profile>:<name>` for the audience, with the key id.
2. **exchange**: the STS answer, and until when the credentials live (memory only).
3. **identity**: AWS `sts:GetCallerIdentity` (and the account must be the configured one); GCP `projects.get`.
4. **writes**: proof that writes are denied, without writing:
   - AWS: `iam:SimulatePrincipalPolicy` on the role for eight write actions (`ec2:TerminateInstances`,
     `ec2:RunInstances`, `iam:CreateUser`, `iam:AttachRolePolicy`, `s3:DeleteBucket`, `s3:PutObject`,
     `rds:DeleteDBInstance`, `eks:DeleteCluster`); the template allows exactly this one call on the role itself. When it
     is not allowed: `ec2:TerminateInstances` with `DryRun=true` on a made-up instance (AWS checks the permission and
     changes nothing): `UnauthorizedOperation` = denied, `DryRunOperation` = allowed.
   - GCP: `projects.testIamPermissions` with seven write permissions (set IAM policy, delete project, create/delete
     instances, update clusters, delete buckets, create service account keys).

Result: `read-only ✓` only when every step passed and no write is allowed; `writes allowed ✗` when one is; otherwise
"check failed" with the reason. Each check is audited (`cloud.check`: who, account, ok, read-only, identity; never a
credential).

### 3.5 The cloud poller

One component `cloud:<name>` per account on the Pollers page, plain code, $0 (no model call):

- AWS: `iam:ListAccountAliases`; per region `ec2:DescribeInstances` (count, running), EKS `ListClusters`,
  `rds:DescribeDBInstances`; regions in use; Cost Explorer `GetCostAndUsage` month to date only with `costExplorer:
  true`, at most once a day.
- GCP: `projects.get`, enabled services (Service Usage), GKE clusters, Compute instances (aggregated list); an API that
  is not enabled is noted, not an error.

It runs in core every `pollEvery` (default 15 min). Fleet shows a **Cloud accounts** group (a card per account: the
count, state, what it signs in as); Sources lists the accounts as feeds with `poller · N checks · $0`.

### 3.6 Templates

Settings → Access → Credentials → Cloud accounts → *Connect a cloud account* makes, from the ids typed in:

- AWS: Terraform (`aws_iam_openid_connect_provider`, the trust policy with `StringEquals` on `<issuer host>:aud` and
  `<issuer host>:sub`, the role, `ReadOnlyAccess` + `SecurityAudit`, the inline `dop-guard` policy), the same as AWS CLI
  commands, and as a CloudFormation stack.
- GCP: Terraform (pool, OIDC provider with `attribute_mapping google.subject = assertion.sub` and
  `attribute_condition assertion.sub == 'dop:<profile>:<name>'`, `roles/viewer` for the principal or for a service
  account plus `roles/iam.workloadIdentityUser`), and the same as `gcloud` commands.

Then **Propose this account** saves the `CloudAccount` (W1). After approval, **Check access**.

### 3.7 The issuer

- `DOP_OIDC_ISSUER=https://<dop address>` and `DOP_OIDC_KEYS=<dir>` (both or neither). The folder holds `current.pem`
  (signs), and optionally `next.pem` and `previous.pem` (published only). RSA, 2048 bits or more, RS256.
- `GET /.well-known/openid-configuration` and `GET /.well-known/jwks.json`: public, at the root of the address (one
  issuer for every profile of the server), `Cache-Control: public, max-age=3600`, public keys only (`kty n e kid alg
  use`). `kid` is the RFC 7638 thumbprint. Without keys both are 404.
- Tokens: `alg RS256`, `kid`, claims `iss sub aud iat nbf exp jti`, life 5 minutes (60–600 s allowed).

### 3.8 Key rotation (with overlap)

1. Make a new key: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out next.pem`, add it to the Secret
   as `next.pem`, restart core. It is published, not used.
2. Wait at least one day (AWS and Google cache a JWKS for up to about a day).
3. Move: `current.pem` → `previous.pem`, `next.pem` → `current.pem`. Restart. New tokens use the new key; tokens of the
   old one still verify.
4. A day later remove `previous.pem`. Emergency revocation: remove the leaked key at once (tokens fail until the clouds
   refresh the JWKS) and rotate.

## 4. Level 2: risky writes with the person's own SSO and 2FA (spec, not built)

Goal: dop performs one write (a restart, a scale, a Terraform apply) with credentials that **the approving person**
obtained, with their own SSO and second factor, at the moment of approval, limited to that one task.

### 4.1 Flow

1. A step of tier W1 targets a cloud account with `mode: approve-writes` (a new mode; level 1 accounts stay
   read-only). The plan names the exact actions and resources.
2. Approval card in the Inbox, **Needs you** block: "Sign in with SSO to approve: prod-aws, task #N" with a timer
   (default 10 min).
3. dop starts a **device authorization** for that person:
   - AWS: IAM Identity Center OIDC (`sso-oidc:RegisterClient` once per dop, `StartDeviceAuthorization`), the person opens
     the verification URL and signs in with their SSO and MFA, dop polls `CreateToken`, then
     `sso:GetRoleCredentials` for the permission set the plan needs.
   - Google: OAuth 2.0 device flow (`oauth2.googleapis.com/device/code`, then `/token`) with the company's OAuth client,
     scope `cloud-platform`; the person's own Google identity with 2-step verification. Optionally `generateAccessToken`
     of a narrow service account the person may impersonate.
4. dop never sees the password or the second factor: the person types them at the cloud's own page.
5. The credentials are **encrypted in memory** (an AES-GCM key generated per task, never written), bound to the task,
   used only for the approved actions, and dropped when the step ends or after the session limit (≤ 1 h), whichever
   comes first.
6. **Attribution**: AWS `SourceIdentity` = the person (set once, immutable through role chaining), session tags
   `dop-task=<N>`, `dop-approved-by=<person>`; session name `dop-<task>-<person>`. GCP: the person's identity is the
   caller in Cloud Audit Logs; dop adds `x-goog-request-reason: dop task #N approved by <person>` where supported. Both
   go to dop's audit with the CloudTrail / audit log event ids.
7. **Fail closed**: no sign-in before the timer ends → the step is not run, the task waits (Blocked: "approval
   sign-in expired"), a new card can be requested. A sign-in by a different person than the approver is refused.
   Denied by the cloud → the step fails with the cloud's message; nothing is retried with other credentials.

### 4.2 UI

- Inbox → Needs you: the card shows the task, the exact actions, the account, the timer, and **Sign in with SSO**
  (opens the verification URL with the user code filled in). While waiting: "Waiting for your sign-in · 8:41 left".
- Settings → Access → Credentials → Cloud accounts: per account the mode (read-only / approve-writes), the Identity Center start URL or the
  Google OAuth client, which permission set or role a write may use.
- The terminal app: the same card with the URL and code (`dop` prints them; the browser does the sign-in).

### 4.3 Not allowed

- Remembering an SSO session across tasks; refresh tokens are not kept.
- A write by dop's machine identity (level 1 roles stay read-only).
- An agent, MCP or Hyperhands seat approving or signing in.

## 5. Level 3: just-in-time elevation through the company's own tool (spec, not built)

When a task needs more than one person's normal rights, dop **asks the company's tool** and a human approves there.

- AWS: IAM Identity Center with **TEAM** (Temporary Elevated Access Management) or an equivalent: dop files the request
  (account, permission set, duration, justification "dop task #N: <plan summary>") through TEAM's API.
- Google Cloud: **Privileged Access Manager**: `entitlements/<e>:requestGrant` with justification and duration.
- Azure: **Privileged Identity Management** role activation request.

dop then shows the request's state in the task ("waiting in PAM for approval by the security team"), and when granted
the approving person continues with level 2 (their elevated session) or the tool's grant applies to a dop-managed
principal if the company chose so. dop never approves, never self-elevates, and cancels the request when the task ends.

## 6. Failure modes

| What | What dop shows | What happens |
|---|---|---|
| issuer has no key (`DOP_OIDC_*` unset) | Settings → Access → Credentials → Cloud accounts: "the OIDC issuer has no signing key here"; poller off with that reason | nothing is minted |
| STS refuses the token (`InvalidIdentityToken`, `invalid_grant`) | Check access ✗ at *exchange* with the cloud's message | usually: the trust policy's `sub`/`aud` or the provider's condition does not match, or the cloud cannot fetch the JWKS |
| role not assumable (`AccessDenied`) | ✗ at *exchange* | trust policy missing or wrong role ARN |
| wrong account behind the role | ✗ at *identity*: "the role is in account X, not Y" | nothing else is called |
| writes allowed | `writes allowed ✗` in red, the actions listed | the account stays connected but is marked; the poller still only reads. Fix the role. |
| an API not enabled / not permitted | a note on the read ("GKE: the Kubernetes Engine API is not enabled") | the rest is read |
| STS or API unreachable, timeout (15 s) | the poller row fails with the reason; Fleet card marked | next look at the next interval |
| credentials end mid-read | refreshed two minutes before the end; a 401/403 drops them | the next read exchanges again |

## 7. Azure (later)

Azure workload identity federation: an app registration (or user-assigned managed identity) with a **federated
identity credential** whose issuer is dop's issuer, subject `dop:<profile>:<account>`, audience
`api://AzureADTokenExchange`; dop exchanges its JWT at `login.microsoftonline.com/<tenant>/oauth2/v2.0/token`
(`client_assertion`), and the app has `Reader` on the subscription. Same rules: no secret, exact subject, read-only,
Check access by `Microsoft.Authorization/permissions` of the subscription. Level 3 maps to PIM.

## 8. What we tell enterprises (site copy draft, no prices)

> **dop never holds your keys.**
>
> dop connects to AWS and Google Cloud the way your CI does: with federation, not secrets. You create a read-only role
> (or a Workload Identity pool) that trusts exactly one dop identity, using a template dop generates for Terraform,
> CloudFormation, the AWS CLI or gcloud. dop proves who it is with a short signed token, receives credentials that
> expire in 15 minutes, keeps them only in memory, and shows you that it cannot write before it reads anything.
>
> When a change is needed, dop asks a person. The person approves with their own single sign-on and second factor, at
> that moment, for that one task; your audit log shows the change as made by dop for task #N, approved by that person.
> Standing admin rights stay in your own tools (IAM Identity Center, Privileged Access Manager, PIM): dop files the
> request, your people approve it there.
>
> No passwords. No access keys. No 2FA seeds. Nothing to rotate on our side, nothing to leak from ours.

## 9. Delivery

- Built (level 1): `packages/core/src/cloud-identity.ts` (issuer), `packages/core/src/cloud-accounts.ts` (templates,
  SigV4, AWS and GCP clients, Check access, the poller), the `CloudAccount` kind, `/api/cloud*`, the well-known
  endpoints, Settings → Access → Credentials → Cloud accounts, Fleet and Sources. Tests: unit (JWT, JWKS, rotation, SigV4 test vectors,
  templates, tiers), integration against a local emulator of both clouds' STS and APIs and against moto (AWS),
  redaction, browser (sample data).
- Not done at level 1: real AWS or Google accounts (none exist yet: nothing was connected), poller pods (the cloud
  poller runs in core), Azure.
