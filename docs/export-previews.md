# Exports from CI

New standalone projects and `salp ci init` install two GitHub workflows. `salp-build.yml` runs `salp ci` and uploads the exports. `salp-preview.yml` maintains one comment per pull request with downloads and comparison pages. See the [walkthrough](../apps/site/content/guides/pull-request-previews/index.mdx) and the [CI reference](../apps/site/content/docs/3.cli/3.ci.md) for their use. This page documents the design.

## Versions

Minecraft only replaces an add-on with a higher version, and CI keeps no state between runs.

- The version is the highest pack version plus the run number.
- Each pull request and branch has its own UUIDs, so their add-ons can be installed side by side.
- Tags keep the UUIDs and versions of the packs.

Renaming the workflow file changes the UUIDs. Lowering a pack's version also lowers the version of the next builds.

## Security

- Builds only need `contents: read`, so pull requests from forks work without secrets.
- `salp ci` refuses to run on `pull_request_target`, where its files would replace those of the main branch.
- The comment is written by a second workflow with write access. It must not check out or run code from the pull request.
- File names and `salp-preview.json` are untrusted. The job only prints plain names of Minecraft files, bounded numbers and plain words.
- The job doesn't republish files from forks, because their UUIDs can't be trusted.

## Comment

Events can be late, duplicated, out of order or missing. An event therefore only identifies the pull request. `src/preview.mjs` requests its current commit and the latest run of that commit, checks both again before writing, and links only the files of that run.

- GitHub has no event for expired artifacts, so the workflow also runs daily. GitHub disables schedules in public repositories after 60 days without activity.
- GitHub blocks `pull_request_target` in public repositories, so the workflow uses `pull_request` to notice that a pull request was closed. Pull requests from forks only get a read-only token there. The daily run updates their comments, for pull requests closed in the last week.
- Reruns send `in_progress` but not `requested`.
- The Phone card links to a static page on `preview.salp.app`. The URL fragment contains GitHub IDs, file names and sizes, from which the page builds links to GitHub artifacts and Salp's pre-releases. Don't put credentials or signed URLs into it, because it is stored in the browser history and readable by scripts. The host has no third-party scripts or analytics. If the URL would be too long, the comment links to an HTML artifact without scripts.
- Icons come from the public `salplabs/actions` repository.

The comparison uses `git diff` and a second build of the base commit, in the read-only job.

## This repository

Its workflows are not turned on yet. They are in `.github/disabled-workflows`. They build [examples/export-preview](../examples/export-preview).

```sh
cargo test -p salp_export
cargo test -p salp_cli --bin salp ci::
pnpm -C packages/actions test
```
