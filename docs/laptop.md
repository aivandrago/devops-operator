# Run dop on your laptop, with the access you already have

Do this as the laptop user who already has Claude Code, `gh`, `aws`, `gcloud`, `kubectl`, `~/.ssh/config` and MCP
servers set up. dop finds those sign-ins itself ([Discover](discover.md)) and offers to connect them. It never copies
your passwords, keys or tokens: each time a step needs one, your own CLI hands it out.

Nothing is built on your machine: you download one `dop` binary, and it pulls dop's released images (amd64 and
arm64). No clone, no Node, no npm.

The example user name below is `alice`; use your own (letters, digits, `.`, `_`, `-`).

## 0. What you need

- Docker, running: OrbStack (`brew install orbstack`), Docker Desktop, or Docker Engine with the compose plugin.
- Claude Code, signed in (`claude`).
- macOS (Apple Silicon or Intel) or Linux (x64 or arm64).

## 1. The `dop` binary

```sh
curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh
dop version
```

The script downloads `dop-<os>-<arch>`, checks it against `SHA256SUMS`, and puts it in `~/.local/bin` (it tells you
the line to add to your `PATH` if that folder is not on it yet). The same files are on the
[GitHub releases](https://github.com/aivandrago/devops-operator/releases) page.

## 2. See what dop would find (no network, $0)

```sh
dop discover --print    # the files that would be mounted, read-only (no Docker needed)
dop discover            # what this user is signed in to: names only (runs in dop's image, without network)
```

Never mounted: the keys in `~/.ssh` (only `~/.ssh/config` is read), `~/.claude/.credentials.json`, Claude transcripts
and browser profiles.

## 3. Claude

```sh
claude setup-token                       # prints a long-lived token of your subscription
read -s CLAUDE_CODE_OAUTH_TOKEN          # paste the token, Enter (it is not shown)
export CLAUDE_CODE_OAUTH_TOKEN
```

## 4. Start it (the first start pulls the images: a minute or two)

```sh
dop local up --discover --solo-owner alice
dop local admin api user add alice --roles platform-lead
```

`up` writes dop's compose files to `~/.local/share/dop/local` (`dop local dir` prints the folder), pulls the images
of this `dop` version and waits until http://127.0.0.1:8770 answers. `--discover` adds the host helper, the one
container that sees your config files, read-only. `--solo-owner alice` lets you, the one person of this install,
approve your own changes; it is kept for the next `up`.

The second command prints an `otpauth://…` link once. Open it in your authenticator app (1Password, Google
Authenticator…) or turn it into a QR code.

Check: `dop local admin doctor`. Every line is `ok` or says what to do; `solo` says "solo owner mode: on for alice".

## 5. Sign in and connect your access

1. Open http://127.0.0.1:8770 and sign in: your name and the 6 digits from the authenticator.
2. **Sources → + Add → Found on this machine**: what dop found, by group (clouds, Kubernetes, code hosting, trackers,
   SSH, registries, Claude Code MCP servers).
3. Tick what you want → **Propose**. Safe items are ticked already. Admin-looking items are not: dop suggests a
   read-only one instead.
4. **Inbox → Needs you**: approve your proposals with **Approve my own change (solo owner)**; it asks you to type the
   name of what you approve first.

The first task:

```sh
dop local run task new TEST-1 "Check what is visible in the cluster"
```

It shows in the Inbox. Everything starts in dry-run: dop reads and plans, and changes nothing.

## Every day

| | |
|---|---|
| start again (after a reboot, or with a new token) | `dop local up` |
| a newer dop | install the new binary (step 1), then `dop local up` |
| logs · containers | `dop local logs -f core` · `dop local ps` |
| stop | `dop local down` |
| remove everything, data too | `dop local down -v` |

Your own changes to the compose setup (more environment, another port mapping) go in `compose.override.yaml` in
`dop local dir`: it is read last and never overwritten. `dop local up --help` lists every flag (`--no-auth`, `--port`,
`--pull`, `--paths`, `--add-path`).

## If something is wrong

- **`gh` keeps its token in the system keychain** (marked "Keychain only"): a container cannot reach it. Sign in to
  GitHub inside dop once (Sources → Systems), or switch gh to its own file: `gh auth login --insecure-storage`.
- **MCP servers you signed in to with OAuth** (Atlassian, Slack, Linear…): sign in to them again in dop.
- **macOS says the binary cannot be opened:** it is signed ad hoc, not notarized; the install script already removes
  the quarantine flag, a browser download needs `xattr -d com.apple.quarantine ~/.local/bin/dop` once.
- **A mirror of the images:** `DOP_REGISTRY=<registry>/<prefix> dop local up` (the same image names), see
  [Releases](release.md).
- More: [Discover](discover.md), [Install](install.md), [Sign-in](sign-in.md), [Settings](settings.md).

## From source

To work on dop itself: clone it, and run `dop local up` inside the checkout. There it uses the checkout's
`compose.yaml` and builds the images (5–10 minutes the first time):

```sh
git clone https://github.com/aivandrago/devops-operator.git ~/dop && cd ~/dop
npm ci && npm run build
alias dop="node $HOME/dop/packages/cli/dist/main.js"
dop local up --discover
dop local admin api user add alice --roles platform-lead
```

For solo owner mode there, put `DOP_SOLO_OWNER: alice` under `services.core.environment` in `compose.override.yaml`
of the checkout: `dop local up` and the other `dop local` commands read it, as plain `docker compose` does. Outside the
checkout, the same `dop` runs the released images again.
