# Credentials from your local CLIs

You are probably signed in already: `gh` to GitHub, `glab` to GitLab, git's credential helper to Bitbucket or a
company git server, a `~/.netrc` line for another one. When dop starts on your machine it asks those CLIs who you are
signed in as and offers to connect them. It never copies the token unless you tell it to: a connected credential
**refers** to the sign-in, and dop asks the CLI for the value each time it is used. When gh rotates its token, dop uses
the new one; when you sign out, dop says "source gone".

SPEC §5.19.6. The file scan of the same machine (clouds, kubectl, Claude Code) is in [discover.md](discover.md).

## What dop asks, and what it keeps

| Source | How dop asks | Becomes |
|---|---|---|
| GitHub CLI | `gh auth status --json hosts` (older gh: the text form) | `github-token`, `source: { cli: gh, host, account }`; GitHub Enterprise: `git-https` |
| GitLab CLI | `glab auth status` | `git-https`, `source: { cli: glab, host, account }` |
| git's credential helper | `git credential fill` for bitbucket.org and the HTTPS hosts of your checkouts' remotes | `bitbucket-token` (bitbucket.org) or `git-https`, `source: { git-credential: <host> }` |
| `~/.netrc` | the `machine` and `login` lines (a machine without a password is left out) | `git-https`, `source: { netrc: <host> }` |
| Atlassian CLI | `acli jira auth status` | shown only: connect Jira in Connections |
| kubectl, AWS | the contexts and profiles of your config files, names only | `host-config` credentials, as [discover.md](discover.md) |
| Docker | the registries of `~/.docker/config.json`, names only | shown only: dop never uses your registry logins |

- **Metadata only.** The scan keeps the host, the account, the scopes and the end date when the source says them. A
  token or password is never in the scan, on a page, in a log line, the audit or a file of dop's data folder; tests
  with fake CLIs assert it for every answer.
- **Time limits, no prompts.** Each call has 10 seconds. `GH_PROMPT_DISABLED`, `GIT_TERMINAL_PROMPT=0`, no askpass:
  nothing waits for a password.
- **A keychain that says no is respected.** If you press *Deny* (or the keychain is locked), dop remembers it and does
  not ask that keychain again at the next start. **Scan again** on the page asks once more.
- `dop discover --cli` shows the same list in your terminal, without dop running.

## The card: Connect selected, Not now, Never for this one

The first start makes one card in **Inbox → Needs you** and on **Connections → Add → Suggested from this machine**:

> Found on this machine: GitHub (anna-dev), Bitbucket (anna-bb), GitLab (anna)
>
> [x] GitHub · anna-dev on github.com, scopes repo, workflow, kept in the system keychain
> [x] Bitbucket · anna-bb on bitbucket.org, kept in git's credential helper osxkeychain
>
> **Connect 2 selected** · Not now · Never for this one

- Admin-looking contexts or profiles and the "shown only" ones are not ticked.
- **Not now** takes the card out of the Inbox; the sign-ins stay on Connections → Add → Suggested from this machine.
- **Never for this one** hides it until you undo it there.
- A later start that finds something new makes a **new** card with only the new ones. Nothing is ever connected by
  itself.
- Only a **person signed in with a one-time code** (the dashboard, or `dop login` in a terminal) connects, dismisses
  or changes these. An API token, an MCP client or an agent cannot.

## By reference: what the credential says

```yaml
kind: Credential
metadata: { name: github-anna-dev, workspace: acme }
spec:
  type: github-token
  source: { cli: gh, host: github.com, account: anna-dev }
```

The other forms are `source: { git-credential: bitbucket.org }` and `source: { netrc: git.example.com }`. Each step that
uses the credential asks the host helper, which runs `gh auth token --hostname github.com --user anna-dev` (or
`git credential fill`, or reads the one `machine` line) at that moment. The value lives in memory for the step and is
redacted from everything the step prints.

- **Source gone.** When a later scan does not find the sign-in, the credential is marked *source gone*: on the
  Credentials page, on its form, and as a failing line in **Credential checks** (Health). Sign in again with the CLI
  and the credential follows; nothing else to do.
- **Store a copy.** For a dop that cannot reach the source (it runs in a cluster, or in a container without the host
  helper), the credential's form has **Store a copy**: the value is read once and stored encrypted with the other
  connections. Per credential and on purpose; from then on a rotation on your machine is not followed. The credential
  shows "copy of gh · github.com · anna-dev".

## What it reaches, and read-only by default

The credential's form lists the repositories and organisations the sign-in can reach: **Show what it reaches** makes
GET calls only (GitHub, GitHub Enterprise, GitLab, Bitbucket Cloud and Server, Gitea; at most five pages). Each
repository shows read, write or admin as the service says.

A credential by reference is **read-only in git** until you allow more: `spec.writeRepositories` is empty, and git gets
a `pushInsteadOf` rule that refuses every push to that host. Tick the repositories git may push to and **Save what git
may push to**; only those are let through.

```yaml
spec:
  type: bitbucket-token
  source: { git-credential: bitbucket.org }
  writeRepositories: [acme/shop]
```

## dop under a separate user or in podman

On a shared machine dop often runs as its own user: a service account, rootless Podman under that account, or a
container without the host helper. Then your sign-ins are in **your** account, and dop does not see them. It does
not try either:

- dop never reads another user's home folder, **not even as root**, and never uses sudo. A home folder that belongs to
  another uid is refused before any CLI is asked.
- dop does not assume that its own user is you. The card says so plainly, for example: *dop runs as user dop-svc in a
  container; your gh, git, glab and ~/.netrc sign-ins are in your own account, which dop does not read: run dop
  connect in your own terminal, as yourself.*

In your own terminal, as yourself, after `dop login <address of dop>` (`dop connect` and `dop helper` are commands of
the full `dop`, the npm package: they read your sign-ins in their own process; the client binary says so):

```sh
dop connect            # lists your sign-ins (names only), you pick, then by reference or a stored copy
dop connect --json     # the list with ids, for --only
dop connect --copy --only git-credential:bitbucket.org:anna-bb
```

### a) Keep as a reference: your own helper

`dop helper` is a small process of yours that answers dop over a unix socket: the sign-ins you shared (their names), and
the value of one when dop uses it, asked from your CLI at that moment. Nothing else: no file scan, no other sign-in.
Every request is written to `~/.local/state/dop/helper-audit.jsonl` (time, sign-in, result; never a value). What you
shared is in `~/.config/dop/helper.json`; take a line out to stop sharing it.

The socket must be in a folder dop's user can reach. Once, by whoever administers the machine, a folder shared by
your user and dop's group:

```sh
sudo install -d -m 2770 -o anna -g dop /srv/dop-helper      # anna: you; dop: the group of dop's user
```

Then, as yourself:

```sh
dop helper --install --socket /srv/dop-helper/anna.sock --group dop    # systemd --user unit, or a launchd agent on macOS
dop connect --reference
```

Without `--install`, run `dop helper --socket … --group dop` in a terminal whenever dop needs it. The socket is mode
0660 with `--group`, else 0600 (only you). It works only while the helper runs; when it does not, the credential shows
**helper offline**, and Credential checks says *helper offline → gh · github.com · anna-dev unavailable*.

dop learns the socket from `DOP_PERSON_HELPER=unix:///run/dop-person/anna.sock`. With `dop local up` (the release way):

```sh
dop local up --helper-socket /srv/dop-helper/anna.sock      # writes compose.helper.yaml; '' removes it
```

It mounts only the socket's folder into core (never your home folder) and adds its group: `group_add` with Docker; with
Podman the folder is relabelled for SELinux (`:z`) and the container keeps the user's groups. By hand, with Podman:

```sh
podman run … \
  -v /srv/dop-helper:/run/dop-person:z \
  --group-add keep-groups \
  -e DOP_PERSON_HELPER=unix:///run/dop-person/anna.sock \
  <dop core image>
```

Rootless Podman maps users: if the folder's group does not reach the container, run the container with
`--userns=keep-id` (the container's uid is dop's own user) and keep `--group-add keep-groups`; check with
`podman exec <core> ls -l /run/dop-person`.

### b) Store a copy in dop

When dop cannot reach a helper of yours, `dop connect` offers to store copies instead (or give `--copy`): the values
are read in your terminal, as you, sent once to dop and stored encrypted with its connections. dop checks a copy now
and then (one GET of the account, every six hours) and at its end date when the source said one. When GitHub,
GitLab or Bitbucket refuses it (401, 403) or the date has passed, the Inbox says **"GitHub sign-in no longer works:
run dop connect again"**, and Credential checks fails for it. `dop connect` again stores the new value in the same
credential.

**Default:** by reference when dop reaches a helper of yours (`DOP_PERSON_HELPER` is set); otherwise dop connect asks
before it stores a copy.

### c) Run dop as yourself

When dop is only for you on your own machine, the simplest is `dop local up --native` ([laptop.md](laptop.md#native)):
core runs as you, outside a container, and reads your sign-ins straight from your home folder, so a token gh rotates
is followed. Agents' commands still run only in containers.

## An encrypted credentials file

When dop runs as another user, or in rootless Podman, and no helper of yours can run (a laptop you close, a machine
where you cannot share a socket), take the sign-ins to dop as a file only you can open:

```sh
dop connect --export ~/dop-credentials          # as yourself: pick the sign-ins, a password twice
dop local up --creds-file ~/dop-credentials     # the file read-only into core; '' removes it
```

- **The file.** One header line and the encrypted part. The key comes from your password through scrypt
  (N = 2^17, r = 8, p = 1, a 32-byte random salt); the items are sealed with AES-256-GCM (a random 96-bit nonce) and
  the header is its additional data, so a changed header fails like a wrong password. The header says the version,
  when it was made and **how many** sign-ins it holds; their names are encrypted too, unless you give
  `--public-metadata` (then the names and end dates, never a value, can be read without the password). The password
  needs at least 12 characters; `--password-stdin` reads it from a pipe. The file is written 0600.
- **Locked at start.** Core starts with the file locked: a banner on every page and the Inbox card **Credentials
  file locked — enter password**. Only a person signed in with a one-time code (in the browser, or a paired device)
  unlocks it; an API token, MCP or an agent gets 403, and so does everybody with `--no-auth`. The password is taken
  only over HTTPS or from 127.0.0.1. One try every 2 seconds; after 5 wrong passwords it stays locked for 15 minutes.
  A wrong password is told apart from a right one only by the failed tag check of AES-GCM.
- **In memory only.** Once unlocked, the values live in core's memory: never on disk, in a log (each value is added
  to the redactor at once) or a backup (they are not in the data folder at all). **Lock now** (Settings → Health)
  forgets them; so does a restart, and, when you set it, **Lock by itself** after a time without use (off by
  default).
- **As credentials.** At the first unlock each sign-in becomes a Credential of the profile with
  `source: { file: <name of the file>, item: <id> }`: read-only in git until you allow writing per repository, as
  every reference. While the file is locked such a credential is unavailable ("credentials file … is locked" in
  Credential checks).
- **When one stops working.** dop checks each value (one GET of the account, every six hours). A 401 or 403, or the
  end date the source gave passing, makes the Inbox card **export again: dop connect --export --update <file>**.
  `--update` reads the old file (its password), keeps each sign-in's id, so the credentials stay as they are, and
  keeps the date it was made; Lock now and unlock again to load it.

Inside a container the file is mounted at `/run/dop-creds/<name>`, read-only (`compose.creds.yaml`): `group_add`
with the file's group under Docker; with Podman it is relabelled for SELinux (`:z`) and the container keeps the
user's groups. Core's user reads it through the group: `chmod 640` the file when its group is not yours alone.

What it does not protect against: someone who can read the file **and** guess the password offline (scrypt makes
each guess cost ~100 ms and 128 MiB, so pick a long password); someone who can read core's memory while it is
unlocked (root, or dop's own user on that machine); a person with a code who unlocks it: they can then use the
sign-ins through dop's tools, as with any credential.

## API

All under `/api/cli-creds`; the writes need a person signed in with a code (`403` for a token, MCP or an agent).

| Call | What |
|---|---|
| `GET /api/cli-creds[?fresh=1]` | the findings with their state, the open cards, who dop runs as, the note, the person's helper (online or not), stale copies |
| `GET /api/cli-creds/states` | per credential: source, reference or copy, gone, helper offline, no longer works, write count, reach summary |
| `GET /api/cli-creds/reach?credential=<name>[&fresh=1]` | what it reaches (GET calls only) |
| `POST /api/cli-creds/scan` | ask the CLIs again, also those whose keychain said no |
| `POST /api/cli-creds/connect` `{ ids, copy? }` | Credentials by reference (`copy`: those to store as copies) |
| `POST /api/cli-creds/dismiss` `{ ids, how: later\|never }` · `/undo` `{ ids }` | Not now, Never, and back |
| `POST /api/cli-creds/copy` `{ credential }` | Store a copy of a reference |
| `POST /api/cli-creds/write` `{ credential, repos }` | the repositories git may push to |
| `POST /api/cli-creds/upload` `{ items, values }` | dop connect's stored copies |
| `POST /api/cli-creds/verify` | check the stored copies now |

| `GET /api/creds-file` | the credentials file: locked, the count, the names once unlocked (or when public), tries left, the idle lock, stale items |
| `POST /api/creds-file/unlock` `{ password }` | a person signed in with a code, over HTTPS or 127.0.0.1; `429` while locked out or too soon |
| `POST /api/creds-file/lock` | Lock now (anyone signed in but a seat) |
| `POST /api/creds-file/settings` `{ idleMinutes }` | the idle lock: 0 (off) or 5 to 1440 |

`DOP_CLI_CREDS=off` turns the scan at start off.
