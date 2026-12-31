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

Each archive holds the program and its matching data file, `salp-bedrock-<version>.bin`. The `LICENSE` file beside the program includes the notices for its dependencies.

## What must not break

- A patch release keeps commands, `config.json` and plugins working. Before 1.0, a minor release may change them.
- Scripts should read `--json`. The text for people can change at any time.

## Release

1. Make sure `.github/workflows/cli.yml` passes on all platforms for this commit.
2. If the phone page changed, check a [preview](web-deployment.md#preview-on-cloudflare) of it: `/phone` opens without a redirect, the QR codes work and no analytics or third-party scripts are injected. It must still read older links.
3. Try the archive on a clean Windows or macOS computer: follow the [quick start](../README.md#quick-start) and open the `.mcaddon` in Minecraft.
4. Update `CHANGELOG.md` and set the version in `Cargo.toml`, `apps/desktop/src-tauri/tauri.conf.json` and `apps/vscode/package.json`. Run `cargo update --workspace` and include `Cargo.lock` in the same commit. The builds use `--locked`.
5. Commit, then push the tag `v<version>`. Only a tag starts a release.
6. Install the published version with the installer, and update an older one with `salp upgrade`.

The [release notice](release-notice.md) is added to every release. [Desktop updates](desktop-updates.md) covers signing and the beta and nightly channels.

On a Mac with Apple Silicon, the build puts the functions the language server runs next to each other, which keeps megabytes of other code out of memory. It prints how many of the recorded functions it still found. When it calls the order out of date, or after larger changes to the language server, record it again and commit `.github/scripts/cli-order.txt`:

```sh
node .github/scripts/cli-order.mjs
```

This builds the CLI, then runs `salp lsp` and links again until no unrecorded function brings a new page of code into memory. A release never fails because of the order: without a usable one it ships the plain build.

To build and test an archive on your computer:

```sh
node .github/scripts/package-cli.mjs --platform darwin-aarch64
node .github/scripts/smoke-cli.mjs --archive dist/salp-darwin-aarch64.tar.gz
```

## Data

A release uses the newest commit of [`salplabs/data`](https://github.com/salplabs/data), not the one in `data.json`. The workflow looks it up at the start and uses it in every job. Once all builds and tests have passed, it tags the commit with the version of the release.

If the data already has that tag, the release uses the tagged commit. This keeps the data the same when you rerun a release.

A patch for an older version uses the commit in its own `data.json` instead, because the newest data may need a newer Salp. Before you tag such a patch, run `cargo bedrock-data --pin v0.14.2` on its branch, with the version you are patching. The pin is often older than the data of that release.

Nightlies also use the newest data, but don't tag it. If the channel update fails, rerun the failed job. It reuses the published nightly and records the two commits in the channel notes only after uploading `latest.json`.

## What a release updates

After a stable tag such as `v0.2.0`, [`release.yml`](../.github/workflows/release.yml) does the rest in this order. Betas and release candidates skip the VS Code packages and steps 3 and 4.

1. **Data:** [`salplabs/data`](#data) gets the same tag.
2. **GitHub release:** the CLI, the desktop app and a VS Code package for each platform.
3. **Extension stores:** the VS Code packages go to the Visual Studio Marketplace and Open VSX as pre-releases.
4. **Web:** the site, the browser IDE and the phone page, as in [Web deployment](web-deployment.md).
5. **GitHub Actions:** [`salplabs/actions`](https://github.com/salplabs/actions) becomes a copy of `packages/actions` and gets the same tag. Never edit it there, because the next release removes such changes. A rerun never moves a tag. Betas and release candidates only add their tag, and nightlies nothing.

A patch for an older version, such as `v0.14.3` after `v0.15.0`, gets its GitHub release, packages and tags, but doesn't become the latest release, deploy the web apps or move `main` of the actions.

If a job fails, rerun the failed jobs. What is already published stays as it is.

Workflows use the actions from `@main`, so they always fit the latest release of Salp that they install. `main` only changes with a stable release. Comments load their icons from `main` too, so a renamed or changed file in `assets/` also changes comments that exist.

The actions download the archives by name. If you rename one, change the action too.

### Set up once

Releases only run in `salplabs/salp`, and only while that repository is public. In a fork, GitHub shows the workflow as skipped and nothing is built or published. Create these environments under **Settings → Environments** and allow only `v*` tags in them:

| Environment | Holds |
| --- | --- |
| `Deploy Web` | The variable `CLOUDFLARE_ACCOUNT_ID`, and the secret `CLOUDFLARE_API_TOKEN` that can edit the three Workers |
| `Publish Data` | The secret `DATA_DEPLOY_KEY`: the private half of a deploy key of `salplabs/data` with write access |
| `Publish Actions` | The secret `ACTIONS_DEPLOY_KEY`: the private half of a deploy key of `salplabs/actions` with write access |

`salplabs/data` must be public, because every build downloads the data from there. Protect its `main` branch and its `v*` tags: nobody may move or delete them. In `salplabs/salp`, make the check **Pinned data is merged** required for `main`.

Deploy each Worker once by hand first.

The stores need no secrets. They trust `release.yml` in the environment `Publish VS Code`, which holds nothing:

- **Visual Studio Marketplace:** create the publisher `salplabs` at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage), then a policy under **Trusted Publishing**.
- **Open VSX:** sign the publisher agreement at [open-vsx.org](https://open-vsx.org), create the namespace `salplabs` and [claim it](https://github.com/EclipseFdn/open-vsx.org/issues). Only then can you add the workflow under **Settings → Trusted Publishers**.

Open VSX only accepts a trusted publisher once the extension exists. Its job in the first release therefore fails: publish those packages by hand with an access token, register the workflow, and rerun the job. `pnpm -C apps/vscode verify:release` checks the packages in `apps/vscode/release` and prints the command.

`salplabs/actions` must be public, because workflows and the images in comments load from it.
