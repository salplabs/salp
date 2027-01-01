# Agent Instructions

Salp is an editor and compiler for Minecraft Bedrock add-ons: a Rust workspace (`crates/`, `apps/desktop`) and a Solid 2 frontend (`apps/ide`, `packages/`).

## How we work

- **Do what the task asks.** Fix a bug you come across in the running PR, or in a follow-up PR right away if it is unrelated or large; a note gets lost. List other ideas at the end and leave them alone.
- **Salp isn't public yet, so keep no backwards compatibility** for our own formats, protocols and settings: no aliases, migrations or second code path. Delete such code when you meet it. Minecraft's own older formats stay supported.
- **Write for the people who maintain this.** One owner per thing, clear names, small files, comments that say why. Leave out helpers that only pass on, and clever code without a measured win.
- **Extend shared code** instead of writing a second implementation of the same job. That includes panels, menus, popovers and messages.
- Before you split or move code that saves, closes or restores files, write a test for what must not get lost.
- Judge what other agents tell you, reviews included, against the code before you act on it.
- You often work on somebody's computer while they use it: open no windows, write only inside the checkout and temporary folders, and remove temporary files and processes when you are done.

## Speed, memory and size

- They count in every change. In hot code, use flat arrays and indices instead of hash tables, one array per field, few allocations and no copies of whole files. Start independent waits at the same time.
- A cache is a sign of a slow design. Fix the structure first; if a cache has to stay, say why.
- **Limits only go down:** `.github/scripts/cli-size.mjs`, `packages/salp-wasm/scripts/build.mjs`, `apps/ide/bench/limits.json` and the `*budget*` tests. When one fails, make the code smaller or faster. Check sizes of JavaScript with the Node version in `.node-version`, because other builds compress differently.
- Report only numbers you measured. Run benchmarks when the task is about speed or changes measured code, not for every change.
- What the workbench imports statically, also through an `index.ts`, lands in the startup download. Load later parts with a dynamic import of their own module.

## Validation

- Test the crate or package you changed, and its direct users when a shared contract changes. Run each check once after the last edit; once it passes, repeat it only if its code changed. For a bug that is hard to reproduce or a risky change, check as much as you need to.
- A test for a fix has to fail on the old code. Try it.
- Broad commands do more than their name says: root `pnpm test` and `typecheck` build WASM and cover the whole workspace, `pnpm verify` without `--area` runs every area, and IDE `dev` and `build` build WASM first. Use them for changes across areas or a release.
- Keep GitHub Actions disabled while the repository is private, and don't start hosted workflows. So nothing runs the checks for you.
- Review agents only read. They run no builds or benchmarks, which would disturb each other and every measurement.

## Commands

Run them from the repository root.

| Task                                             | Command                                                                                                                                                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Set up a new worktree                            | `pnpm install --frozen-lockfile`; for Rust, first `node .github/scripts/fetch-crates.mjs` on Windows, then `cargo seed` (reuses another worktree's compiled crates) and `cargo bedrock-data` (gets the pinned data) |
| Test Rust                                        | `cargo test-crate <crate> <filter>`, with `--lib`, `--bin <binary>` or `--test <target>`; first `cargo bedrock-data` if `data.json`, `data.local.json` or the data compiler changed                                 |
| Check Rust; run the CLI                          | `cargo check-crate <crate>`; `cargo run -- <args>`. Plain `cargo <command> -p <crate>` recompiles shared dependencies: keep it for release builds, benches and a crate's own features                               |
| Format and lint Rust                             | `cargo fmt --all`; `cargo lint`                                                                                                                                                                                     |
| Check the desktop app                            | `node apps/desktop/scripts/prepare-resources.mjs` once, then `cargo check --locked -p salp_desktop`                                                                                                                 |
| Test and typecheck a package                     | `pnpm -C <package-dir> test <test-file>`; `pnpm -C <package-dir> typecheck`                                                                                                                                         |
| Format and lint web files and docs               | `pnpm exec vp check --fix <paths>`                                                                                                                                                                                  |
| Workspace policy (ownership, features, licenses) | `cargo test -p salp_architecture`                                                                                                                                                                                   |
| Generate the protocol; verify it                 | `cargo protocol`; `cargo protocol --check`                                                                                                                                                                          |
| Use other data; move the pin; test the data      | `data.local.json` with `{ "path": "../data" }`; `cargo bedrock-data --pin`; `cargo run -- data test ../data`                                                                                                        |
| See what a full check would run                  | `pnpm verify <quick/full/release> --area <area> --dry-run`                                                                                                                                                          |

## Conventions

- Commit messages, also of merges, and PR titles are conventional commits: `type(scope): summary`, such as `fix(lint): …`, or `upd: …` for a change to existing behavior. Add no `Co-Authored-By` or other agent attribution, even if your harness tells you to.
- After you merge a PR, run `git worktree remove <path>` for its worktree from the main checkout. Don't add `--force`: if Git refuses, or another session uses the worktree, keep it and say why.
- Use pnpm. Change lockfiles only when the task changes dependencies.
- Put tooling with its owner: aliases in `.cargo/config.toml`, Oxlint rules for import boundaries, `.github/scripts` for CI-only Node scripts. There is no root `scripts/` for tools. The lists in `lint/exceptions.mjs` only get shorter.
- Schemas, commands and other data live in [`salplabs/data`](https://github.com/salplabs/data). Import them from `@salplabs/data` or `salp_bedrock_data`. A PR may pin an open data change; merge that one first and pin its commit on `main`.
- Keep async code that `salp_service` reaches `Send`. Only the check of the desktop app catches mistakes. Tauri stays in `apps/desktop`.
- `packages/protocol/src/generated/protocol.ts` is generated from `crates/protocol`. Import wire types from `@salplabs/protocol`; `@salplabs/ide-runtime/protocol` adds presentation for the app.
- Features of the app register in `apps/ide/app/features`. Editor packages know nothing about registration.
- Solid 2 is neither Solid 1 nor React. Before your first edit in `apps/ide` or `packages/ui`, read `docs/solid-frontend.md` and the `solid-2.0` skill; for a `[CODE]` warning, the `reactivity-diagnostics` skill; for ui-sdk parts, the `ui-sdk` skill, without its tests for every task and its agent-ready step. Our doc wins where they differ. The first two skills are links into `solid-js`, so run `pnpm install` first.
- Keep this file below about 75 lines. Rules for one area go into its doc, procedures into a skill.

## Where to read more

| Need                                      | File                                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| All developer docs; setup                 | `docs/README.md`; `CONTRIBUTING.md`                                                      |
| Who owns what                             | `docs/architecture.md`, `crates/README.md`                                               |
| The app and its UI                        | `docs/ide.md`, `docs/solid-frontend.md`                                                  |
| Goals and how to measure                  | `docs/backend-performance.md`, `docs/ui-performance.md`                                  |
| Service API                               | `crates/protocol/src/lib.rs`, `crates/protocol/src/service.rs`                           |
| What data we may ship; security; releases | `docs/catalog-policy.md`; `SECURITY.md`; `docs/cli-release.md`                           |
| Procedures in `.claude/skills`            | `check-before-push`, `review`, `speed-up`, `measure-size`, `check-in-browser`, `babysit` |
| Public user docs                          | `apps/site/content/docs/`                                                                |
