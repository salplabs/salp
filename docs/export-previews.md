# Exports from CI

New standalone projects and `salp ci init` install two GitHub workflows by default. `salp-build.yml` runs `salp ci` and uploads the exports. `salp-preview.yml` updates one pull request comment with the current downloads and comparison pages. See the [walkthrough](../apps/site/content/guides/pull-request-previews/index.mdx) and [CI reference](../apps/site/content/docs/3.cli/3.ci.md). This page explains the decisions behind them.

## Versions

Minecraft only replaces an add-on when the new one has a higher version. CI stores nothing between runs, so Salp uses the number of the run:

- The version is the highest pack version plus the run number, which only goes up.
- Each pull request and branch gets its own UUIDs, so their add-ons can be installed side by side.
- Tags keep the UUIDs and versions written in the packs.

Two things to know: renaming the workflow file changes the UUIDs, and lowering a pack's version also lowers the version of its next builds.

## Security

- A build needs only `contents: read`, so pull requests from forks work without any secrets.
- `salp ci` refuses to run on `pull_request_target`. Its files would replace those of the main branch.
- A second workflow writes the comment, because the first isn't allowed to. It must never check out or run code from the pull request.
- File names and `salp-preview.json` come from the pull request's build, so the job only shows plain names of Minecraft files, bounded numbers and plain words.
- The job never publishes files from a fork again. A fork could give its files any UUID.

## The comment

Events arrive late, twice, out of order or not at all. So an event only says which pull request to look at, and `src/preview.mjs` asks GitHub for its current commit and the latest run of that commit. It asks again right before it writes. Only that run's files are ever linked.

- GitHub has no event for expired files, so the workflow also runs once a day. GitHub pauses schedules in public repositories after 60 days without activity.
- `requested` isn't sent for reruns. `in_progress` is, so the workflow uses it for those.
- The Phone card opens a static page on `preview.salp.dev`. A versioned URL fragment carries GitHub IDs, file names, sizes and access hints. The page reconstructs only GitHub artifact and Salp pre-release URLs. Never put credentials or signed links in the fragment. Its contents are visible to the reader, browser history and page scripts. Keep the host free of third-party scripts and analytics. The script-free HTML artifact is the fallback for long or unrepresentable links and is also linked under How to install.
- Icons come from the public `salpland/actions` repository, so a comment never needs an image of a private one.

The comparison with the base uses `git diff` and a second build of the base commit, in the read-only job.

## In this repository

The workflows for this repository are in `.github/disabled-workflows` and stay there while it is private. They build [examples/export-preview](../examples/export-preview).

## Check

```sh
cargo test -p salp_export
cargo test -p salp_cli --bin salp ci::
pnpm -C packages/actions test
```
