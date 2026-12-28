#!/bin/sh
# Installs the crablet command, or updates it:
#
#   curl -fsSL https://crablet.dev/install.sh | sh
#
# It puts one file in ~/.local/bin and changes nothing else. Two variables
# change what it does, set for sh: curl ... | CRABLET_VERSION=0.3.0 sh
#
#   CRABLET_INSTALL_DIR   another folder
#   CRABLET_VERSION       another version than the latest
#
# The executables come from https://github.com/crablethq/crablet-sdk/releases.

set -eu

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

has() {
  command -v "$1" >/dev/null 2>&1
}

download() {
  if has curl; then
    curl -fsSL --retry 3 -o "$2" "$1"
  elif has wget; then
    wget -qO "$2" "$1"
  else
    fail "This needs curl or wget"
  fi
}

sha256() {
  if has sha256sum; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi | cut -d ' ' -f 1
}

# In a function that is called on the last line, so half a download does nothing.
main() {
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "This works on macOS and Linux. Elsewhere, with Node.js: npm install -g crablet" ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "There is no executable for $(uname -m). With Node.js: npm install -g crablet" ;;
  esac
  libc=
  if [ "$os" = darwin ]; then
    # A shell that runs under Rosetta says x86_64.
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
      arch=arm64
    fi
  elif (ldd --version 2>&1 || true) | grep -qi musl; then
    libc=-musl
  fi
  has sha256sum || has shasum ||
    fail "This needs sha256sum or shasum, to check the download"

  folder=${CRABLET_INSTALL_DIR:-}
  if [ -z "$folder" ]; then
    [ -n "${HOME:-}" ] || fail "Set HOME, or CRABLET_INSTALL_DIR"
    folder=$HOME/.local/bin
  fi
  version=${CRABLET_VERSION:-}
  releases=https://github.com/crablethq/crablet-sdk/releases
  if [ -n "$version" ]; then
    from=$releases/download/v${version#v}
  else
    from=$releases/latest/download
  fi
  archive=crablet-$os-$arch$libc.tar.gz

  mkdir -p "$folder" ||
    fail "Can't create $folder. Set CRABLET_INSTALL_DIR to another folder"
  # The whole path, for the PATH.
  folder=$(cd "$folder" && pwd)
  # Next to where it goes, so the last step is a rename. That also works while
  # an older crablet runs.
  temporary=$(mktemp -d "$folder/.crablet-XXXXXX") ||
    fail "Can't write to $folder. Set CRABLET_INSTALL_DIR to another folder"
  trap 'rm -rf "$temporary"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  echo "Downloading crablet for $os-$arch$libc..." >&2
  download "$from/SHA256SUMS" "$temporary/SHA256SUMS" ||
    fail "Couldn't download $from/SHA256SUMS"
  download "$from/$archive" "$temporary/$archive" ||
    fail "Couldn't download $from/$archive"
  expected=$(awk -v name="$archive" '$2 == name { print $1 }' "$temporary/SHA256SUMS")
  [ -n "$expected" ] || fail "SHA256SUMS doesn't list $archive"
  [ "$(sha256 "$temporary/$archive")" = "$expected" ] ||
    fail "The download is damaged: its checksum is wrong. Try again"

  tar -xzf "$temporary/$archive" -C "$temporary" crablet
  chmod 755 "$temporary/crablet"
  if ! installed=$("$temporary/crablet" --version); then
    [ -z "$libc" ] ||
      fail "crablet doesn't start here. On Alpine Linux it needs: apk add libstdc++"
    fail "crablet doesn't start here"
  fi
  update=
  [ ! -e "$folder/crablet" ] || update=yes
  mv -f "$temporary/crablet" "$folder/crablet"
  echo "Installed crablet $installed in $folder" >&2

  case ":${PATH:-}:" in
    *":$folder:"*)
      found=$(command -v crablet || true)
      if [ "$found" != "$folder/crablet" ]; then
        echo "But your shell finds another one first: $found" >&2
      fi
      ;;
    *)
      case ${SHELL:-} in
        */zsh) add="echo 'export PATH=\"$folder:\$PATH\"' >> ~/.zshrc" ;;
        */fish) add="fish_add_path \"$folder\"" ;;
        *) add="echo 'export PATH=\"$folder:\$PATH\"' >> ~/.bashrc" ;;
      esac
      printf '\nYour shell does not look there yet. Run this, then open a new terminal:\n\n  %s\n\n' "$add" >&2
      ;;
  esac
  [ -n "$update" ] || echo "Sign in with: crablet login" >&2
}

main "$@"
