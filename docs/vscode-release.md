# VS Code preview releases

The extension and CLI share a version. Use the same commit, lockfile and Rust
toolchain for every native package. Keep hosted Actions disabled while the
repository is private. All steps below run locally from `apps/vscode`.

## Build and test

| Native host | VSIX target |
| --- | --- |
| Windows x64 | `win32-x64` |
| Linux x64 with glibc | `linux-x64` |
| Intel Mac | `darwin-x64` |
| Apple Silicon Mac | `darwin-arm64` |

1. Update the extension manifest version alongside the CLI version.
   Review the changelog, license, publisher and screenshots. Confirm both
   screenshot URLs in the packaged README are accessible while signed out
   before public distribution.
2. Run `pnpm package:platform` on each host. This installs the locked tools,
   runs unit tests and verifies the preview VSIX. The portable package from
   `pnpm package` requires a separate CLI and is excluded from publication.
3. Run `pnpm test:host`. This opens a temporary workspace with two generated
   projects, runs the packaged extension and removes the workspace afterward.
   The test runner downloads stable VS Code unless `VSCODE_EXECUTABLE_PATH`
   points at the editor executable. On macOS, use the app's
   `Contents/MacOS/Code`. On headless Linux prefix the command with `xvfb-run -a`.
4. Run `pnpm test:performance` on a quiet machine. Record the VS Code version,
   host, commit and timing line. Launch time covers starting VS Code through
   extension activation. First hover includes opening the file and waiting for
   an indexed translation. The median and p95 cover 20 edits through the first
   hover containing each new value, including any polling delay. Compare runs
   on the same host and editor version. The 1,500 extra files are generated
   functions. These measurements do not represent every pack or hardware setup.
5. Install the native VSIX in a clean profile, check the listing and exercise
   the Explorer menu and keyboard shortcuts. Retain the tested archive unchanged.

The manual Readiness workflow mirrors the host matrix when the repository is
public. It runs the performance fixture on Linux and uploads native artifacts.
It has no publication step.

## Prepare both registries

Collect the four tested VSIXs directly in the ignored `release/` directory.
Run `pnpm install --frozen-lockfile` if needed, then `pnpm verify:release`. The offline
check verifies archive integrity, identity, version, preview flag, native
binary type, data, attribution and extension assets. It prints two commands
only when the complete set passes. It neither contacts registries nor reads
credentials.

## Publish

A stable tag builds, checks and publishes these packages to both stores, without
stored tokens. [CLI releases](cli-release.md#set-up-once) covers the setup and the
first release, whose Open VSX packages need the printed command and an access
token in `OVSX_PAT`. Keep the token out of source, logs and command arguments.

If one store fails, rerun its job. It skips packages that are already there.
Afterward, verify the public listing, version and native installation from each
store.
