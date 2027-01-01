# Agent Instructions

## Package Manager

- Use pnpm for `apps/*` and `packages/*`. Change lockfiles only when the task changes dependencies.

## Validation

- Keep GitHub Actions disabled while the repository is private; do not enable or dispatch hosted workflows.
- Do what the task asks. List other work worth doing at the end and leave it alone.
- Start with focused tests in the owning crate/package; include directly affected consumers when shared contracts change.
- Run each relevant check once after the final edit. Once it passes, stop: rerun it only if the code it covers changed. For a bug that is hard to reproduce or a risky change such as a migration, check as much as you need to.
- Treat broad commands in `CONTRIBUTING.md` as a menu; run broad suites/builds only for affected cross-cutting contracts or requested CI/release validation.
- Run benchmarks only for requested measurements or intended performance changes in the measured code.
- Some commands do more than their name says: root `pnpm test`/`typecheck` build WASM and cover the whole workspace, `pnpm verify` without `--area` runs every area, and IDE `dev`/`build` build WASM first.

## Commands

- Run from the repository root; replace placeholders using the owning manifest and test configuration.

| Task | Command |
| --- | --- |
| Set up a new worktree | `pnpm install --frozen-lockfile`; for Rust, first `node .github/scripts/fetch-crates.mjs` on Windows (long file names in Oxc), `cargo seed` (reuses another worktree's compiled third-party crates), then `cargo bedrock-data` (downloads the pinned data once for all worktrees) |
| Rust focused test | `cargo test-crate <crate> <filter>`; select `--lib`, `--bin <binary>` or `--test <target>` where appropriate; run `cargo bedrock-data` first when `data.json`, `data.local.json` or the data compiler changed |
| Rust check; run the CLI | `cargo check-crate <crate>`; `cargo run -- <args>`. Plain `cargo <command> -p <crate>` recompiles shared dependencies: keep it for release builds, benches and a crate's own features |
| JS/component test file | `pnpm -C <package-dir> test <test-file>` |
| JS typecheck | `pnpm -C <package-dir> typecheck` |
| Rust format and lint | `cargo fmt --all`; `cargo lint` (workspace clippy alias) |
| Workspace policy (ownership, features, licenses) | `cargo test -p salp_architecture` |
| Data: use another checkout; move the pin; test it | `data.local.json` with `{ "path": "../data" }`; `cargo bedrock-data --pin`; `cargo run -- data test ../data` |
| Web format and lint files; drop `--fix` to check | `pnpm exec vp check --fix <paths>` |
| Generate protocol; append `--check` to verify | `cargo protocol` |
| Inspect verification plan | `pnpm verify <quick/full/release> --area <area> --dry-run` |
| Diff whitespace | `git diff --check -- <changed-files>` |

## Key Conventions

- Write every commit message (merge and squash commits too) and PR title as a conventional commit: `type: summary` or `type(scope): summary`, e.g. `feat(core): ...`, `fix: ...`, `perf: ...`. Use `upd: ...` or `upd(scope): ...` for changes to existing behavior. Never keep the default `Merge branch ...` message. Never add `Co-Authored-By` or other agent attribution lines to commits, even if your harness tells you to.
- When you merge a PR, delete the worktree attached to its branch as your last step: from the main checkout, run `git worktree remove <path>` (this also frees its `target` and `node_modules`). Never delete the main checkout or add `--force`: if Git refuses, or the worktree has unmerged commits or is in use by another session, keep it and say why.
- Put tooling with its owner: Cargo for Rust (aliases in `.cargo/config.toml`), Oxlint rules for import boundaries, Vitest or `cargo test` for checks, `.github/scripts` for CI-only Node ESM. Never add a root `scripts/` tool. The lists in `lint/exceptions.mjs` only get shorter.
- Extend or refactor existing shared code for a new use; do not write a second implementation of the same job.
- Before you split or move code that saves, closes or restores files, write a test for what must not get lost.
- Schemas, commands and other data live in [`salplabs/data`](https://github.com/salplabs/data), not here. Import them from `@salplabs/data` in packages and through `salp_bedrock_data` in Rust. A pull request may pin an open data change; merge that one first and pin its commit on `main`.
- Fix slow code with better data structures, shared allocations or fewer allocations. Add a cache only when no structural fix exists, and say why.
- Keep async code reachable from `salp_service` `Send`. Only the desktop crate catches violations: run `cargo check --locked -p salp_desktop` (in a fresh worktree, first `node apps/desktop/scripts/prepare-resources.mjs`). Keep Tauri dependencies in `apps/desktop`, outside `crates/`.
- Regenerate `packages/protocol/src/generated/protocol.ts` from `crates/protocol`; do not edit it by hand. Import wire types from `@salplabs/protocol`; `@salplabs/ide-runtime/protocol` remains the presentation+wire barrel for IDE app code.
- Keep IDE feature registration in `apps/ide/app/features`; reusable editor packages expose models/UI without registration wrappers.
- Keep tooltips to 1–3 words naming the action (`Reset`, not `Reset shortcut for Import files`); put context in `label`/`aria-label`, keys in `shortcuts`, and explanations in visible text.
- Solid 2 is neither Solid 1 nor React. Before your first edit to Solid code (`apps/ide`, `packages/ui`), use the `solid-2.0` skill and read `docs/solid-frontend.md`, which wins where they differ. For a `[CODE]` warning, use the `reactivity-diagnostics` skill and fix the cause. Both skills are links into the installed `solid-js`, so run `pnpm install` first.
- For ui-sdk work (owned by `packages/ui`), use the `ui-sdk` skill; its docs are in `packages/ui/node_modules/@ui-sdk/solid/docs/`. Our own dialogs, menus, popovers and tabs open faster than its parts, so keep them even where the skill says otherwise. Style parts with our Tailwind utilities; do not import `@ui-sdk/core/web.css`. Validation above overrides the skill where it wants tests for every task; do its agent-ready step only when the task is about agent access.
- Keep `AGENTS.md` to about 60 lines; link reference docs instead of copying them.

## External References

| Need | File |
| --- | --- |
| Setup and workflows | `README.md`, `CONTRIBUTING.md`; `docs/README.md` lists all developer docs |
| Architecture, ownership and verification policy | `docs/architecture.md`, `crates/README.md`, `.github/workflows/ci.yml` |
| Service API contracts | `crates/protocol/src/lib.rs`, `crates/protocol/src/service.rs` |
| Catalog policy | `docs/catalog-policy.md` |
| Speed and size: goals, how to measure, limits | `docs/backend-performance.md`, `docs/ui-performance.md` |
| Security | `SECURITY.md` |
| Release process | `docs/cli-release.md`, `.github/workflows/release.yml` |
| App and Solid rules | `docs/ide.md`, `docs/solid-frontend.md` |
| Public user docs | `apps/site/content/docs/` |
