#!/bin/sh
# Install `dop`, one binary: dop on this machine (`dop local up`) and the terminal client of a remote dop
# (docs/laptop.md, docs/tui.md):
#   curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh
# Downloads the binary for this machine, checks it against SHA256SUMS, puts it in ~/.local/bin (or $DOP_BIN_DIR).
# Set DOP_VERSION to pick a version (default: latest). DOP_BASE=https://github.com/<owner>/<repo>/releases/download
# takes the files from GitHub releases instead.
#
# Everything runs from main() on the last line: a download cut short defines nothing and runs nothing.
set -eu

main() {
  BASE=${DOP_BASE:-https://registry.hypersurgery.dev/dop/releases/download}
  VERSION=${DOP_VERSION:-latest}
  DIR=${DOP_BIN_DIR:-$HOME/.local/bin}
  command -v curl >/dev/null 2>&1 || { echo "dop: curl is needed" >&2; exit 1; }

  os=$(uname -s); arch=$(uname -m)
  case "$os" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo "dop: no build for $os" >&2; exit 1 ;; esac
  case "$arch" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) echo "dop: no build for $arch" >&2; exit 1 ;; esac
  file="dop-$os-$arch"

  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  if [ "$VERSION" = latest ]; then
    # GitHub keeps the newest release at …/releases/latest/download/<file>
    case "$BASE" in https://github.com/*/releases/download) latest="${BASE%/download}/latest/download/VERSION" ;; *) latest="$BASE/latest/VERSION" ;; esac
    VERSION=$(curl -fsSL "$latest" | tr -d ' \r\n')
  fi
  case "$VERSION" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) echo "dop: the version '$VERSION' is not a version (a wrong page?); nothing installed" >&2; exit 1 ;;
  esac
  echo "dop $VERSION for $os-$arch"
  curl -fsSL -o "$tmp/$file" "$BASE/v$VERSION/$file"
  curl -fsSL -o "$tmp/SHA256SUMS" "$BASE/v$VERSION/SHA256SUMS"
  want=$(grep " $file\$" "$tmp/SHA256SUMS" | cut -d' ' -f1 || true)
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$file" | cut -d' ' -f1); else got=$(shasum -a 256 "$tmp/$file" | cut -d' ' -f1); fi
  [ -n "$want" ] && [ "$want" = "$got" ] || { echo "dop: checksum mismatch for $file (want $want, got $got); nothing installed" >&2; exit 1; }
  mkdir -p "$DIR"
  install -m 755 "$tmp/$file" "$DIR/dop"
  # not notarized: a quarantine flag (a browser download, some tools) would stop it on macOS
  if [ "$os" = darwin ]; then xattr -d com.apple.quarantine "$DIR/dop" 2>/dev/null || true; fi
  echo "installed $DIR/dop ($("$DIR/dop" version 2>/dev/null || echo "$VERSION"))"
  case ":$PATH:" in
    *":$DIR:"*) ;;
    *) rc="$HOME/.profile"; case "${SHELL:-}" in */zsh) rc="$HOME/.zshrc" ;; */bash) rc="$HOME/.bashrc" ;; esac
       echo "add it to your PATH:  echo 'export PATH=\"$DIR:\$PATH\"' >> $rc && . $rc" ;;
  esac
  echo "next:  dop local up --discover    (dop on this machine, with Docker: docs/laptop.md)"
  echo "   or:  dop login https://<your dop address>    (the terminal app of a dop elsewhere)"
}

main "$@"
