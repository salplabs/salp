#!/bin/sh
# Cargo runner for macOS: ad-hoc sign the built binary with the virtualization
# entitlement, then replace this process with it. `exec` matters: `tauri dev`
# and Ctrl+C signal the runner's process, which must be the binary itself, or
# a restarted dev build leaves the previous app running.
binary="$1"
# Miri interprets its tests, so they are no programs to sign and start.
[ -x "$binary" ] || exec cargo-miri runner "$@"
entitlements="$(dirname "$0")/../crates/bds/virtualization.entitlements"
codesign --force --sign - --entitlements "$entitlements" "$binary" >/dev/null 2>&1 ||
  echo "macos-sign-run: could not sign $binary; the BDS guest needs the virtualization entitlement" >&2
exec "$@"
