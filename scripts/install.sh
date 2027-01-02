#!/bin/sh
set -eu

releases="https://github.com/salplabs/salp/releases"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform="darwin-aarch64" ;;
  Darwin-x86_64)
    # A terminal that runs with Rosetta also reports an Intel processor.
    if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then
      platform="darwin-aarch64"
    else
      echo "Salp needs a Mac with Apple Silicon. On this Mac, use the web app: https://edit.salp.app" >&2
      exit 1
    fi ;;
  Linux-x86_64) platform="linux-x86_64" ;;
  *) echo "Salp does not publish a binary for $(uname -s)-$(uname -m)." >&2; exit 1 ;;
esac

base="${SALP_RELEASE_BASE_URL:-}"
if [ -z "$base" ]; then
  # GitHub redirects to the latest stable release, or to the list if there is none.
  latest="$(curl --fail --location --silent --show-error --output /dev/null --write-out '%{url_effective}' "$releases/latest")"
  case "$latest" in
    */tag/*) tag="${latest##*/tag/}" ;;
    *)
      tag="v$(curl --fail --location --silent --show-error "$releases/download/channel-beta/latest.json" |
        sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p')"
      [ "$tag" != v ] || { echo "No published release was found." >&2; exit 1; } ;;
  esac
  base="$releases/download/$tag"
fi

asset="salp-$platform.tar.gz"
root="${SALP_INSTALL_DIR:-$HOME/.salp}"
bin="$root/bin"
for path in "$bin/salp" "$bin/salp.next"; do
  if [ -d "$path" ]; then
    echo "Cannot install Salp. $path is a directory." >&2
    exit 1
  fi
done
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
curl --fail --location --silent --show-error "$base/$asset" -o "$tmp/$asset"
curl --fail --location --silent --show-error "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"
expected="$(awk -v asset="$asset" '$2 == asset { print $1 }' "$tmp/SHA256SUMS")"
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$tmp/$asset" | awk '{ print $1 }')"
else
  actual="$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')"
fi
[ -n "$expected" ] && [ "$expected" = "$actual" ] || { echo "Checksum verification failed." >&2; exit 1; }
mkdir -p "$bin"
tar -xzf "$tmp/$asset" -C "$tmp"
set -- "$tmp"/salp-bedrock-*.bin
[ "$#" -eq 1 ] && [ -f "$1" ] || { echo "Archive is missing its Bedrock resource." >&2; exit 1; }
for name in salp bedrock-LICENSE bedrock-LICENSE.bridge-core bedrock-LICENSE-DOCS bedrock-README.md LICENSE; do
  [ -f "$tmp/$name" ] || { echo "Archive is missing $name." >&2; exit 1; }
done
SALP_BEDROCK_DATA="$1" "$tmp/salp" check-data
if [ -e "$bin/$(basename "$1")" ] && ! cmp -s "$1" "$bin/$(basename "$1")"; then
  echo "Installed Bedrock resource conflicts with this release." >&2
  exit 1
fi
install -m 644 "$1" "$bin/$(basename "$1")"
install -m 644 "$tmp/bedrock-LICENSE" "$bin/bedrock-LICENSE"
install -m 644 "$tmp/bedrock-LICENSE.bridge-core" "$bin/bedrock-LICENSE.bridge-core"
install -m 644 "$tmp/bedrock-LICENSE-DOCS" "$bin/bedrock-LICENSE-DOCS"
install -m 644 "$tmp/bedrock-README.md" "$bin/bedrock-README.md"
install -m 644 "$tmp/LICENSE" "$bin/LICENSE"
install -m 755 "$tmp/salp" "$bin/salp.next"
mv -f "$bin/salp.next" "$bin/salp"
[ -f "$bin/salp" ] && [ -x "$bin/salp" ] || { echo "No executable at $bin/salp." >&2; exit 1; }
: > "$root/INSTALLER_MANAGED"
echo "Installed Salp to $bin/salp"

# Lets new terminals find Salp. Prints the file that does so, or fails if there is none.
add_to_path() {
  # It would need escaping, which differs between shells.
  case "$bin" in *[\"\$\`\\]*) return 1 ;; esac
  case "$bin" in "$HOME"/*) dir="\$HOME${bin#"$HOME"}" ;; *) dir="$bin" ;; esac
  line="export PATH=\"$dir:\$PATH\""
  case "${SHELL##*/}" in
    zsh) profile="${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      profile="$HOME/.bashrc"
      # Terminals on macOS start login shells, which read only the first of these.
      if [ "$(uname -s)" = Darwin ]; then
        profile="$HOME/.bash_profile"
        for file in .bash_profile .bash_login .profile; do
          [ ! -f "$HOME/$file" ] || { profile="$HOME/$file"; break; }
        done
      fi ;;
    fish)
      profile="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/salp.fish"
      line="fish_add_path --global \"$dir\"" ;;
    *) profile="$HOME/.profile" ;;
  esac
  if ! grep -qsF "$line" "$profile"; then
    mkdir -p "$(dirname "$profile")" 2>/dev/null || return 1
    { printf '\n# Salp\n%s\n' "$line" >> "$profile"; } 2>/dev/null || return 1
  fi
  echo "$profile"
}

bin="$(cd "$bin" && pwd)"
case ":$PATH:" in
  *":$bin:"*) echo "Run: salp --help" ;;
  *)
    if [ -z "${SALP_NO_MODIFY_PATH:-}" ] && profile="$(add_to_path)"; then
      echo "Added it to PATH in $profile"
      echo "Open a new terminal and run: salp --help"
      echo "To use it in this one, run:  export PATH=\"$bin:\$PATH\""
    else
      echo "Add $bin to PATH, then run: salp --help"
    fi ;;
esac
