# Run dop on your laptop, with the access you already have

Do this as the laptop user who already has Claude Code, `gh`, `aws`, `gcloud`, `kubectl`, `~/.ssh/config` and MCP
servers set up. dop finds those sign-ins itself ([Discover](discover.md)) and offers to connect them. It never copies
your passwords, keys or tokens: each time a step needs one, your own CLI hands it out.

Nothing is built on your machine: you download one `dop` binary, and it pulls dop's released images (amd64 and
arm64). No clone, no Node, no npm.

The example user name below is `alice`; use your own (letters, digits, `.`, `_`, `-`).

## 0. What you need

- A container engine, running: OrbStack (`brew install orbstack`), Docker Desktop, Docker Engine with the compose
  plugin, or [Podman](#podman) (also for a second user of a Mac, without admin rights).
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
2. **Connections → Add → Suggested from this machine**: what dop found, by group (clouds, Kubernetes, code hosting, trackers,
   SSH, registries, Claude Code MCP servers).
3. Tick what you want → **Propose**. Safe items are ticked already. Admin-looking items are not: dop suggests a
   read-only one instead.
4. The same Inbox card lists the sign-ins of your CLIs (gh, glab, git's credential helper, `~/.netrc`): **Connect
   selected** makes credentials that refer to them, read-only until you allow write per repository
   ([cli-credentials.md](cli-credentials.md)). dop under another user than you (a second account, Podman under a
   service user): run `dop connect` in your own terminal instead.
5. **Inbox → Needs you**: approve your proposals with **Approve my own change**: one click, nothing to type (the
   audit records a self-approval).

The first task:

```sh
dop local run task new TEST-1 "Check what is visible in the cluster"
```

It shows in the Inbox. Everything starts in dry-run: dop reads and plans, and changes nothing.

## Every day

| | |
|---|---|
| start again (after a reboot, or with a new token) | `dop local up` |
| a newer dop | `dop local update` (`--check` first to read what changes; [upgrade.md](upgrade.md)) |
| logs · containers | `dop local logs -f core` · `dop local ps` |
| is it running | `dop local status` |
| stop | `dop local down` |
| remove everything, data too | `dop local down -v` |

Your own changes to the compose setup (more environment, another port mapping) go in `compose.override.yaml` in
`dop local dir`: it is read last and never overwritten. `dop local up --help` lists every flag (`--no-auth`, `--port`,
`--pull`, `--paths`, `--add-path`).

## If something is wrong

- **`gh` keeps its token in the system keychain** (marked "Keychain only"): a container cannot reach it. Sign in to
  GitHub inside dop once (Connections), or switch gh to its own file: `gh auth login --insecure-storage`.
- **MCP servers you signed in to with OAuth** (Atlassian, Slack, Linear…): sign in to them again in dop.
- **macOS says the binary cannot be opened:** it is signed ad hoc, not notarized; the install script already removes
  the quarantine flag, a browser download needs `xattr -d com.apple.quarantine ~/.local/bin/dop` once.
- **A mirror of the images:** `DOP_REGISTRY=<registry>/<prefix> dop local up` (the same image names), see
  [Releases](release.md).
- **`dop local up` says what is missing** (no engine, no compose, the daemon or the Podman machine not running,
  another user's Docker) and the command that fixes it; see [Podman](#podman) for the second-user case.
- More: [Discover](discover.md), [Install](install.md), [Sign-in](sign-in.md), [Settings](settings.md).

## Native

```sh
curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh -s -- --full   # the full dop, Node.js 22.13 or newer
dop local up --native
```

Core (and the dashboard) runs as a process of yours, with no core container. It reads your sign-ins straight from
your home folder: a gh token that rotates is followed, and the keychain-only sign-ins work as well. The first start
says it plainly: *native: dop core can read your home folder; only signed-in sources you tick are used.*

- **Agents' commands still run only in containers**, the toolbox workers, in a container engine of your own user:
  rootless Podman first (per user, no root), else Docker when your user has it. A native dop never runs a command on
  this machine itself. With no engine core still starts: chat agents work, sandbox agents are off, and Settings →
  Health and `dop local admin doctor` say why. `--engine docker|podman` picks one. The Docker group is as good as
  root on Linux: whoever may use the system Docker's socket can become root, so rootless Podman is the better choice.
- **It needs the full dop**: the single binary has no core, and says so. `install.sh --full` (or `DOP_FULL=1`)
  installs the full dop of a release, with no checkout and no build: the package for your machine
  (`dop-full-<version>-<os>-<arch>.tar.gz`, the built packages and their production dependencies) is checked against
  the release's `SHA256SUMS` (and its signature with cosign, when cosign is here), unpacked in
  `~/.local/share/dop/<version>` (or `$DOP_FULL_DIR/<version>`), `~/.local/share/dop/current` points at it and
  `~/.local/bin/dop` links to its launcher, which runs it with the Node of this machine (22.13 or newer; it says so
  when Node is missing or too old; `DOP_NODE=<path>` picks another node). A single binary that was in
  `~/.local/bin/dop` stays as `dop.binary`. A checkout with `npm ci && npm run build` works too.
- **The same folder.** Its data, the key of its stored connections, its log (`core.log`) and the copy of dop it runs
  are under `native/` in `dop local dir`. `dop local status`, `logs [-f]`, `down`, `admin …`, `run …` and `update` work
  the same as with containers. `dop local update` of the full dop of `install.sh --full` takes the new full package
  first (checked the same way, unpacked beside the old one), then updates core with it: a backup, the swap, the
  check, and back by itself to the copy of before when the new one does not come up, as with the containers (and
  `current` back to the old package). From a checkout, update the checkout first (`git pull && npm ci && npm run
  build`), then `dop local update`.
- **`--install`** starts it with your session: a systemd `--user` unit (Linux; put `CLAUDE_CODE_OAUTH_TOKEN=…` in
  `~/.config/dop/claude.env`, mode 600) or a launchd agent (macOS). `--uninstall` removes it. `--container` goes back
  to the container way; the native data stays.
- macOS and Linux.

`dop local up` with no flags says the one way that suits this machine: `--native` when dop runs as you; when it runs
as another user or in Podman, an [encrypted credentials file](cli-credentials.md#an-encrypted-credentials-file) or
your own [helper](cli-credentials.md#a-keep-as-a-reference-your-own-helper).

### The store

A dop of `dop local up`, with containers or `--native`, keeps its whole state (tasks, audit, knowledge, resources,
people, stored connections) in its embedded store and makes a [backup every
day](backup.md#the-embedded-store-a-backup-every-day).

- **A dop from before this kept its state in SQLite. It starts empty**: nothing is moved, `dop local up` says so once, and
  the old files stay as they are.
- The key of the stored connections is a file of its own, outside the store and its backups: keep a copy of it.
- Commands work while core runs: core does them itself, over a socket only you can open (`.core.sock` in the data
  folder). That is `dop local admin api …`, `… doctor` and `… config …`, and `dop source token …`, `connection …`,
  `operators …`, `findings …` and `task new`. What they save is in force at once. The other `dop task` commands that
  change a task (`approve`, `retry`, `run`…) need core stopped with this store; the dashboard does the same things.
- Renaming a profile: the new name in the Workspace, the old one in `spec.aliases`, start core again.
  A copy of the store from before is kept in the backup folder, or in the profile's folder without one:
  `<old>-before-rename-<new>-<time>`. Delete it once the renamed profile is checked.
- A dop older than this feature cannot open it: `dop local update` keeps a backup, but do not go back to 1.8.0.

### Local folders

```sh
dop local up --native --workspace-dir ~/src/infra --workspace-dir ~/notes:rw
```

Each folder is in every worker at `/work/local/<name>`, **read-only** unless you give `:rw` or tick **read-write** on
Connections → Code & repositories (only for the folders the command line gave, the same rule as git repositories). In the
worker the files are yours: Podman runs it with `--userns=keep-id` and relabels for SELinux (`:z`), Docker with
`--user <your uid>:<your gid>`. dop refuses the home folder itself (see `--whole-home` below), a folder above it, a
folder of another user, and anything outside your home folder unless you give `--outside-home`. A startup file inside
a read-write folder stays read-only (see the list below).

## dop under a second user on a laptop

To keep dop away from your own account, give it a user of its own (`dop`) and run it there:

```sh
sudo useradd -m dop               # Linux; on macOS: System Settings → Users & Groups → a Standard user
sudo -iu dop                      # or sign in as dop
dop local up --native             # as dop: core and its workers belong to dop, nothing of yours is read
```

- The workers run in the container engine **of the user dop runs as**: rootless Podman of `dop` (Linux:
  `loginctl enable-linger dop` and `systemctl --user enable --now podman.socket` as dop; macOS: its own Podman
  machine, see [A second user of a Mac](#a-second-user-of-a-mac)), or Docker when that user has it.
  `dop local admin doctor` checks that the engine answers for this uid.
- Your sign-ins stay in your account: share them with `dop connect` in your own terminal, by reference through your
  helper, or as an [encrypted credentials file](cli-credentials.md#an-encrypted-credentials-file).
- Commands never run on the machine itself: without an engine sandbox agents are off (Health says why).

### A dedicated dop user

When the user dop runs as is **only** for dop, its whole home can be the agents' environment:

```sh
dop local up --native --whole-home [--whole-home-rw <subfolder>]…
```

- That home goes into every worker at `/work/home`, **read-only**, with its sign-ins: `~/.ssh`, `~/.config/gh`,
  `~/.aws`, `~/.kube`, `~/.docker`, `~/.netrc` (the tools inside are pointed at them). A subfolder given with
  `--whole-home-rw` is read-write; the home folder itself and `~/.ssh` never are.
- The user is the boundary: give it **scoped** sign-ins only, a fine-grained GitHub token for the repositories it
  needs, a read-only AWS role, a kube context with a narrow role. Nothing of the person's own account belongs there.
- Nothing waits for a person: sandbox agents start at once. The Inbox and Settings → Health show, as information,
  what agents get: *GitHub (account, scopes), AWS profiles, kube contexts, ssh keys (count and fingerprints)*. Got it
  hides the Inbox card; the list stays in Health. When the set changes (a new sign-in, key or profile), the log and
  Health say what was added or is gone, and the card comes back; agents do not wait for it.
- It notes, without blocking anything, when the home looks like a person's: browser profiles in it, the first user
  of the machine (uid 1000 on Linux, 501 on macOS), or a member of sudo, admin or wheel.
- To make agents wait for a person instead, set it in the Policy:

  ```yaml
  kind: Policy
  spec:
    wholeHome:
      confirm: true      # default false
  ```

  Then, before the first sandbox agent starts, a person signed in with a code types the user's name in the Inbox to
  confirm the list (an API token, MCP or an agent cannot), and after each change of the set it asks again and agents
  wait.
- Commands still go only through the tool servers' allow-lists, the approvals of W1 tools and the deny rules.
- Always read-only, also inside a read-write subfolder: `.bashrc`, `.bash_profile`, `.bash_login`, `.bash_logout`,
  `.profile`, `.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`, `.zlogout`, `.pam_environment`, `.xprofile`,
  `.xsessionrc`, `.xinitrc`, `.gitconfig`, `.config/git`, `.config/fish`, `.config/autostart`,
  `.config/systemd/user`, `.config/environment.d`, `.local/share/systemd/user`, `Library/LaunchAgents`,
  `.ssh/authorized_keys`, `.ssh/config`, `.ssh/rc`, `.ssh/environment`.
- The audit says that the whole home was there for each task (`worker.whole-home`). **Which file a command read is
  not recorded**: dop does not see file reads inside a worker. Count on every sign-in of that home being usable by
  any sandbox agent.

`--whole-home` is kept for the next `up`; `--no-whole-home` turns it off.

## Podman

dop runs on Podman as well as on Docker. `dop local up` picks the engine: `--engine docker|podman`, else
`DOP_CONTAINER_ENGINE`, else the one the last `up` used, else the first that works (Docker whose daemon answers, then
Podman). It says which one in the line `engine: …`, and `down`, `ps`, `logs`, `admin`, `run` and `dop discover` use the
same. `--engine auto` finds one again.

Compose is always Docker Compose v2, talking to Podman's API socket: `podman compose` when its provider is
docker-compose, else `docker-compose` (or the `docker compose` plugin) with `DOCKER_HOST` at Podman's socket. The
Python `podman-compose` is refused: it runs dop's compose files differently.

### A second user of a Mac

OrbStack and Docker Desktop run for the macOS user who started them: another user of the same Mac does not see them
(`dop local up` says "the Docker here belongs to another user"). Podman runs a small Linux machine for each macOS user,
and needs no admin rights when it is unpacked into your own folder:

```sh
# Podman from its release package, into ~/opt/podman (no installer, no sudo). Apple Silicon; on an Intel Mac take the
# package its releases page offers for Intel, and docker-compose-darwin-x86_64 below
mkdir -p ~/opt && cd ~/opt
curl -fsSLo podman.pkg https://github.com/containers/podman/releases/latest/download/podman-installer-macos-arm64.pkg
pkgutil --expand-full podman.pkg podman-pkg && mv podman-pkg/podman.pkg/Payload/podman ~/opt/podman && rm -rf podman.pkg podman-pkg
mkdir -p ~/.config/containers
printf '[engine]\nhelper_binaries_dir = ["%s/opt/podman/bin"]\n' "$HOME" >> ~/.config/containers/containers.conf
echo 'export PATH="$HOME/opt/podman/bin:$PATH"' >> ~/.zprofile && export PATH="$HOME/opt/podman/bin:$PATH"

# Docker Compose v2 for Podman, into ~/.local/bin (skip it if `docker-compose version` already works)
mkdir -p ~/.local/bin
curl -fsSLo ~/.local/bin/docker-compose https://github.com/docker/compose/releases/latest/download/docker-compose-darwin-aarch64
chmod +x ~/.local/bin/docker-compose

# your machine, once; after a restart of the Mac only `podman machine start`
podman machine init --cpus 4 --memory 4096
podman machine start

dop local up --engine podman --discover --solo-owner alice
```

With admin rights, the Podman installer package or `brew install podman docker-compose` do the same. If `podman
machine start` suggests `sudo podman-mac-helper install`: not needed, dop talks to the machine's own socket.

### Linux, rootless

```sh
sudo apt install podman docker-compose-v2        # Fedora: sudo dnf install podman docker-compose
systemctl --user enable --now podman.socket       # the API socket docker compose talks to
loginctl enable-linger "$USER"                    # optional: the containers keep running after you sign out
dop local up --engine podman --discover --solo-owner alice
```

### What differs on Podman

- The host helper's socket volume gets `:z` (Podman's machine and Fedora run SELinux), so core and the helper share it.
  docker compose warns "mount of type `volume` should not define `bind` option" for it at `up`: harmless, the label
  is passed on.
- Your files mounted into the host helper stay readable as you: on macOS the machine shares /Users as your user;
  rootless on Linux the helper runs as uid 0 of its user namespace, which is you on the host, still without any
  capability.
- `host.docker.internal` (compose.host-core.yaml) works: Podman 5 and newer map it next to `host.containers.internal`.
- Workers (compose.workers.yaml, in a checkout): the docker-proxy mounts the engine's socket. With Podman, name
  Podman's socket as its machine sees it, give the docker-proxy the socket's group, and let it past SELinux (the socket
  is labelled for your user, not for containers), in `compose.override.yaml` of the checkout:

  ```yaml
  services:
    docker-proxy:
      security_opt: ["no-new-privileges:true", "label=disable"]
  ```

  ```sh
  DOP_DOCKER_SOCK=/run/user/$(podman machine ssh id -u)/podman/podman.sock DOCKER_GID=0 \
    dop local up --engine podman -f compose.yaml -f compose.workers.yaml -f compose.override.yaml
  ```

  (Linux rootless: `DOP_DOCKER_SOCK=$XDG_RUNTIME_DIR/podman/podman.sock`.)
- The other compose files run unchanged: compose.no-auth.yaml, compose.pollers.yaml (core's healthcheck gates the
  pollers), compose.pollers-proxy.yaml (with workers), compose.keyring.yaml's one-shot `own-volumes`.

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
