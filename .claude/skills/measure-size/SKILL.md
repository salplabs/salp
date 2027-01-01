---
name: measure-size
description: Finds the cause of size growth in the CLI, the WebAssembly engines or the startup download of the app, and reduces it. Use when a size check or budget test fails, when asked about the size of a build, and before adding a dependency or large feature.
---

# Measure size

Limits are never raised. [Backend performance](../../../docs/backend-performance.md#size) lists all checks and where their limits are.

## Measure

| Target | Command |
| --- | --- |
| CLI, total and per crate | `node .github/scripts/cli-size.mjs` on a Mac with Apple Silicon. Other systems only build |
| Workspace and world WASM | `pnpm build:wasm --release` prints raw and compressed sizes |
| Startup download | `pnpm -C apps/ide bench:ui` (`download`). Needs the release WASM. `--quick` reports the size without checking the limit |
| Editor packages | `pnpm -C <package-dir> test <*budget.test.ts>` |
| Renderer | `pnpm -C packages/pyrosome size` |

Use the Node version in `.node-version`, because compression differs between builds. Compare with the base commit of your branch, built the same way. It may already be close to the limit.

## Find the cause

Rust:

- The linker attributes inlined code to the calling crate, so a crate can grow because of a change in another one. Compare `text` and `executable` as well.
- `salp_cli` includes code that is compiled at its use site: async functions and `serde` implementations of types from all crates.
- For sizes per function, keep the linker map. `buildCli` in `cli-size.mjs` passes `-Wl,-map` and deletes the file afterwards. Compare the symbol sizes of both builds.

App:

- A static import includes the whole module, and an `index.ts` everything it re-exports. Follow the imports from `apps/ide/app/boot/main.tsx`.
- `apps/ide/build/checkWebBuild.mjs` reports studios in the startup bundle.

## Reduce

Measure after each step.

1. Delete code that the change replaced and unused features of dependencies.
2. Reduce monomorphization. Generic functions, sorts, containers and `Deserialize` implementations are compiled per type. Move the body into a non-generic function or reuse an existing type. `salp_json::from_value` generates less code than `serde_json::from_value`.
3. Use a `Vec` with a linear search instead of a map for a few entries.
4. Keep async functions small, because each becomes a state machine. Move synchronous work into regular functions.
5. Move code that startup doesn't need into its own module with a dynamic import.
6. Reduce surrounding code.

Don't accept slower hot paths or unreadable code for a smaller size.

Lower the limit if the reduction is permanent. Report the size before and after and the limit, from the same kind of build.
