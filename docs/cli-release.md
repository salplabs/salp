# CLI releases

A tag such as `v0.2.0` or `v0.2.0-alpha.1` publishes the CLI, the desktop app and the VS Code extension together in one GitHub release. It then [updates the websites and the GitHub Actions](#what-a-release-updates).

## Supported platforms

| File                         | Platform             | Oldest tested system         |
| ---------------------------- | -------------------- | ---------------------------- |
| `salp-darwin-aarch64.tar.gz` | macOS, Apple Silicon | macOS 26                     |
| `salp-linux-x86_64.tar.gz`   | Linux x64            | Ubuntu 22.04 (glibc 2.35)    |
| `salp-windows-x86_64.tar.gz` | Windows x64          | Windows 10 22H2, Server 2025 |

There are no builds for Intel Macs, Linux on ARM, Windows on ARM or musl.

Each archive contains the program, its data file `salp-bedrock-<version>.bin`, and a `LICENSE` file with the notices of its dependencies.

## Release

1. Make sure that CI has passed on `main` for this commit, and that the last [weekly run](../.github/workflows/weekly.yml) has: it tests the built packages on all platforms.
2. If the phone page changed, check a [preview](web-deployment.md#preview-on-cloudflare) of it: `/phone` opens without a redirect, the QR codes work and no analytics or third-party scripts are injected. It must still read older links.
3. Try the archive on a clean Windows or macOS computer: follow the [quick start](../README.md#quick-start) and open the `.mcaddon` in Minecraft.
4. Run `node .github/scripts/release.mjs set-version --tag v<version>`. It updates the workspace, desktop and VS Code versions and runs `cargo update --workspace`. Include `Cargo.lock` in the same commit. The builds use `--locked`. To say something in your own words, add a section for the version to `CHANGELOG.md`.
5. Merge, then push the tag `v<version>` of that commit. This one tag releases everything, including `salplabs/data`, `salplabs/actions` and npm. The release runs no tests. It builds right away, but publishes only once CI has passed for the commit.
6. Install the published version with the installer, and update an older one with `salp upgrade`.

[Desktop updates](desktop-updates.md) covers signing and the beta and nightly channels.

### Changelog

`.github/scripts/changelog.mjs` writes the notes of each release from the commit titles on `main` since the last one:

- The scope in the title decides the product, or else the changed files. Only `feat`, `upd`, `perf`, `fix`, `revert` and breaking changes (`!`) are listed, and nothing about the website or CI.
- A section for the version in `CHANGELOG.md` comes first. The first release has only this section. A prerelease without a section of its own shows that of the coming version.
- Stable releases list changes since the last stable release. Beta and nightly releases start from the last release on their channel or the last stable release, whichever is newer.
- Pegea and the VS Code extension ship a changelog with only their own changes.

Preview the notes with `node .github/scripts/changelog.mjs notes --tag v0.2.0`.

On Macs with Apple Silicon, the build places the functions used by the language server next to each other, which reduces the amount of code loaded into memory. If it reports that the order is out of date, and after larger changes to the language server, record it again and commit `.github/scripts/cli-order.txt`:

```sh
node .github/scripts/cli-order.mjs
```

This builds the CLI, then runs `salp lsp` and relinks until all loaded code pages are covered. A release without a usable order uses the regular build.

[`packages.yml`](../.github/workflows/packages.yml) builds everything for a release. The data, the frontend of the app and the WASM engines of the websites are built once on Linux, and the extension is packaged there from the finished CLI archives. Only the native programs need a machine of their platform.

To build and test an archive on your computer:

```sh
node .github/scripts/package-cli.mjs --platform darwin-aarch64
node .github/scripts/smoke-cli.mjs --archive dist/salp-darwin-aarch64.tar.gz
```

## Data

A release uses the newest commit of [`salplabs/data`](https://github.com/salplabs/data) instead of the one in `data.json`. All jobs use the same commit. After all builds and CI have passed, the workflow tags it with the version of the release. If the tag already exists, for example in a rerun, the release uses the tagged commit.

A patch for an older version uses the commit in its `data.json`, because the newest data may need a newer Salp. Before tagging the patch, run `cargo bedrock-data --pin v0.14.2` on its branch with the version you are patching. The existing pin can be older than the data of that release.

Nightlies also use the newest data, but don't tag it. If the channel update fails, rerun the failed job. It reuses the published nightly and records the two commits in the channel notes only after uploading `latest.json`.

## What a release updates

After a tag such as `v0.2.0` or `v0.2.0-alpha.1`, [`release.yml`](../.github/workflows/release.yml) tags the data and publishes the GitHub release. The npm, Marketplace and web jobs can then run in parallel. The actions job waits for web deployment when one is scheduled.

1. **Data:** [`salplabs/data`](#data) gets the same tag.
2. **GitHub release:** the CLI, the desktop app and a VS Code package for each platform.
3. **npm:** [Pegea](../packages/pegea) as `@salplabs/pegea`. Alphas, betas and release candidates get the tag `beta`, and patches for an older version a tag such as `release-0.14`.
4. **VS Code:** the packages go to the Visual Studio Marketplace. Alphas, betas and release candidates are pre-releases there. The Marketplace only takes plain versions, so `0.2.0-alpha.1` is `0.2.10001`, a beta `0.2.20001` and a release candidate `0.2.30001`.
5. **Web:** the site, the browser IDE and the phone page, as in [Web deployment](web-deployment.md). Prereleases only go there until there is a stable release.
6. **GitHub Actions:** [`salplabs/actions`](https://github.com/salplabs/actions) is replaced with a copy of `packages/actions` and gets the same tag. Don't edit it there, because the next release overwrites it. Reruns don't move tags. Once there is a stable release, alphas, betas and release candidates only add their tag. Nightlies change nothing.

A patch for an older version, such as `v0.14.3` after `v0.15.0`, gets its GitHub release, packages and tags, but doesn't become the latest release, deploy the web apps or move `main` of the actions.

If jobs fail because GitHub has no runner or the network is down, [`rerun.yml`](../.github/workflows/rerun.yml) restarts them, twice at most. For other failures, rerun the failed jobs yourself. They skip what is already published.

Workflows use the actions from `@main`, which has the latest stable release, or until there is one, the newest alpha, beta or release candidate. That is also the Salp version they install. Existing comments load their icons from `assets/` on `main`, so renaming or changing a file there affects them. The actions download the archives by name, so renaming an archive requires a change in the action.

### Nightlies

[`nightly.yml`](../.github/workflows/nightly.yml) runs every night if Salp or its data changed and CI has passed for the newest commit, and only once there is a stable release. It publishes:

- The CLI and the desktop app, as a GitHub pre-release. The last seven are kept.
- The VS Code extension, as a pre-release. The Marketplace only takes plain versions, so its last number is the date: `0.2.20270101`.
- The browser IDE, on `nightly.salp.app`. Browsers keep the projects of each host apart, so it can't change those of the stable IDE.

npm gets no nightlies, because its versions can't be removed later.

### Set up once

Releases only run in `salplabs/salp` while it is public. Create these environments under **Settings → Environments** and allow only `v*` tags in them. `Build App`, `Deploy Web` and `Publish VS Code` also need the branch `main`, for nightlies:

| Environment                      | Holds                                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `Build App`                      | The key that signs [desktop updates](desktop-updates.md#signing)                                           |
| `Deploy Web`                     | The variable `CLOUDFLARE_ACCOUNT_ID`, and the secret `CLOUDFLARE_API_TOKEN` that can edit the four Workers |
| `Publish Data`                   | The secret `DATA_DEPLOY_KEY`: the private half of a deploy key of `salplabs/data` with write access        |
| `Publish Actions`                | The secret `ACTIONS_DEPLOY_KEY`: the private half of a deploy key of `salplabs/actions` with write access  |
| `Publish npm`, `Publish VS Code` | Nothing. npm and the Marketplace trust them by name                                                        |

`salplabs/data` must be public, because every build downloads the data from there. Protect its `main` branch and its `v*` tags against moving and deleting. In `salplabs/salp`, make the checks **CI passed** and **Pull request title** required for `main`.

Deploy each Worker once by hand first. For nightlies, run `SALP_WEB_CHANNEL=nightly pnpm -C apps/ide deploy:cloudflare`.

npm trusts `release.yml` in the environment `Publish npm` for `@salplabs/pegea`. To set this up for another package, publish a placeholder by hand first, because npm trusts a workflow only for an existing package:

```sh
npm trust github @salplabs/<name> --file release.yml --repo salplabs/salp --env "Publish npm" --allow-publish
```

The Visual Studio Marketplace trusts the workflows through policies of the publisher `salplabs`, under **Trusted Publishing** at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage). It needs one policy for `release.yml` and one for `nightly.yml`, both with the environment `Publish VS Code`. A new policy expires if nothing is published with it in time, so add or renew it shortly before.

The extension isn't on Open VSX yet. `pnpm -C apps/vscode verify:release` can publish there too (`--publish ovsx`), once the namespace `salplabs` exists and the extension was published by hand once.

`salplabs/actions` must be public, because workflows and the images in comments load from it.
