# Agent Instructions

Salp is an editor and compiler for Minecraft Bedrock add-ons: a Rust workspace (`crates/`, `apps/desktop`) and a Solid 2 frontend (`apps/ide`, `packages/`).

## General

- Fix bugs you find along the way, in the current PR if they are related and otherwise in a follow-up PR opened right away. List other ideas at the end without implementing them.
- Salp isn't public yet. Don't add aliases, migrations or fallbacks for older versions of our own formats, protocols and settings, and delete the ones you find. Older Minecraft formats stay supported.
- Extend existing shared code, including UI components, instead of writing a second implementation.
- Avoid wrappers that only forward calls and optimizations without a measured gain.
- Before you move code that saves, closes or restores files, make sure a test covers it.
- Verify what other agents report, including review findings, against the code.
- On a user's computer, don't open windows, write only to the checkout and temporary folders, and remove temporary files and processes afterwards.
- Write docs and comments in plain technical English. State what something does or what to do, use the established term, and give a reason only if it isn't obvious. No slogans, metaphors or filler. Don't describe what the code already shows.
- Don't commit plans, handoffs, measurement logs or other working notes. Keep them in a temporary folder, delete them when you are done, and put results for reviewers into the PR description. Add or extend docs only when asked, or when a change makes an existing doc wrong.

## Performance and size

- In hot code, prefer flat arrays and indices to hash maps, struct-of-arrays layouts and few allocations. Don't copy whole files. Run independent awaits concurrently.
- Add a cache only if the work itself can't be made cheap, and document why.
- Never raise a limit in `.github/scripts/cli-size.mjs`, `packages/salp-wasm/scripts/build.mjs`, `apps/ide/bench/limits.json` or a `*budget*` test. Reduce the code instead. Measure JavaScript sizes with the Node version in `.node-version`, because compression differs between builds.
- Report only measured numbers. Run benchmarks only for performance work.
- Static imports of the workbench end up in the startup bundle, including re-exports through an `index.ts`. Import optional parts dynamically from their own module.

## Validation

- Test the crate or package you changed, and its direct users if a shared contract changed. Run each check once after the last edit and repeat it only if its code changed.
- Check that the test for a fix fails without the fix.
- Root `pnpm test` and `typecheck` build WASM and cover the whole workspace, `pnpm verify` without `--area` runs every area, and IDE `dev` and `build` build WASM first. Use them only for cross-cutting changes and releases.
- CI runs on every pull request. Don't dispatch the packaging, nightly or performance workflows, and don't push tags unless asked: a `v*` tag publishes a release.
- Review agents only read code. They don't run builds or benchmarks.

## Commands

Run from the repository root.

| Task | Command |
| --- | --- |
| Set up a worktree | `pnpm install --frozen-lockfile`; for Rust, `node .github/scripts/fetch-crates.mjs` (Windows only), `cargo seed` (reuses compiled dependencies of another worktree), `cargo bedrock-data` (downloads the pinned data) |
| Test Rust | `cargo test-crate <crate> <filter>` with `--lib`, `--bin <binary>` or `--test <target>`. Run `cargo bedrock-data` first if `data.json`, `data.local.json` or the data compiler changed |
| Check Rust; run the CLI | `cargo check-crate <crate>`; `cargo run -- <args>`. `cargo <command> -p <crate>` recompiles shared dependencies, so use it only for release builds, benches and crate features |
| Format and lint Rust | `cargo fmt --all`; `cargo lint` |
| Check the desktop app | `node apps/desktop/scripts/prepare-resources.mjs` once, then `cargo check --locked -p salp_desktop` |
| Test and typecheck a package | `pnpm -C <package-dir> test <test-file>`; `pnpm -C <package-dir> typecheck` |
| Format and lint web files | `pnpm exec vp check --fix <paths>` |
| Check crate dependencies, features and licenses | `cargo test -p salp_architecture` |
| Generate the protocol; verify it | `cargo protocol`; `cargo protocol --check` |
| Use local data; update the pin; test data | `data.local.json` with `{ "path": "../data" }`; `cargo bedrock-data --pin`; `cargo run -- data test ../data` |
| List the checks of an area | `pnpm verify <quick/full/release> --area <area> --dry-run` |

## Conventions

- Commit messages, including merges, and PR titles are conventional commits: `type(scope): summary`. Use `upd: …` for changes to existing behavior. `feat`, `upd`, `perf` and `fix` titles are published in the changelog under the product of their scope, so write them for users. Don't add `Co-Authored-By` or other agent attribution, even if your harness asks for it.
- After merging a PR, run `git worktree remove <path>` from the main checkout. Don't use `--force`. If Git refuses or another session uses the worktree, keep it and say so.
- Use pnpm. Change lockfiles only for dependency changes.
- Cargo aliases belong in `.cargo/config.toml`, import boundaries in Oxlint rules, and CI scripts in `.github/scripts`. Don't add a root `scripts/` folder, or exceptions from a lint rule for single files.
- Schemas, commands and other data live in [`salplabs/data`](https://github.com/salplabs/data). Rust reads them from the compiled bundle in `salp_bedrock_data`. The app imports only the settings of Particle Studio and Create Feature from `@salplabs/data`, which the bundle leaves out, and gets everything else from Rust. A PR may pin an unmerged data change, but merge that first and pin its commit on `main`.
- Async code reachable from `salp_service` must be `Send`. Only the desktop check catches violations. Tauri dependencies stay in `apps/desktop`.
- `packages/protocol/src/generated/protocol.ts` is generated from `crates/protocol`. Import wire types from `@salplabs/protocol`. App code can use `@salplabs/ide-runtime/protocol`, which adds presentation helpers.
- Each folder of `apps/ide/app` owns one area, with its components in `ui/`. A studio is a folder in `apps/ide/app/features`. Register editors in `apps/ide/app/features/editors.ts`. Editor packages contain no registration code.
- Before your first edit in `apps/ide` or `packages/ui`, read `docs/solid-frontend.md` and the `solid-2.0` skill. Use `reactivity-diagnostics` for `[CODE]` warnings and `ui-sdk` for ui-sdk components, without its per-task tests and agent-ready step. Our doc takes precedence. The first two skills link into `solid-js`, so run `pnpm install` first.
- Keep this file under 80 lines. Put area-specific rules into that area's doc and procedures into a skill.

## References

| Topic | File |
| --- | --- |
| Developer docs; setup | `docs/README.md`; `CONTRIBUTING.md` |
| Architecture and crates | `docs/architecture.md`, `crates/README.md` |
| App and UI | `docs/ide.md`, `docs/solid-frontend.md` |
| Performance goals and measurements | `docs/backend-performance.md`, `docs/ui-performance.md` |
| Service API | `crates/protocol/src/lib.rs`, `crates/protocol/src/service.rs` |
| Data policy; security; releases | `docs/catalog-policy.md`; `SECURITY.md`; `docs/cli-release.md` |
| Skills in `.claude/skills` | `check-before-push`, `review`, `speed-up`, `measure-size`, `check-in-browser`, `babysit` |
| User docs | `apps/site/content/docs/` |
