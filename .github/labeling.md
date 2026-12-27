# Automatic labels

Automatic runs of the Labels workflow are paused while the repository is private.
It can still be run manually with an issue or PR number to add existing repository
labels. Restore the `issues` and `pull_request_target` triggers in
`.github/workflows/labels.yml` to re-enable automatic labeling.

Issue forms assign a type directly. Their optional Area selection maps to an
`area:` label. Blank issues use clear title and text signals; ambiguous reports
can be labeled manually.

For pull requests, Conventional Commit titles select the type (`fix`, `feat`,
`docs`, `perf`, or maintenance types such as `refactor` and `chore`). Dependency
scopes and Dependabot select `type: dependencies`. A single checked Type in the
PR template is the fallback, followed by clear title wording. File paths select
areas and Rust/JavaScript labels, including both paths of renamed files.

Rules live in `.github/scripts/github-labels.mjs`. The workflow only adds labels that
already exist on the repository. It preserves all existing labels, including an
existing type, and never guesses status or contributor-help labels. If a
contribution changes scope, remove obsolete labels manually before rerunning.

The workflow uses trusted repository code and GitHub metadata. It never checks
out or executes contribution code, installs dependencies, or evaluates submitted
text. CI and release workflows retain their existing triggers.

Run focused checks with:

```sh
pnpm exec vp test --root .github/scripts github-labels
```
