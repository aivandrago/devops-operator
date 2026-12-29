# The `dop` command

One name for everything: the product is **DOP Operator**, the command is `dop`. The same `dop` runs dop's own
processes in its containers and pods, looks after an install, and is the terminal client of a remote dop.

There are two builds of it:

- **The full `dop`**: the npm package of this repository and the `dop` image. Every command below.
- **The client `dop`**: one small binary for macOS and Linux (`curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh`,
  [tui.md](tui.md)). Only the client commands and `dop discover --print`; any other command prints
  `this is the client build; install the full dop: <link>` and exits with 2.

## The tree

```text
dop                                      the terminal app (client build: same as dop tui)
├── login <address> [--name <context>] [--device <name>] [--no-browser]
├── logout [<context>]
├── whoami [<context>]
├── tui [<context|address>] [--screen <name>]
├── contexts
├── use <context>
├── profile export|import <profile> …
├── knowledge export|import|imports|undo <profile> …   facts and learned items, JSON or Markdown
├── cluster add|list|remove …            other clusters through the DOP Cluster Agent
├── discover [--print] [--json] [--paths <ids>] [--add-path <path>]
│                                        client build: --print only
├── connect [<context>] [--copy|--reference] [--yes] [--only <id,…>]
│                                        your CLI sign-ins for a dop that runs as another user (cli-credentials.md)
├── connect --export <file> [--update] [--password-stdin] [--public-metadata]
│                                        the picked sign-ins as an encrypted file (dop local up --creds-file)
├── helper [--socket <path>] [--group <name>] [--install|--uninstall]
│                                        your own helper for dop connect; full dop only, both
├── version [--json]
├── update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge]   the single binary to a new release
│
├── get <dir> [kind] [name] [-o json]    resources of a folder
├── task new|list|show|approve|reject|run|resume|tick …
├── source token <name> [--rotate|--revoke]
├── operators ls|on|off <name>
├── kube token-manifest <ns>/<sa> …
├── connection ls|set|test|rm …
├── findings [--scan]
│
├── server                               dop's own processes, in its containers and pods
│   ├── serve [--listen 127.0.0.1:8770] …    the core loop, the API and the dashboard
│   ├── poller --core <url> --token-file <f> --group <g>
│   ├── receiver --core <url> --token-file <f> --listen <h:p>
│   ├── toolbox pin [--image <ref>]
│   ├── docker-proxy --listen <socket> …
│   ├── egress-relay --listen <h:p> --to <h:p>
│   └── host-helper --listen <socket> …
│
├── admin                                looking after an install (its data folder, its store)
│   ├── doctor [--online] …
│   ├── backup [--out <file.tar.gz>]
│   ├── restore <file.tar.gz>
│   ├── migrate-store <state.db> [--dry-run] [--part p] [--force] [--json]
│   ├── store cluster-seed <state.db> [--dry-run | --verify] [--part p] [--from <dir>] [--json] · store cluster-status
│   ├── migrate-resources [--data <dir>] [--ws <profile>] [--dry-run] [--back] [--json]
│   ├── audit verify|export <state.db>
│   ├── secret set|rm|ls …
│   ├── validate <dir> [--json]
│   ├── schema [kind]
│   ├── config ls|show|apply|history|revert|approve …
│   ├── licence show|install|check …
│   ├── mcp --core <url> --token-file <f>
│   └── api user|token|machine …          people, API, poller and MCP tokens
│
└── local                                dop on this machine
    ├── up [--discover] [--dry-run] [-f <compose file>]… [--creds-file <file>]
    ├── up --native [--install|--uninstall] [--workspace-dir <path>[:rw]]… [--whole-home [--whole-home-rw <sub>]…]
    │                                    core as a process of yours, agents in your own engine (docs/laptop.md#native);
    │                                    full dop only
    ├── status · down [-v] · logs [-f] · ps · admin … · run …
    └── update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge]   to a new release, back by itself
                                         if it fails (docs/upgrade.md)
```

`dop <group>` alone, or `dop <group> --help`, prints that group's part of `dop help`.

In the image the entry point is `dop`, so a container or a pod gives only the words after it:

```yaml
# compose
command: ["server", "serve", "--listen", "0.0.0.0:8770"]
# Kubernetes
args: ["server", "poller", "--core", "http://dop-core-internal:8771", "--group", "intakes", "--token-file", "/op/token/token"]
```

and one-off commands run the same way: `docker compose run -T --rm core admin doctor`,
`kubectl -n $NS exec deploy/dop-core -- dop admin doctor`.

## Old names, for two releases

| Before | Now |
|---|---|
| `devops-operator <command>` | `dop <command>` |
| `devops-operator serve`, `dop serve` | `dop server serve` (also `poller`, `receiver`, `toolbox`, `docker-proxy`, `egress-relay`, `host-helper`) |
| `devops-operator doctor`, `dop doctor` | `dop admin doctor` (also `backup`, `restore`, `migrate-store`, `audit`, `secret`, `validate`, `schema`, `config`, `licence`, `mcp`, `api`) |
| `devops-operator up` | `dop local up` |
| `devops-operator login`, `get`, `task`, … | `dop login`, `dop get`, `dop task`, … (unchanged words) |

The old forms keep working for two releases. Each prints one line on stderr and then runs as before, so scripts and
manifests can move at their own pace:

```text
note: `dop serve` is now `dop server serve`; the old form works for two more releases (docs/cli.md)
note: `devops-operator` is now `dop`; the old name works for two more releases (docs/cli.md)
```

`devops-operator` stays installed beside `dop` (the npm package and the image have both) until then.

## Images and resources

| Before | Now |
|---|---|
| image `devops-operator` | `dop` (core: the full `dop`, the loop, the API and the dashboard) |
| image `devops-operator-toolbox` | `dop-toolbox` |
| image `devops-operator-db-runner` | `dop-db-runner` |
| image `devops-operator-host-helper` | `dop-host-helper` |
| image `dop-cluster-agent` | `dop-cluster-agent` (unchanged) |
| `apiVersion: devops-operator/v1alpha1` | `apiVersion: dop.hypersurgery.dev/v1alpha1` |

The images are published under the new names only; the old names get no new versions (the tags already published
stay where they are). The Kubernetes objects were already named `dop-*` and keep their names; the manifests label
them `app.kubernetes.io/name: dop` as well.

dop reads both apiVersions, as the new one, until v1: files and stored versions with the old one keep working, hash
and compare the same, and are written back (export, the editor, a save) with the new one. `dop admin
migrate-resources` rewrites what each profile's config.db holds (every version, with its hash); it keeps a copy of
each file it changes, `--dry-run` only counts, a second run finds nothing, and `--back` writes the old apiVersion
again before a rollback to a build from before the rename (which reads only the old one).

## Not renamed (yet)

- The repository and the npm workspace packages (`@devops-operator/core` and the others) keep their names: build and
  deploy tooling refers to them, and no one installs them on their own. Renaming the repository to `dop` is a later
  option; it needs the tooling that names it moved first.
- Labels dop puts on the containers and pods it starts (workers, db-runner: `app.kubernetes.io/name:
  devops-operator-worker`, `devops-operator-db-runner`, `devops-operator/role`): network policies select by them.
- Folders a running install already uses (the keychain bridge's socket and allow-list, the connections key) keep their
  paths, so an upgrade finds them.
