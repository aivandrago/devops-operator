# Sign-in

The dashboard and the API need a person behind every request: the name approves steps, replies and changes
settings, and the audit records it. There are three ways to be that person, and one way to switch sign-in off on
your own machine.

Commands below take the usual folder flags when you run from source (`--agents <dir> --data <dir> --ws <name>`);
in Docker, prefix them with `docker compose run -T --rm core`.

## People with a one-time code

```sh
dop admin api user add anna --roles platform-lead
```

- Prints an `otpauth://` link once. Add it to an authenticator app (1Password, Google Authenticator, …).
- Anna signs in with her name and the 6-digit code. That browser stays signed in **30 days after its last use**, 90 days
  at most from the sign-in, also over a restart of core (owner 2026-12-25: the code once a month per browser, not per
  approval). `DOP_CODE_SESSION_DAYS=<1–90>` in the environment of `serve` changes the 30. A browser signed in with a
  token stays signed in 12 hours, and a token never approves as a person; entering the person's code in that browser
  (the dashboard asks where a person approves) turns it into a 30-day code session.
- The sessions are kept in `data/browser-sessions.json` (600), with only the SHA-256 of each session id; the person
  or token is checked again on every request, with the roles they have then.
- **Ending it:** Sign out (the user menu) ends this browser in every profile at once; Settings → Access → People → Devices &
  sessions → **Sign out my other browsers** ends every other browser signed in with your code (`POST /api/session/others`);
  `api user rm anna` (or removing her in Settings → People) ends all of hers at once.
- One cookie holds a sign-in per profile: signing in to a second profile on the same address keeps the first one's,
  and a token valid in several profiles never replaces a profile where the browser is signed in with a code.
- A code counts once; five wrong codes in ten minutes lock the name for ten minutes.
- `api user add` for an existing name makes a new seed (a lost phone); `api user rm anna` removes her;
  `api user ls` lists names and roles, never seeds.
- The people and their seeds are in the profile's `config.db`, with the seeds encrypted under the key of the credential
  store. `api user add` writes `data/<workspace>/api-users.json` (readable by its owner only), and core takes it in
  when it changes. An admin can also add people in Settings → Access → People, with a one-time invite link (see settings.md).

## Personal API tokens

```sh
dop admin api token add ci-bot --roles platform-lead      # shown once
curl -H "Authorization: Bearer <token>" http://127.0.0.1:8770/api/inbox
```

For scripts and for driving the operator from another tool. Only a hash is stored. `api token rm`, `api token ls`.

## A token from the environment: DOP_TOKEN

```sh
DOP_TOKEN=$(openssl rand -base64 48) DOP_TOKEN_NAME=admin DOP_TOKEN_ROLES=platform-lead docker compose up -d
```

- 32 characters or more; a shorter one stops `serve` (and `doctor` fails on it).
- It is never written to disk and never passed on to the commands core starts.
- On Kubernetes it comes from the `sign-in` Secret ([install.md](install.md#3-kubernetes)).
- From a file instead: `DOP_TOKEN_FILE`, `DOP_TOKEN_NAME_FILE`, `DOP_TOKEN_ROLES_FILE` name files whose content
  (without the final newline) is the value, e.g. the Secret mounted as a volume. Then the token is not in the
  process environment, `/proc/<pid>/environ` or crash dumps. Setting both `DOP_TOKEN` and `DOP_TOKEN_FILE` stops the start.
- With neither DOP_TOKEN nor anybody set up, each start of `serve` makes a long token and prints it once
  (`docker compose logs core`). A restart makes a new one.

## Roles and who may approve

Roles are plain names. The workspace's `Policy` says which names or roles approve what:

```yaml
spec:
  approvers:
    W1: ["platform-lead"]          # writes that need a person
  environments:
    prod: { W0: approve, W1: approve, fourEyes: true }   # never the one who asked
```

- Without `approvers`, anybody signed in may approve.
- The same list decides who may change connections and settings.
- A change of the policy is itself a W1 change: a second person approves it ([settings.md](settings.md)).

## A terminal: dop login

`dop login <address>` signs a terminal in as a person. The person confirms its code in the dashboard while signed in
with their code, and the terminal then acts as them until they end it in **Settings → Devices** or with
`dop logout` ([tui.md](tui.md)). It needs people who sign in with a code. It never takes a token.

## No sign-in (one person, own machine)

```sh
docker compose -f compose.yaml -f compose.no-auth.yaml up -d
dop server serve --no-auth --as anna --roles platform-lead      # from source, on 127.0.0.1 only
```

- Everyone who reaches the address acts as that name, and the audit says so.
- It answers only to a localhost `Host` header and writes need the dashboard's own header, so a web page cannot
  drive it.
- Other user accounts of the same computer reach 127.0.0.1 too: with more than one account in use, sign in instead.

## Check

`dop admin doctor` has a `sign-in` line: how many people and tokens, and whether DOP_TOKEN is set.
