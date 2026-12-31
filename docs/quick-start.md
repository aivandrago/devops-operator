# Quick start

From nothing to a first ticket in dry-run, on your own machine, with one `dop` binary and Claude. Nothing is built:
the binary pulls dop's released images. Step by step, with Discover and what each step does: [laptop.md](laptop.md).
For a server or a cluster: [install.md](install.md); what is needed first: [requirements.md](requirements.md).

You need Docker (OrbStack, Docker Desktop, or Docker Engine with the compose plugin) and Claude Code, signed in.
The example user name is `alice`; use your own.

## 1. The binary

```sh
curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh    # checks SHA256SUMS, installs to ~/.local/bin
dop version
```

## 2. Claude

```sh
claude setup-token                       # prints a long-lived token of your subscription
read -s CLAUDE_CODE_OAUTH_TOKEN          # paste the token, Enter (it is not shown)
export CLAUDE_CODE_OAUTH_TOKEN
```

## 3. Start it

```sh
dop local up --discover --solo-owner alice
dop local admin api user add alice --roles platform-lead     # an otpauth:// link for your authenticator app, shown once
dop local admin doctor                                       # one line per check, with the fix
```

The first start pulls the images (a minute or two). `--solo-owner alice` lets you, the one person of this install,
approve your own changes.

## 4. Sign in

Open http://127.0.0.1:8770 and sign in with your name and the 6 digits from the authenticator. **Connections →
Add → Suggested from this machine** offers the sign-ins dop found; approve them in **Inbox → Needs you**.

## 5. A first ticket

```sh
dop local run task new TEST-1 "Check what is visible in the cluster"
```

It shows in the Inbox. Everything starts in **dry-run**: Claude triages and plans, reads what it may read, and
changes nothing outside. A W1 step waits for your approval. [first-ticket.md](first-ticket.md) walks through a ticket.

## Then

- Leave dry-run when the plans look right: `autonomy` in the Policy; that change is W1.
- Stop it: `dop local down` (`-v` also removes its data).
- Connect your tracker and chat: Connections → Every sign-in ([settings.md](settings.md)).
- Backups: [backup.md](backup.md). Upgrades: [upgrade.md](upgrade.md). What leaves the machine:
  [data-flow.md](data-flow.md). Removing it: [uninstall.md](uninstall.md).
