# VS Code releases

Stable extensions use the CLI version. Prereleases use a [numeric version](cli-release.md#what-a-release-updates).
Use the same commit, lockfile and Rust toolchain for every native package.
Run the packaging commands from `apps/vscode`.

## Develop

1. On Windows, run `node .github/scripts/fetch-crates.mjs` from the repository root.
2. Run `cargo bedrock-data` and `cargo build --locked -p salp_cli` there, then
   `pnpm install` and `pnpm build` in `apps/vscode`.
3. Open `apps/vscode` in VS Code and press F5.

The extension starts the CLI in `salp.lsp.serverPath`, then the bundled one, then
`salp` on `PATH`. In development mode, it also looks for builds in the workspace
before `PATH`. A CLI from elsewhere needs its matching Bedrock data.

To work on [Salp's data](https://github.com/salplabs/data), run `salp data dev` and
set `salp.dataPath` to the file it prints. The language server restarts after each save.

## Build and test

| Native host          | VSIX target    |
| -------------------- | -------------- |
| Windows x64          | `win32-x64`    |
| Linux x64 with glibc | `linux-x64`    |
| Apple Silicon Mac    | `darwin-arm64` |

1. Set the [release version](cli-release.md#release) from the repository root.
   Review the changelog, license, publisher and screenshots. Confirm both
   screenshot URLs in the packaged README are accessible while signed out
   before public distribution.
2. Run `pnpm package:platform` on each host. This installs the locked tools,
   builds the CLI archive, puts it in a VSIX and verifies that. With
   `--archives DIR`, it packages all of them from existing CLI archives on one host. Unit tests run in CI or with `pnpm test`. The portable package from
   `pnpm package` requires a separate CLI and is excluded from publication.
3. Run `pnpm test:host`. This opens a temporary workspace with two generated
   projects, runs the packaged extension and removes the workspace afterward.
   The test runner downloads stable VS Code unless `VSCODE_EXECUTABLE_PATH`
   points at the editor executable. On macOS, use the app's
   `Contents/MacOS/Code`. On headless Linux prefix the command with `xvfb-run -a`.
4. Run `pnpm test:performance` on a quiet machine. It times the start of
   VS Code up to our activation, the first hover, and 20 edits up to the hover
   with the new value. Compare only runs on the same host and VS Code version.
5. Install the native VSIX in a clean profile, check the listing and exercise
   the Explorer menu and keyboard shortcuts. Retain the tested archive unchanged.

The Weekly workflow, and Packages when started by hand, run steps 2 and 3 on all hosts and step 4 on Linux. They upload the packages.
They have no publication step.

## Prepare

Collect the tested VSIXs of all targets directly in the ignored `release/` directory.
Run `pnpm install --frozen-lockfile` if needed, then `pnpm verify:release`. The offline
check verifies archive integrity, identity, version, pre-release flag, native
binary type, data, attribution and extension assets. It prints the commands
for both registries only when the complete set passes. It neither contacts registries nor reads
credentials.

## Publish

Release tags build, check and publish these packages to the Visual Studio
Marketplace without a stored token. Alphas, betas and release candidates appear as pre-releases. [Nightlies](cli-release.md#nightlies) go to
the same listing as pre-releases. [CLI releases](cli-release.md#set-up-once)
covers the setup.

If the job fails, rerun it. It skips packages that are already there. Afterward,
verify the public listing, version and native installation.
