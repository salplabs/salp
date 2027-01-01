# CLI releases

A tag such as `v0.2.0` publishes the CLI, the desktop app and the VS Code extension together in one GitHub release. It then [updates the websites and the GitHub Actions](#what-a-release-updates).

## Supported platforms

| File                         | Platform             | Oldest tested system         |
| ---------------------------- | -------------------- | ---------------------------- |
| `salp-darwin-aarch64.tar.gz` | macOS, Apple Silicon | macOS 15                     |
| `salp-darwin-x86_64.tar.gz`  | macOS, Intel         | macOS 15                     |
| `salp-linux-x86_64.tar.gz`   | Linux x64            | Ubuntu 22.04 (glibc 2.35)    |
| `salp-windows-x86_64.tar.gz` | Windows x64          | Windows 10 22H2, Server 2022 |

There are no builds for Linux on ARM, Windows on ARM or musl.

Each archive contains the program, its data file `salp-bedrock-<version>.bin`, and a `LICENSE` file with the notices of its dependencies.

## Release

1. Make sure `.github/workflows/cli.yml` passes on all platforms for this commit.
2. If the phone page changed, check a [preview](web-deployment.md#preview-on-cloudflare) of it: `/phone` opens without a redirect, the QR codes work and no analytics or third-party scripts are injected. It must still read older links.
3. Try the archive on a clean Windows or macOS computer: follow the [quick start](../README.md#quick-start) and open the `.mcaddon` in Minecraft.
4. Update `CHANGELOG.md` and set the version in `Cargo.toml`, `apps/desktop/src-tauri/tauri.conf.json` and `apps/vscode/package.json`. Run `cargo update --workspace` and include `Cargo.lock` in the same commit. The builds use `--locked`.
5. Commit, then push the tag `v<version>`. Only a tag starts a release.
6. Install the published version with the installer, and update an older one with `salp upgrade`.

The [release notice](release-notice.md) is added to every release. [Desktop updates](desktop-updates.md) covers signing and the beta and nightly channels.

On Macs with Apple Silicon, the build places the functions used by the language server next to each other, which reduces the amount of code loaded into memory. If it reports that the order is out of date, and after larger changes to the language server, record it again and commit `.github/scripts/cli-order.txt`:

```sh
node .github/scripts/cli-order.mjs
```

This builds the CLI, then runs `salp lsp` and relinks until all loaded code pages are covered. A release without a usable order uses the regular build.

To build and test an archive on your computer:

```sh
node .github/scripts/package-cli.mjs --platform darwin-aarch64
node .github/scripts/smoke-cli.mjs --archive dist/salp-darwin-aarch64.tar.gz
```

## Data

A release uses the newest commit of [`salplabs/data`](https://github.com/salplabs/data) instead of the one in `data.json`. All jobs use the same commit. After all builds and tests have passed, the workflow tags it with the version of the release. If the tag already exists, for example in a rerun, the release uses the tagged commit.

A patch for an older version uses the commit in its `data.json`, because the newest data may need a newer Salp. Before tagging the patch, run `cargo bedrock-data --pin v0.14.2` on its branch with the version you are patching. The existing pin can be older than the data of that release.

Nightlies also use the newest data, but don't tag it. If the channel update fails, rerun the failed job. It reuses the published nightly and records the two commits in the channel notes only after uploading `latest.json`.

## What a release updates

After a stable tag such as `v0.2.0`, [`release.yml`](../.github/workflows/release.yml) runs these steps in order. Betas and release candidates skip the VS Code packages and steps 3 and 4.

1. **Data:** [`salplabs/data`](#data) gets the same tag.
2. **GitHub release:** the CLI, the desktop app and a VS Code package for each platform.
3. **Extension stores:** the VS Code packages go to the Visual Studio Marketplace and Open VSX as pre-releases.
4. **Web:** the site, the browser IDE and the phone page, as in [Web deployment](web-deployment.md).
5. **GitHub Actions:** [`salplabs/actions`](https://github.com/salplabs/actions) is replaced with a copy of `packages/actions` and gets the same tag. Don't edit it there, because the next release overwrites it. Reruns don't move tags. Betas and release candidates only add their tag, nightlies change nothing.

A patch for an older version, such as `v0.14.3` after `v0.15.0`, gets its GitHub release, packages and tags, but doesn't become the latest release, deploy the web apps or move `main` of the actions.

If a job fails, rerun the failed jobs. They skip what is already published.

Workflows use the actions from `@main`, which changes only with a stable release and matches the Salp version they install. Existing comments load their icons from `assets/` on `main`, so renaming or changing a file there affects them. The actions download the archives by name, so renaming an archive requires a change in the action.

### Set up once

Releases only run in `salplabs/salp` while it is public. Create these environments under **Settings → Environments** and allow only `v*` tags in them:

| Environment | Holds |
| --- | --- |
| `Deploy Web` | The variable `CLOUDFLARE_ACCOUNT_ID`, and the secret `CLOUDFLARE_API_TOKEN` that can edit the three Workers |
| `Publish Data` | The secret `DATA_DEPLOY_KEY`: the private half of a deploy key of `salplabs/data` with write access |
| `Publish Actions` | The secret `ACTIONS_DEPLOY_KEY`: the private half of a deploy key of `salplabs/actions` with write access |

`salplabs/data` must be public, because every build downloads the data from there. Protect its `main` branch and its `v*` tags against moving and deleting. In `salplabs/salp`, make the check **Pinned data is merged** required for `main`.

Deploy each Worker once by hand first.

The stores trust `release.yml` in the environment `Publish VS Code`, which contains no secrets:

- **Visual Studio Marketplace:** create the publisher `salplabs` at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage), then a policy under **Trusted Publishing**.
- **Open VSX:** sign the publisher agreement at [open-vsx.org](https://open-vsx.org), create the namespace `salplabs` and [claim it](https://github.com/EclipseFdn/open-vsx.org/issues). Then add the workflow under **Settings → Trusted Publishers**.

Open VSX accepts a trusted publisher only for an existing extension, so its job fails in the first release. Publish those packages by hand with an access token, register the workflow, and rerun the job. `pnpm -C apps/vscode verify:release` checks the packages in `apps/vscode/release` and prints the command.

`salplabs/actions` must be public, because workflows and the images in comments load from it.
