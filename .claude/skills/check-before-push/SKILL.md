---
name: check-before-push
description: Picks the checks a change needs before it is pushed, by the kind of files it touches, including the ones that are easy to miss. Use before pushing, opening or merging a PR, and when asked whether a branch is ready.
---

# Check before push

GitHub Actions are disabled while the repository is private, so what you don't run here, nobody runs.

## Start with the plan

```sh
git diff --stat "$(git merge-base HEAD origin/main)"
pnpm verify full --area <area> --dry-run
```

The areas are `tools`, `architecture`, `rust`, `ide`, `desktop` and `vscode`. The dry run prints the commands. For a small change, pick the ones that cover it, and run the whole area when the change goes across it.

| You changed                                       | Run                                                                                                              |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A Rust crate                                      | `cargo fmt --all`, `cargo lint`, `cargo test-crate` for it and the crates that use it                            |
| `Cargo.toml`, features, a new crate or dependency | `cargo test -p salp_architecture`, and `pnpm verify full --area architecture` for the builds with fewer features |
| `crates/protocol`                                 | `cargo protocol`, then the typecheck of `apps/ide` and `packages/ide-runtime`                                    |
| Solid code                                        | test and typecheck of the package, `pnpm -C apps/ide test:solid-lint`                                            |
| `.github/scripts`, build scripts                  | `pnpm verify full --area tools`                                                                                  |
| Docs                                              | `pnpm exec vp check <files>`, and open the links you changed                                                     |

## Easy to miss

- **The desktop app.** It alone notices async code in `salp_service` that isn't `Send`. After changes there or below: `node apps/desktop/scripts/prepare-resources.mjs` once, then `cargo check --locked -p salp_desktop`.
- **The web engine.** Rust code that builds on your computer may not build for WebAssembly, or may fail there. After changes to the engine or protocol: `pnpm verify:wasm --release`. It also checks the size.
- **Size of the CLI.** Only `pnpm verify release --area rust` includes it. After more than small changes to Rust, run `node .github/scripts/cli-size.mjs` on a Mac with Apple Silicon.
- **Startup download and speed of the app.** No plan includes `pnpm -C apps/ide bench:ui`. Run it after changes to what loads at startup or to shared UI, while nothing else runs.
- **WebKit.** The Mac and Linux apps use it, and no plan does. Use the [`check-in-browser`](../check-in-browser/SKILL.md) skill after changes to input, focus, layout or drawing.
- **Other systems.** `cargo lint` skips code behind `cfg(windows)` or `cfg(target_os = …)` of another system. Try `cargo clippy -p <crate> --target x86_64-pc-windows-msvc` after `rustup target add`. Crates that compile C code also need a C compiler for that system. If it can't be checked here, say so in the PR.
- **VS Code.** `pnpm -C apps/vscode test:host` runs the packaged extension, but it opens a window. Don't run it unasked on somebody's computer.

If a size or speed limit fails, see [`measure-size`](../measure-size/SKILL.md) and [`speed-up`](../speed-up/SKILL.md). Limits are never raised.

## Before you push

1. Read your own diff once: leftovers, debug output, files that don't belong.
2. Run `git diff --check`.
3. Run each check once after the last edit. If you merge or rebase, repeat those whose code changed.
4. In the PR, say what you ran and what you couldn't.
