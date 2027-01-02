---
name: check-before-push
description: Selects the checks for a change by the files it touches. Use before pushing, opening or merging a PR, and when asked whether a branch is ready.
---

# Check before push

CI selects checks by changed path on pull requests. Run the relevant checks locally before pushing.

```sh
git diff --stat "$(git merge-base HEAD origin/main)"
node .github/scripts/verify.mjs areas --base origin/main
pnpm verify full --area <area> --dry-run
```

The areas are `tools`, `architecture`, `rust`, `ide`, `desktop` and `vscode`. The dry run prints the commands. Run those that cover a small change, and the whole area for a large one.

| Changed | Checks |
| --- | --- |
| Rust crate | `cargo fmt --all`, `cargo lint`, `cargo test-crate` for it and the crates that use it |
| `Cargo.toml`, features, a new crate or dependency | `cargo test -p salp_architecture`, and `pnpm verify full --area architecture` for builds with fewer features |
| `crates/protocol` | `cargo protocol`, then typecheck `apps/ide` and `packages/ide-runtime` |
| Solid code | test and typecheck of the package, `pnpm -C apps/ide test:lint` |
| `.github/scripts`, build scripts | `pnpm verify full --area tools` |
| Docs | open the changed links |

## Additional checks and platform requirements

- **Desktop:** async code reachable from `salp_service` must be `Send`, which only the desktop app checks. Run `node apps/desktop/scripts/prepare-resources.mjs` once, then `cargo check --locked -p salp_desktop`.
- **WebAssembly:** after changes to the engine or protocol, run `pnpm verify:wasm --release`. It includes the size limits.
- **CLI size:** only `pnpm verify release --area rust` includes it. After larger Rust changes, run `node .github/scripts/cli-size.mjs` on a Mac with Apple Silicon.
- **Startup download and UI speed:** after changes to startup code or shared UI, run `pnpm -C apps/ide bench:ui` on an idle computer.
- **WebKit:** the Mac and Linux apps use it. After changes to input, focus, layout or drawing, use [`check-in-browser`](../check-in-browser/SKILL.md).
- **Other systems:** `cargo lint` skips code behind `cfg(windows)` and `cfg(target_os = …)`. Try `cargo clippy -p <crate> --target x86_64-pc-windows-msvc`. It needs `rustup target add`, and a C compiler for the target if the crate compiles C code. If that fails, mention it in the PR.
- **VS Code:** `pnpm -C apps/vscode test:host` tests the packaged extension and opens a window. Ask before running it on a user's computer.

If a limit fails, see [`measure-size`](../measure-size/SKILL.md) or [`speed-up`](../speed-up/SKILL.md).

## Before the push

1. Read the diff for leftovers, debug output and unrelated files.
2. Run `git diff --check`.
3. After a merge or rebase, repeat the checks whose code changed.
4. List in the PR what you ran and what you couldn't.
