# CLI and IDE backend performance

How to keep the Rust side fast and small, what it keeps in memory, and how to measure it. [Architecture](architecture.md) explains snapshots. [UI performance](ui-performance.md) covers the interface.

## Goals

|                                                     | Goal                                  |
| --------------------------------------------------- | ------------------------------------- |
| Completion while typing in a project of 3,000 files | median below 100 µs, p95 below 300 µs |
| Editing one character                               | below 5 µs                            |
| Peak memory in the same test                        | below 25 MB                           |
| CLI for Apple Silicon                               | below 35 MB                           |

MB are decimal. The limits in the checks are not the goals. They keep us from going backwards.

## Rules

- **The work for one edit depends on the edit,** not on the size of the file or project.
- **A cache hides a slow design.** Make the work behind it fast first. If you still need the cache, add it to the table below with its limit and what clears it.
- **Measure the first time, not only the second.** Repeating a question can hide a full scan. Ask for a new word, rename a file, open a fresh menu.
- **Whoever needs the text in one piece pays for it.** Reading a key or comparing strings leaves the rest of an edited file alone. A contiguous string joins its pieces.
- **An old snapshot holds memory.** Drop it when its job is done.
- **Don't raise the priority of threads on macOS.** We tried a real-time constraint for the threads that answer the editor. It helped only while other programs kept the cores busy, and made the slowest answers in the app slower.

## What stays in memory

| Owner             | What, how long                                                                                                       | Can hide                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Source database   | One parse per current text, and an earlier one to continue from. Goes with the last snapshot.                        | An edit to the structure of a file can need a full parse.                                                        |
| Workspace sources | Saved texts in sorted pages, one set per project. Unsaved texts per editor. File stamps, which watcher events clear. | Adding or removing a page moves the others.                                                                      |
| Folder walks      | One record per project and kind of walk, on disk. Folder times, config and ignore rules have to match.               | A hit still checks every folder.                                                                                 |
| Project index     | What each file declares, and the tables over all files. Updated from what changed.                                   | A full scan, or a copied table while a snapshot holds the old one. Test renames, deletions and other pack roots. |
| Open documents    | Checks, embedded expressions and up to 64 editor models. A change to the text, definition or schema clears them.     | A new place in the file walks its schema again.                                                                  |
| Schema catalog    | Property records shared by menus. Each knows which project facts it used.                                            | Building the details of a menu for the first time.                                                               |
| Language server   | What it needs to resolve the last completion lists. An edit clears it.                                               |                                                                                                                  |
| Builds            | The last result per file and script entry, beside its inputs.                                                        | Finding the script graph. Switch modes and change a shared import.                                               |
| TypeScript        | The program of the last check, which follows its inputs.                                                             | Starting the checker.                                                                                            |
| Lint results      | On disk, by content, rules, plugins and project. `no_cache` skips reading, writing and hashing.                      | All work of a run.                                                                                               |
| Vanilla releases  | A few of them, each with texts and lookup tables.                                                                    | The first lookup.                                                                                                |

## Measure

Use the pinned toolchain and the same machine, build first, and let nothing else run. Compare fresh processes in alternating order. Counting allocations changes timings, so do it in runs of its own.

```sh
cargo bedrock-data
export SALP_BEDROCK_DATA="$PWD/target/bedrock-data/salp-bedrock-0.1.0.bin"
```

**Typing in a large project.** The options are explained in the example. On macOS, `/usr/bin/time -l` adds the peak memory in bytes.

```sh
cargo build --locked --release -p salp_lsp --example typing_latency --example revision_cost
export ITEM_DEFAULTS=1 OBS=1 RESOLVE=1
BURST=1 target/release/examples/typing_latency 1500 400
VALID=1 BURST=1 target/release/examples/typing_latency 1500 400
WORKSPACE_DIAGNOSTICS=1 /usr/bin/time -l target/release/examples/typing_latency 1500 400
```

**One key in a large entity.** This counts instructions on Apple Silicon, so it can run while the machine is busy. It fails when a key needs more than its limit.

```sh
cargo run --locked --release -p salp_lsp --example key_cost
```

**Texts and snapshots**

```sh
target/release/examples/revision_cost
cargo run --locked --release -p salp_json --example arena_cost
cargo run --locked --release -p salp_source --example storage_cost
cargo bench --locked -p salp_workspace --bench snapshot
```

**The index:** the first one, an edit and function names. The project needs `config.json`, `BP` and `RP`, for example from [Mojang's samples](https://github.com/Mojang/bedrock-samples).

```sh
cargo bench --locked -p salp_bedrock --bench index
cargo build --locked --release -p salp_analysis --example index_edit_probe --example function_index_probe --example cold_index_probe
target/release/examples/cold_index_probe "$PROJECT"
target/release/examples/index_edit_probe "$PROJECT" BP/entities/allay.json 41
target/release/examples/function_index_probe
```

**Opening a large workspace:** number of files, then files per folder. The probe creates them in `target/` first. `INDEX=1` adds the index, `MEM=1` uses the file system of the web app.

```sh
cargo build --locked --profile fast-release -p salp_analysis --example workspace_open
probe=target/fast-release/examples/workspace_open
"$probe" 100000 500 seed
INDEX=1 /usr/bin/time -l "$probe" 100000 500
MEM=1 "$probe" 8192 128
```

**Lint without stored results.** Compare the hash of all findings too.

```sh
cargo build --locked --release -p salp_lint --example lint_memory_probe
/usr/bin/time -l target/release/examples/lint_memory_probe "$PROJECT" --timing
target/release/examples/lint_memory_probe "$PROJECT"
```

Building with `SALP_PERF_ALLOCATIONS=1` counts heap allocations in the analysis probes.

## Size

Everything we ship has a limit, and **limits only go down**. A build or test fails when something grows past its limit:

| What                                           | Check                                                              | Where the limit is                                           |
| ---------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------ |
| CLI on Apple Silicon, as a whole and per crate | `node .github/scripts/cli-size.mjs`                                | `limits` in that file                                        |
| Workspace and world engine for the web         | `pnpm build:wasm --release`                                        | `checkReleaseSize` in `packages/salp-wasm/scripts/build.mjs` |
| Molang compiler, image codec                   | the same command                                                   | the build script of each package                             |
| What the app downloads to start                | `pnpm -C apps/ide bench:ui`                                        | `download` in `apps/ide/bench/limits.json`                   |
| Renderer                                       | `pnpm -C packages/pyrosome size`                                   | `packages/pyrosome/bench/size.test.mjs`                      |
| Editors                                        | the tests of `pegea`, `pegea-lsp`, `catena` and `editor-json-form` | `*budget.test.ts` in each package                            |

The compressed size of an engine decides how long the download takes, its raw size how long the browser compiles. The [web deployment](web-deployment.md) limits each file to 25 MiB.

When a limit fails:

1. **Find what grew.** Compare with a build of the commit before yours. The linker counts inlined code for the crate that calls it, so look at the total as well.
2. **Look for code compiled many times.** A generic function, a sort or a `Deserialize` is compiled again for each type. `salp_json::from_value` reads a type with less code than `serde_json::from_value`.
3. **Look for code that never runs,** such as a feature of a dependency that is on by default.
4. **Make the code smaller,** yours or what is around it. Don't raise the limit. When something shrinks, lower its limit.

Measure compressed JavaScript with the Node version in `.node-version`. Other builds of Node compress differently, so a size can pass on one and fail on the other.
