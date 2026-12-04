# devops-operator-keyring

This small host process is the only part of devops-operator that reads root secrets. It reads them from the OS keychain (SPEC §9.1.2).

- **One call.** Core asks for `devops-operator/<workspace>/<item>` with a JSON line on a unix socket:
  `{"op":"get","workspace":"acme","item":"aws-source","task":"PLAT-7"}` → `{"ok":true,"value":"…"}`
  A failure looks like `{"ok":false,"error":"not-allowed"}`. The other errors are `locked`, `not-found` and `bad-request`.
- **Allowed items only.** The bridge answers only for items listed in its allow file, one `<workspace>/<item>` per line. That file holds names, never values. `devops-operator secret set` maintains it.
- **No list call and no write call.** An agent, or core itself, cannot discover or add secrets through the bridge.
- **Owner-only socket.** The socket is mode 0600 in a folder with mode 0700. On Linux the peer must also be the same user (`SO_PEERCRED`).
- **Logging.** Every get is logged with the task key. Values are never logged.
- **Locked keychain.** When the keychain is locked the bridge answers `locked`. Core then fails closed: W0 and W1 steps wait.

Backends:
- **macOS:** the Keychain, through `security`. Give each item an ACL that trusts only this binary.
- **Linux:** the Secret Service (GNOME Keyring or KWallet), through `secret-tool`.
- **Windows:** later.

## Build

```
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o devops-operator-keyring .
```

The binary is about 3.7 MB, static, with no dependencies outside the Go standard library.

## Run

Defaults:
- socket: `$XDG_RUNTIME_DIR/devops-operator/keyring.sock`
- allow file: `~/.config/devops-operator/keyring-allow`

You can change both with `-socket` and `-allow`.

- **Linux:** [`devops-operator-keyring.service`](devops-operator-keyring.service) goes in `~/.config/systemd/user/`. Then run `systemctl --user enable --now devops-operator-keyring`.
- **macOS:** [`dev.devops-operator.keyring.plist`](dev.devops-operator.keyring.plist) goes in `~/Library/LaunchAgents/`. Then run `launchctl load` on it.
