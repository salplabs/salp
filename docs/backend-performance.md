# CLI and IDE backend performance

Goals, memory use and benchmarks of the Rust side. See [architecture](architecture.md) for snapshots and [UI performance](ui-performance.md) for the interface.

## Goals

| Metric | Goal |
| --- | --- |
| Completion while typing, project with 3,000 files | median below 100 µs, p95 below 300 µs |
| One-character edit | below 5 µs |
| Peak memory in the same test | below 25 MB |
| CLI for Apple Silicon | below 35 MB |

MB are decimal. The limits in the checks are less strict and only prevent regressions.

## Rules

- The cost of an edit must not depend on the size of the file or project.
- Make the underlying work fast before adding a cache. Add each cache to the table below with its limit and invalidation.
- Measure first runs as well as repeated ones: type a new word, rename a file, open a menu for the first time. Repeated queries can hide a full scan.
- Avoid contiguous strings of an edited text, which join its chunks. Reading keys and comparing strings works on chunks.
- Drop snapshots when their job is done. They keep old data in memory.
- Don't raise thread priorities on macOS. A real-time constraint for the language server threads only helped while other programs used all cores, and increased the slowest response times in the app.

## Data kept in memory

"Slow case" is what a benchmark of repeated queries doesn't show.

| Owner | Contents and lifetime | Slow case |
| --- | --- | --- |
| Source database | One parse per current text, and a previous one for incremental parsing. Freed with the last snapshot | Structural edits can need a full parse |
| Workspace sources | Saved files in sorted pages per project, edited pages per session, and file stamps, cleared by watcher events | A reader can keep an old page in memory |
| Folder walks | One record per project and walk, on disk. Valid if folder times, config and ignore rules match | A hit still checks every folder |
| Project index | Declarations per file and tables over all files, updated from changes | A full scan, or a table copied while a snapshot holds the old one. Test renames, deletions and other pack roots |
| Open documents | Checks, embedded expressions and up to 64 editor models. Cleared when the text, definition or schema changes | A new position in the file walks its schema again |
| Schema catalog | Property records shared by menus, with the project facts they used | First details of a menu |
| Language server | Data to resolve the last completion lists, cleared by an edit. Fingerprints of the published problems of closed files. The saved problems of the last session, until all files are checked. They are written at most twice: once without the open files, once complete | The first check, if the saved problems don't match the project |
| Builds | One `BuildRecord` with inputs, file states, script graphs and results | Finding the script graph. Test mode switches and changes to a shared import |
| TypeScript | The program of the last check | Starting the checker |
| Lint results | On disk, by content, rules, plugins and project. `no_cache` disables it | All work of a run |
| Vanilla releases | Texts and lookup tables of a few releases | First lookup |

## Measure

Use the pinned toolchain on an idle machine and build first. Alternate fresh processes of both versions. Count allocations in separate runs, because counting changes the timings.

```sh
cargo bedrock-data
export SALP_BEDROCK_DATA="$PWD/target/bedrock-data/salp-bedrock-0.1.0.bin"
```

Typing in a large project. The example documents its options. On macOS, `/usr/bin/time -l` prints the peak memory in bytes.

```sh
cargo build --locked --release -p salp_lsp --example typing_latency --example revision_cost
export ITEM_DEFAULTS=1 OBS=1 RESOLVE=1
BURST=1 target/release/examples/typing_latency 1500 400
VALID=1 BURST=1 target/release/examples/typing_latency 1500 400
WORKSPACE_DIAGNOSTICS=1 /usr/bin/time -l target/release/examples/typing_latency 1500 400
```

One key press in a large entity. It counts instructions on Apple Silicon, so other load doesn't affect it, and fails above its limits.

```sh
cargo run --locked --release -p salp_lsp --example key_cost
```

Texts and snapshots:

```sh
target/release/examples/revision_cost
cargo run --locked --release -p salp_json --example arena_cost
cargo run --locked --release -p salp_source --example storage_cost
cargo bench --locked -p salp_workspace --bench snapshot
```

First index, index edits and function names. The project needs `config.json`, `BP` and `RP`, for example from [Mojang's samples](https://github.com/Mojang/bedrock-samples).

```sh
cargo bench --locked -p salp_bedrock --bench index
cargo build --locked --release -p salp_analysis --example index_edit_probe --example function_index_probe --example cold_index_probe
target/release/examples/cold_index_probe "$PROJECT"
target/release/examples/index_edit_probe "$PROJECT" BP/entities/allay.json 41
target/release/examples/function_index_probe
```

Opening a large workspace. The arguments are the number of files and files per folder. `seed` creates them in `target/`, `INDEX=1` includes the index, and `MEM=1` uses the filesystem of the web app.

```sh
cargo build --locked --profile fast-release -p salp_analysis --example workspace_open
probe=target/fast-release/examples/workspace_open
"$probe" 100000 500 seed
INDEX=1 /usr/bin/time -l "$probe" 100000 500
MEM=1 "$probe" 8192 128
```

Lint without stored results. It also prints a hash of all findings to compare.

```sh
cargo build --locked --release -p salp_lint --example lint_memory_probe
/usr/bin/time -l target/release/examples/lint_memory_probe "$PROJECT" --timing
target/release/examples/lint_memory_probe "$PROJECT"
```

Build with `SALP_PERF_ALLOCATIONS=1` to count heap allocations in the analysis probes.

## Size

| Target | Check | Limit |
| --- | --- | --- |
| CLI on Apple Silicon, total and per crate | `node .github/scripts/cli-size.mjs` | `limits` in that file |
| Workspace and world WASM | `pnpm build:wasm --release` | `checkReleaseSize` in `packages/salp-wasm/scripts/build.mjs` |
| Molang compiler and image codec WASM | `pnpm build:wasm --release` | the build script of each package |
| Startup download of the app | `pnpm -C apps/ide bench:ui` | `download` in `apps/ide/bench/limits.json` |
| Renderer | `pnpm -C packages/pyrosome size` | `packages/pyrosome/bench/size.test.mjs` |
| Editor packages | tests of `pegea`, `pegea-lsp`, `catena` and `editor-json-form` | `*budget.test.ts` in each package |

Limits are never raised. Lower them when something shrinks. For WASM, the compressed size determines the download time and the raw size the compile time. The [web deployment](web-deployment.md) allows 25 MiB per file.

Measure compressed JavaScript with the Node version in `.node-version`. Other builds compress differently.

If a check fails:

1. Compare with a build of the parent commit. The linker attributes inlined code to the calling crate, so compare the total as well.
2. Look for generic functions, sorts and `Deserialize` implementations that are compiled for many types. `salp_json::from_value` generates less code than `serde_json::from_value`.
3. Look for unused code, such as default features of dependencies.
4. Reduce your code or the code around it.
