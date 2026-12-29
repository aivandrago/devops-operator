#!/bin/sh
# Install `dop`, one binary: dop on this machine (`dop local up`) and the terminal client of a remote dop
# (docs/laptop.md, docs/tui.md):
#   curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh
# Downloads the binary for this machine, checks it against SHA256SUMS (and SHA256SUMS's signature with cosign, when
# cosign is here), puts it in ~/.local/bin (or $DOP_BIN_DIR).
# Set DOP_VERSION to pick a version (default: latest). DOP_BASE=https://github.com/<owner>/<repo>/releases/download
# takes the files from GitHub releases instead.
#
# --full (or DOP_FULL=1): the full dop instead, for `dop local up --native` with no checkout and no build:
#   curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh -s -- --full
# It needs Node.js 22.13 or newer. The package for this machine is checked the same way, unpacked in
# ~/.local/share/dop/<version> (or $DOP_FULL_DIR/<version>), ~/.local/share/dop/current points at it, and
# ~/.local/bin/dop links to its launcher. `dop update` and `dop local update` keep it the full dop.
#
# Everything runs from main() on the last line: a download cut short defines nothing and runs nothing.
set -eu

# cosign verify-blob of SHA256SUMS: the release workflow's keyless signature, or DOP_COSIGN_KEY (a mirror signed again)
verify_sums() {
  command -v cosign >/dev/null 2>&1 || return 0
  curl -fsSL -o "$tmp/SHA256SUMS.sigstore.json" "$BASE/v$VERSION/SHA256SUMS.sigstore.json" 2>/dev/null || { echo "note: this release has no SHA256SUMS.sigstore.json: checked against SHA256SUMS only"; return 0; }
  if [ -n "${DOP_COSIGN_KEY:-}" ]; then
    set -- --key "$DOP_COSIGN_KEY" --insecure-ignore-tlog=true
  else
    set -- --certificate-identity-regexp '^https://github.com/aivandrago/devops-operator/.github/workflows/release.yml@refs/tags/v' --certificate-oidc-issuer https://token.actions.githubusercontent.com
  fi
  cosign verify-blob --bundle "$tmp/SHA256SUMS.sigstore.json" "$@" "$tmp/SHA256SUMS" >/dev/null 2>&1 || { echo "dop: the signature of SHA256SUMS does not match (cosign verify-blob); nothing installed" >&2; exit 1; }
  echo "SHA256SUMS: signature verified with cosign"
}

main() {
  FULL=${DOP_FULL:-}
  for a in "$@"; do
    case "$a" in
      --full) FULL=1 ;;
      -h|--help) echo "usage: install.sh [--full]   (DOP_VERSION, DOP_BASE, DOP_BIN_DIR, DOP_FULL_DIR, DOP_COSIGN_KEY: see the top of this file)"; exit 0 ;;
      *) echo "dop: unknown argument $a (install.sh [--full])" >&2; exit 2 ;;
    esac
  done
  case "$FULL" in 1|true|yes) FULL=1 ;; *) FULL= ;; esac
  BASE=${DOP_BASE:-https://registry.hypersurgery.dev/dop/releases/download}
  VERSION=${DOP_VERSION:-latest}
  DIR=${DOP_BIN_DIR:-$HOME/.local/bin}
  command -v curl >/dev/null 2>&1 || { echo "dop: curl is needed" >&2; exit 1; }

  os=$(uname -s); arch=$(uname -m)
  case "$os" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo "dop: no build for $os" >&2; exit 1 ;; esac
  case "$arch" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) echo "dop: no build for $arch" >&2; exit 1 ;; esac
  file="dop-$os-$arch"
  if [ -n "$FULL" ]; then
    # the full dop runs on the Node of this machine: say so before anything is downloaded
    command -v node >/dev/null 2>&1 || { echo "dop: the full dop (--full) runs on Node.js 22.13 or newer, and there is no node here: install it (https://nodejs.org, brew install node, or your package manager) and run this again; or install without --full (the single binary needs no Node)" >&2; exit 1; }
    nv=$(node -e 'process.stdout.write(process.versions.node)' 2>/dev/null || echo 0.0.0)
    nmaj=${nv%%.*}; nrest=${nv#*.}; nmin=${nrest%%.*}
    case "$nmaj$nmin" in *[!0-9]*|'') nmaj=0; nmin=0 ;; esac
    if [ "$nmaj" -lt 22 ] || { [ "$nmaj" -eq 22 ] && [ "$nmin" -lt 13 ]; }; then echo "dop: the full dop (--full) runs on Node.js 22.13 or newer; this node is $nv: update Node and run this again" >&2; exit 1; fi
    command -v tar >/dev/null 2>&1 || { echo "dop: tar is needed for --full" >&2; exit 1; }
  fi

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
  [ -n "$FULL" ] && file="dop-full-$VERSION-$os-$arch.tar.gz"
  echo "dop $VERSION for $os-$arch${FULL:+ (the full dop)}"
  curl -fsSL -o "$tmp/$file" "$BASE/v$VERSION/$file"
  curl -fsSL -o "$tmp/SHA256SUMS" "$BASE/v$VERSION/SHA256SUMS"
  verify_sums
  want=$(grep " $file\$" "$tmp/SHA256SUMS" | cut -d' ' -f1 || true)
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$file" | cut -d' ' -f1); else got=$(shasum -a 256 "$tmp/$file" | cut -d' ' -f1); fi
  [ -n "$want" ] && [ "$want" = "$got" ] || { echo "dop: checksum mismatch for $file (want $want, got $got); nothing installed" >&2; exit 1; }
  mkdir -p "$DIR"
  if [ -n "$FULL" ]; then
    FD=${DOP_FULL_DIR:-$HOME/.local/share/dop}
    mkdir -p "$FD"
    rm -rf "$FD/.$VERSION.new"; mkdir -p "$FD/.$VERSION.new"
    tar -xzf "$tmp/$file" -C "$FD/.$VERSION.new" --strip-components=1 || { rm -rf "$FD/.$VERSION.new"; echo "dop: $file could not be unpacked; nothing installed" >&2; exit 1; }
    grep -q "\"version\":\"$VERSION\"" "$FD/.$VERSION.new/FULL.json" 2>/dev/null || { rm -rf "$FD/.$VERSION.new"; echo "dop: $file is not the full dop $VERSION; nothing installed" >&2; exit 1; }
    "$FD/.$VERSION.new/bin/dop" version >/dev/null || { rm -rf "$FD/.$VERSION.new"; echo "dop: the full dop $VERSION does not run here; nothing installed" >&2; exit 1; }
    rm -rf "$FD/$VERSION"; mv "$FD/.$VERSION.new" "$FD/$VERSION"
    if [ "$os" = darwin ]; then xattr -dr com.apple.quarantine "$FD/$VERSION" 2>/dev/null || true; fi
    rm -f "$FD/current"; ln -s "$VERSION" "$FD/current"
    if [ -e "$DIR/dop" ] && [ ! -L "$DIR/dop" ]; then mv -f "$DIR/dop" "$DIR/dop.binary"; echo "the single binary that was here is now $DIR/dop.binary"; fi
    ln -sfn "$FD/current/bin/dop" "$DIR/dop"
    echo "unpacked in $FD/$VERSION ($FD/current points at it)"
  else
    install -m 755 "$tmp/$file" "$DIR/dop"
    # not notarized: a quarantine flag (a browser download, some tools) would stop it on macOS
    if [ "$os" = darwin ]; then xattr -d com.apple.quarantine "$DIR/dop" 2>/dev/null || true; fi
  fi
  echo "installed $DIR/dop ($("$DIR/dop" version 2>/dev/null || echo "$VERSION"))"
  case ":$PATH:" in
    *":$DIR:"*) ;;
    *) rc="$HOME/.profile"; case "${SHELL:-}" in */zsh) rc="$HOME/.zshrc" ;; */bash) rc="$HOME/.bashrc" ;; esac
       echo "add it to your PATH:  echo 'export PATH=\"$DIR:\$PATH\"' >> $rc && . $rc" ;;
  esac
  if [ -n "$FULL" ]; then echo "next:  dop local up --native    (core as your own process, agents in containers: docs/laptop.md)"; fi
  echo "next:  dop local up --discover    (dop on this machine, with Docker: docs/laptop.md)"
  echo "   or:  dop login https://<your dop address>    (the terminal app of a dop elsewhere)"
}

main "$@"
