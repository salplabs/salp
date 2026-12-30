# CLI and IDE backend performance

At 120 Hz the entire frame takes 8.33 ms. The backend shares that budget with rendering, input and the host. A fast request in an idle process says little about a keystroke during diagnostics.

For the Apple Silicon release, aim for a CLI below 45 MB. In the 3,000-file typing probe aim for completion below 250 µs at the median and 750 µs at p95 and peak process RSS below 35 MB. Use decimal MB and time completion separately from applying the change and resolving a suggestion. The release gates prevent backsliding while we work toward these targets.

## What survives an edit

Source handles are dense indices. A snapshot shares its directory and pages of 64 files. Writing to a shared page copies the directory and that page. Unchanged files still share text and parses. A source change stamps the file and page. A rename also advances a separate path stamp. Membership belongs to the project, so a deletion can matter even when the file's bytes are unchanged.

Each worker reads a snapshot. Check for cancellation between stages and reject obsolete results at publication. Keep the generation used for a change scan with the snapshot it describes. A change scan from an unrelated branch can miss edits.

Large text revisions can borrow the pieces around a change. Reading one key or comparing strings should leave the rest of the file alone. Asking for a contiguous string can still join the pieces. Holding an old revision prevents reusing its backing store. Neither a full parse nor a contiguous export belongs in the cost of the edit itself. Measure the first read too.

## Retained data and caches

| Owner | Lifetime and invalidation | Cost to watch |
| --- | --- | --- |
| Source database | One JSON tree per active revision, lazy tokens and an optional prior parse for splicing. Closing an unsaved file clears its slot. Snapshots can extend its lifetime. | A structural edit can still require a full parse. Check allocations under a live reader. |
| Shared artifact store | Weak JSON trees keyed by source identity. Verifies the actual revision and periodically removes dead entries. Generated outputs track the inputs and configuration that produced them. | A hit can hide duplicate parsing in separate build and language sessions. Test cold reads in both orders. |
| Bedrock | A file owns its extraction. The project owns relationships, translations and views derived from those facts. Settings, membership and changed inputs drive updates. | A warm index can hide a full inventory scan or a copy of an entire affected table under a held snapshot. Include renames, deletions and root switches. |
| Navigation | The project keeps ranges for the last 64 word and translation searches. Repeat searches scan changed files. Replacing the project clears the searches. Function navigation groups files into pages. | A repeat can hide a full scan on the first search. Measure a new word, a rename and a lookup after a file moves. |
| Open documents | A document owns its validation context, embedded expression parses and up to 64 editor models. A change to the revision, definition or schema invalidates the models. | Repeating one pointer hides schema traversal. Check a new pointer after each edit and memory after close. |
| Schema catalog | The shallow property table shares records across menus. A lookup checks the schema node, property name and the inputs the record read. | A warm table can hide the cost of constructing property metadata. Measure a fresh menu as well as narrowing the prefix. |
| LSP | Each reply owns its suggestions until encoding. Only bounded request handles and negotiated defaults survive for delayed resolution. An edit invalidates documentation lookup. | Measure a repeated request as well as a fresh prefix. Resolve an older menu and compare the actual response. |
| Build | One successful load per source slot. Script entries own dependency graphs and stage outputs. A changed input, option, route or imported interface can force new work. | No-op builds hide graph discovery and invalidation costs. Switch modes and edit a shared dependency. |
| TypeScript and lint | The TypeScript program follows its input journal. Persisted lint results depend on file content, rules and project inputs. | Warm runs can hide broad project invalidation. Check cold startup and memory after close. |
| Vanilla releases | The service keeps a bounded set of immutable layers. Each holds its source text, translations and lookup tables. Eviction or removal releases the service's reference. | Compare the first lookup with a repeated one. A loaded release should not retain an editable session. |

## Reproduce

From the repository root, use the pinned toolchain and the same machine for both revisions. Build before timing. Use separate target directories for independent source trees.

```sh
cargo bedrock-data
export SALP_BEDROCK_DATA="$PWD/target/bedrock-data/salp-bedrock-0.1.0.bin"
cargo build --locked --release -p salp_lsp --example typing_latency --example revision_cost
cargo run --locked --release -p salp_source --example storage_cost
target/release/examples/revision_cost
export ITEM_DEFAULTS=1 OBS=1 RESOLVE=1
BURST=1 target/release/examples/typing_latency 1500 400
VALID=1 BURST=1 target/release/examples/typing_latency 1500 400
WORKSPACE_DIAGNOSTICS=1 /usr/bin/time -l target/release/examples/typing_latency 1500 400
cargo bench --locked -p salp_workspace --bench snapshot
cargo bench --locked -p salp_bedrock --bench index
```

On macOS, `/usr/bin/time -l` reports peak RSS in bytes. Run fresh processes in alternating order with other builds idle. Keep valid JSON and incomplete input separate. Set `TRACE=1` to capture completion and resolve responses. Expand negotiated default edit ranges and insert formats before comparing with a client that receives individual fields.

## Size checks

`node .github/scripts/cli-size.mjs` measures the linked executable and its code section on Apple Silicon. The linker map attributes inlined code to the caller. Check the whole executable as well as each crate. Rust archives include metadata and unused functions, so their file sizes are a poor estimate of shipped code.

`node packages/salp-wasm/scripts/build.mjs build --release` checks the single workspace engine, the world engine and the standalone Molang compiler. Raw WebAssembly and compressed transfer size answer different questions. Keep both visible when evaluating changes to embedded data.

The [IDE web deployment](web-deployment.md) ships the workspace module as one gzip file. The web build checks the 25 MiB limit against each file on disk. A small transfer can still mask expensive compilation or a large instance, so measure cold startup and peak memory separately.
