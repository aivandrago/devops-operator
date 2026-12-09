# Running for real on macOS

This is the setup for real work on a Mac:
- core runs from source, so it reads the Keychain through the keyring bridge;
- each ticket's commands run in Docker workers;
- the workers' traffic goes through core's egress proxy.

The example is the first real run: P5 (red CI → fix → PR) on one sandbox repository.

```
 Keychain ── keyring bridge (LaunchAgent) ──┐
                                            ▼
 browser ── 127.0.0.1:8770 ── core (serve, from source) ── docker-proxy (host) ── Docker Desktop / OrbStack
                                    ▲ egress proxy 127.0.0.1:3128                   │
                                    └──── egress relay (container) ◄── worker (internal network dop-workers)
```

**You need:**
- Node ≥ 22.13
- Go ≥ 1.22, for the bridge: `brew install go`
- Docker Desktop or OrbStack
- a Claude subscription
- a GitHub App, see step 3

## 1. Build

```sh
git clone https://github.com/aivandrago/devops-operator.git ~/devops-operator && cd ~/devops-operator
npm ci && npm run build
alias dop="node $HOME/devops-operator/packages/cli/dist/main.js"     # put it in ~/.zshrc too
mkdir -p -m 700 ~/.devops-operator/run
```

## 2. The keyring bridge

The bridge is the only process that reads root secrets. It answers only for the items in its allow file.

```sh
(cd keyring && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ~/.devops-operator/devops-operator-keyring .)
cat > ~/Library/LaunchAgents/dev.devops-operator.keyring.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.devops-operator.keyring</string>
  <key>ProgramArguments</key><array>
    <string>$HOME/.devops-operator/devops-operator-keyring</string>
    <string>-socket</string><string>$HOME/.devops-operator/run/keyring.sock</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>$HOME/.devops-operator/keyring.log</string>
</dict></plist>
EOF
launchctl load ~/Library/LaunchAgents/dev.devops-operator.keyring.plist
```

The socket path is set explicitly, because a LaunchAgent and your terminal may not see the same `$TMPDIR`. Core gets
the same path with `--keyring`.

## 3. The GitHub App and its key

1. Create the App at https://github.com/settings/apps/new:
   - Webhook: off.
   - Repository permissions: Contents read/write, Pull requests read/write, Actions read, Checks read.
   - Where it can be installed: only on this account.
2. Generate a private key.
3. Install the App on the sandbox repository only.

Then store the key in the Keychain and remove the file:

```sh
dop secret set sandbox gh-app-key --stdin < ~/Downloads/<app>.private-key.pem
rm ~/Downloads/<app>.private-key.pem
```

- `security` keeps one line, so the key is stored as `base64:…`, and the broker decodes it.
- `secret set` also adds `sandbox/gh-app-key` to the bridge's allow file.

The Claude subscription token stays in the Keychain too, never in a file:

```sh
claude setup-token        # prints a token
security add-generic-password -U -s devops-operator/claude -a "$USER" -w   # paste it at the prompt
```

## 4. The resources

```sh
cp -R examples/sandbox ~/dop-sandbox
```

- In `~/dop-sandbox/sandbox.yaml`, set `appId` to your App ID.
- If your sandbox repository has another name, change `repositories` too.
- `dop validate ~/dop-sandbox` must say "0 invalid".

## 5. Docker: the workers' network, the relay and the docker-proxy

```sh
docker pull ghcr.io/aivandrago/devops-operator-toolbox:latest
docker compose -f compose.host-core.yaml up -d             # the internal network dop-workers + the egress relay
```

In a second terminal, keep the docker-proxy running. It is the only thing that talks to Docker, and it creates only
hardened workers of the toolbox image:

```sh
dop docker-proxy --listen ~/.devops-operator/run/docker.sock \
  --upstream ~/.docker/run/docker.sock \
  --image ghcr.io/aivandrago/devops-operator-toolbox:latest --workspace sandbox --network dop-workers
```

With OrbStack, the upstream socket is `~/.orbstack/run/docker.sock`.

## 6. Core

```sh
export CLAUDE_CODE_OAUTH_TOKEN=$(security find-generic-password -s devops-operator/claude -w)
D="--agents $HOME/dop-sandbox --data $HOME/dop-data --ws sandbox"
dop api user add <you> --roles platform-lead $D           # once: an otpauth:// link for your authenticator app
dop doctor $D --keyring ~/.devops-operator/run/keyring.sock --docker ~/.devops-operator/run/docker.sock \
  --worker-network dop-workers --egress 127.0.0.1:3128 --egress-url http://egress:3128
dop serve $D --keyring ~/.devops-operator/run/keyring.sock --docker ~/.devops-operator/run/docker.sock \
  --worker-network dop-workers --egress 127.0.0.1:3128 --egress-url http://egress:3128
```

`doctor` must show `ok` for model, workers, egress and keyring. Open http://127.0.0.1:8770 and sign in.

## 7. The ticket

Break the sandbox's CI, so a commit on `main` makes `npm test` fail. Then, in a third terminal:

```sh
dop task new SBX-1 "CI is red on main in <owner>/devops-operator-sandbox: please fix" --queue $D
```

What happens:
- The coordinator picks P5 and plans.
- The CI fixer's worker clones the repository, reads the failing run's log, finds the cause, makes the fix and runs
  the tests.
- It pushes a branch and opens a PR.
- With `autonomy: assisted`, each writing step waits for you in the Inbox.
- The PR is yours to merge.

**What to check afterwards:**
- In the ticket's history (the task page, or `dop task show SBX-1 $D`), every command shows its server, tier and exit
  code. `dop audit verify <state.db>` checks the audit's hash chain.
- No token appears anywhere.
- `docker ps -a --filter label=devops-operator.workspace` is empty after the ticket ends.

## Stopping

- `Ctrl-C` in the serve and docker-proxy terminals.
- `docker compose -f compose.host-core.yaml down`.
- The bridge keeps running as a LaunchAgent: `launchctl unload ~/Library/LaunchAgents/dev.devops-operator.keyring.plist` stops it.

## Known limits

- **Who can read the key.** `security` writes the item, and the bridge reads it through `security`. So any program of
  yours that runs `security` can read it as well. The ACL that trusts only the bridge binary comes later.
- **The docker-proxy and core run as you.** On a Mac they protect against a ticket's commands, not against another
  program of your own account.
