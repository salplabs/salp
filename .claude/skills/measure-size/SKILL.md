---
name: measure-size
description: Finds out what makes the CLI, the WebAssembly engines or the startup download of the app larger, and how to get back under the limit. Use when a size check or a budget test fails, when asked why something grew or how to make it smaller, and before adding a dependency or a large feature.
---

# Measure size

Limits only go down, so a failed size check means making code smaller. [Backend performance](../../../docs/backend-performance.md#size) lists every check and where its limit is.

## Measure

| What                          | Command                                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| CLI, as a whole and per crate | `node .github/scripts/cli-size.mjs`, on a Mac with Apple Silicon. Elsewhere it only builds            |
| Workspace and world engine    | `pnpm build:wasm --release` prints the raw and the compressed size                                    |
| Startup download              | `pnpm -C apps/ide bench:ui`, the `download` limit. Needs the release engines once. `--quick` skips it |
| An editor package             | its `*budget.test.ts`, with `pnpm -C <package-dir> test <file>`                                       |
| Renderer                      | `pnpm -C packages/pyrosome size`                                                                      |

Use the Node version in `.node-version` for everything compressed: other builds compress differently, so the same code can pass or fail. Compare with the commit your branch starts from, built the same way, before you look for a cause. It may have been close to the limit already.

## Find what grew

**Rust**

- The per-crate table is a hint. The linker counts inlined code for the crate that calls it, so a crate can grow because of another one. Look at `text` and `executable` as well.
- `salp_cli` also carries what is compiled where it is used: async functions and the `serde` code of types from every crate.
- For single functions, keep the linker's map. `buildCli` in `cli-size.mjs` passes `-Wl,-map` and deletes the file afterwards. Each line has a size and a symbol, so sort by size and compare the two builds by symbol.

**App**

- Static imports pull in their whole module, and an `index.ts` pulls in everything it exports again. Follow the imports from `apps/ide/solid/main.tsx` to the new code.
- `apps/ide/build/checkWebBuild.mjs` names a studio that got into the startup code.

## Make it smaller

Try these in order, and measure after each one.

1. **Delete** what the change replaced, and features of dependencies that never run.
2. **Compile generic code once.** Each type gets its own copy of a generic function, a sort, a container or a `Deserialize`. Move the body into a function without type parameters, or reuse a type that is already there. `salp_json::from_value` needs less code than `serde_json::from_value`.
3. **Use a `Vec` for a few entries.** A search through a short list is less code than a map, and often faster.
4. **Make async functions small.** Each becomes a state machine. Keep the waiting in a thin function and the work in an ordinary one.
5. **Load later.** Give code that startup doesn't need its own module and import it dynamically.
6. **Shrink something next to it** if your code is already as small as it gets.

Keep a smaller version only if it isn't slower where speed counts and is still pleasant to read.

## Finish

Lower the limit when something shrank for good. Report the size before and after and the limit, all from the same kind of build.
