#!/bin/sh
set -eu

repo="salplabs/salp"
base="${SALP_RELEASE_BASE_URL:-https://github.com/$repo/releases/latest/download}"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform="darwin-aarch64" ;;
  Darwin-x86_64) platform="darwin-x86_64" ;;
  Linux-x86_64) platform="linux-x86_64" ;;
  *) echo "Salp does not publish a binary for $(uname -s)-$(uname -m)." >&2; exit 1 ;;
esac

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
case ":$PATH:" in *":$bin:"*) ;; *) echo "Add $bin to PATH, then run: salp --help" ;; esac
