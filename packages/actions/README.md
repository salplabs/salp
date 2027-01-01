<p>
  <a href="https://salp.app/guides/pull-request-previews">
    <img src="images/hero.webp" width="100%" alt="Salp: Play every pull request. GitHub Actions for Bedrock add-ons. A slider moves over a blocky mob and shows its new gold tooth.">
  </a>
</p>

# Salp for GitHub Actions

Give a mob a gold tooth, open a pull request and let your whole team meet it in Minecraft.\
**Free, open source, and nothing to host.**

[**Quick start**](#quick-start) ·
[Guide](https://salp.app/guides/pull-request-previews) ·
[Docs](https://salp.app/docs/cli/ci) ·
[Salp](https://github.com/salplabs/salp)

> [!WARNING]
> Salp is in **alpha**. Expect bugs and breaking changes.

![A pull request comment that says Ready to play, with cards for the add-on, a page for phones and a before and after comparison](images/comment.webp)

## From pull request to playable

<p>
  <img src="images/flow.svg" width="100%" alt="A pull request or a version tag goes in. Salp checks, builds and compares it in your own GitHub Actions, and keeps one comment up to date. Out come builds for Minecraft and phones, a before and after comparison, and files for a GitHub release.">
</p>

Everything runs in your own repository. Salp builds the add-on there exactly as it does on your computer.

## Review it like a player

<table>
  <tr>
    <td width="50%">
      <a href="https://salp.app/docs/cli/ci#see-what-changed"><img src="images/before-and-after.webp" alt="A mob before and after a change, side by side. On the right it has a new gold tooth"></a><br>
      <strong>Before and after</strong><br>Turn both versions of a model together.
    </td>
    <td width="50%">
      <a href="https://salp.app/docs/cli/ci#install-on-a-phone"><img src="images/phone.webp" alt="A page with a QR code, a download button and four short steps"></a><br>
      <strong>On your phone</strong><br>Scan the code and open the add-on.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="https://salp.app/docs/cli/ci#see-what-changed"><img src="images/changed-pixels.webp" alt="A mob's texture, darkened, with only the pixels of the new tooth in pink"></a><br>
      <strong>Changed pixels</strong><br>See what somebody painted, and nothing else.
    </td>
    <td width="50%">
      <a href="https://salp.app/docs/cli/ci#the-pull-request-comment"><img src="images/failed.webp" alt="A comment that says Build failed, with a red strip that says Errors to fix"></a><br>
      <strong>Mistakes, found early</strong><br>Jump from the comment to the line to fix.
    </td>
  </tr>
</table>

## Quick start

In your [Salp project](https://salp.app/guides/existing-addon):

```sh
salp ci init   # adds two workflow files
```

Commit both to your default branch and open a pull request. New projects made with Salp already have them.

<details>
<summary><strong>Add the files by hand</strong></summary>
<br>

The first workflow checks and builds your add-on.

```yaml
# .github/workflows/salp-build.yml
# Checks this project and builds it for Minecraft on every pull request.
# The `ci` profile in config.json chooses the exports. See https://salp.app/docs/cli/ci
name: Salp Build

on:
  pull_request:
  push:
    branches: [main]
    tags: ['v*']

permissions:
  contents: read

jobs:
  build:
    name: Check and build
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: salplabs/actions/build@main
```

The second one writes the comment. It never runs code from the pull request.

```yaml
# .github/workflows/salp-preview.yml
# Keeps one comment on each pull request with its Minecraft downloads.
# It never checks out or runs code of the pull request. See https://salp.app/docs/cli/ci
name: Salp Preview

on:
  workflow_run:
    workflows: [Salp Build]
    types: [requested, in_progress, completed]
  pull_request:
    types: [closed]
  # Once a day, for downloads that GitHub deleted and closed pull requests from forks.
  schedule:
    - cron: '23 4 * * *'

permissions:
  actions: read
  pull-requests: write

jobs:
  preview:
    name: Publish preview
    # Pull requests from forks can't write comments themselves. The first attempt was
    # announced by `requested`, so only reruns need `in_progress`.
    if: >-
      github.event_name == 'schedule' ||
      github.event.pull_request.head.repo.full_name == github.repository ||
      (github.event.workflow_run.event == 'pull_request' &&
      (github.event.action != 'in_progress' || github.event.workflow_run.run_attempt > 1))
    concurrency:
      group: salp-preview-${{ github.event.workflow_run.head_repository.full_name || github.event.pull_request.head.repo.full_name }}-${{ github.event.workflow_run.head_branch || github.event.pull_request.head.ref }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: salplabs/actions/preview@main
```

</details>

## Four actions

| Action                              | What it does                           |
| ----------------------------------- | -------------------------------------- |
| [**`build`**](build/action.yml)     | Checks your add-on and builds it       |
| [**`preview`**](preview/action.yml) | Keeps the comment up to date           |
| [**`release`**](release/action.yml) | Attaches the files to a GitHub release |
| [**`setup`**](setup/action.yml)     | Installs `salp` for your own workflows |

Use one with `salplabs/actions/build@main`.

### Then make it yours

- **Send a world along.** Testers land [right next to the new mob](https://salp.app/docs/cli/ci#choose-what-ci-makes).
- **Skip the login.** In public repositories, [anyone can download](https://salp.app/docs/cli/ci#direct-downloads-for-phones).
- **Release with a tag.** Push `v1.2.0`, and [the files are attached](https://salp.app/docs/cli/ci#attach-files-to-github-releases).

## Contributing

This repository is a copy that every stable Salp release updates. Found a bug or want to improve something? [Open an issue](https://github.com/salplabs/salp/issues) or a pull request in [`salplabs/salp`](https://github.com/salplabs/salp), where the actions live in `packages/actions`.

## License

Salp is open source under the [GNU AGPL 3.0](https://github.com/salplabs/salp/blob/main/LICENSE). **Anything you make with it is yours to sell.**

<sub>Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.</sub>
