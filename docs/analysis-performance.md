# Analysis performance

This report describes the earlier Salsa implementation. See [CLI and IDE backend performance](backend-performance.md) for the current design and benchmarks.

## What an edit touches

The workspace already sorts each file kind by path. While partitioning it into stable hash buckets, the index records one byte per path identifying the bucket. A bucket has one optional entry per source, including empty slots. Texture and sound inventories keep empty stubs for path resolution. The index removes those stubs before copying paths into buckets. Only those asset partitions depend on content and bytes. Reading the buckets in that byte order reconstructs a kind in linear time with no sorting. Dense tables share the inventory's path vector. A mix of present and absent entries needs a compact path vector. A declaration change still copies one shared pointer per entry of the affected kind. Additions and deletions can also change the bucket count.

A file's extracted facts are the boundary for cross-file invalidation. An active schema context separately reads its format version from the shared parse. Syntax diagnostics borrow that document. Neither a second diagnostic list nor a comparison of the entire JSON tree is needed.

An interactive file reference report walks outgoing rules once. For incoming edges it probes source postings with the target's values and path. First-match rules must respect file type priority and path order. Catalog joins must respect record scopes, so the resolver verifies possible matches. Derived textures and sidecars still require a scan of texture-producing kinds. A workspace-wide unused-file check or feature-group request can build the full graph. Both paths use the same forward rules.

Function navigation replaces per-file Salsa results with sorted runs covering 64 consecutive workspace files each. A text edit rebuilds one run from shared command parses and updates a directory of shared run pointers. Lookup searches each nonempty run in workspace order. A symbol search sorts borrowed definitions, keeping the first occurrence of each name. Membership changes can rebuild every run.

The sweep planner counts authored scripts alongside the membership list. Disk and overlay transitions update that count only when a path enters or leaves the project. Without scripts an edit no longer reads unrelated source paths. With scripts the planner still captures all importable source text, including JSON. The Bedrock runtime script flag cannot answer this question because a loose declaration outside the pack also affects TypeScript.

An allocator stack trace of a steady allay edit found two string replacements per object key and a decimal string per array slot in the foreign-property check. Reading the parsed key span removed 377 temporary strings. Borrowing the installed version list removed another 63 allocations. Neither requires retaining results between requests.

## Retained state on these paths

Salsa stores dependencies and results by query and arguments. Reads after a write may validate dependencies even without a query execution. Equality can stop propagation. An observer counting `WillExecute` alone misses validation, allocation, locks and the cost of dropping old results.

| Owner and key | Work, space and invalidation |
| --- | --- |
| Source database, path and source lane | Saved text, overlays, bytes and splice bases are revision inputs. Old snapshots and pending jobs can pin text and replaced pages. A membership change also changes the workspace file list. |
| Source artifact store, allocation address and length | A weak reference lets another database share a live JSON arena. Equal text in a different allocation misses. Build tickets, input provenance and displaced outputs retain text until the lane is replaced or retired. |
| Salsa source and Bedrock parse, file and parse options | Reuse the arena, source spans and lazy tokens. Structural edits can still parse the whole file. Removed four analysis projection memos for JSON syntax, token count and diagnostics. |
| Salsa Bedrock classification and extraction, file, roots and relevant inventory | Path classification usually survives typing. Membership checks image paths directly without retaining per-image classification results. Content-based guesses read syntax. Interned inventory sets cost space proportional to paths. Selecting image, sound, full or empty inventory limits invalidation. Removed per-file inventory-need and lightning projection memos. Warmup extracts only classified files and requests contributions only for language files. |
| Salsa membership, buckets and aggregate views, workspace, kind and bucket | Store source IDs, ordering bytes, paths, shared fact handles and raw or resolved tables. Hash partitioning isolates typical edits. **Can hide broad work** when a kind changes, a project crosses a bucket threshold or roots change. Catalog lookups depend on type, keys, reference and optional element. |
| Lightning entries and kind tables, entry or kind and key | Lazy row orders, present keys, posting lists, owned names, value-to-path maps and texture lists. A miss can sort a large table and retain copied strings. A changed kind drops those indexes. A global flat path order is built on demand per store. **Repeated hits hide index construction.** |
| Salsa project views, workspace and lookup arguments | Declarations, schema contexts, languages, translations, component and event uses, name-word buckets and unused names share unchanged parts. Project-wide summaries can still merge or compare many names. Active contexts additionally depend on the file, build output and fragments. |
| Salsa relationships, workspace, path or feature kind | Full outgoing graph and transpose cost space proportional to nodes and edges. Group, layer, asset, jigsaw, preview and unused-file queries can invalidate broadly. **A warm graph hid a full rebuild on one reference request.** Removed the per-path report memo and duplicate transient graph postings. Repeating an identical report now repeats its local joins. |
| Language analysis, immutable command or language document | Lazy command references, operands, spans, folds and translation key order retain arrays per document. New revisions can splice syntax but must refresh changed projections. Salsa keys each function run by workspace and page number. Pages without commands hold an empty result and no per-file indexes. |
| Salsa language queries, file, requires context or decoded expression | Command services depend on project settings. Standalone Molang depends on source. Interned embedded expressions share parses by decoded text across revisions, but unique text grows the key set. Navigation retains a line index and one embedded-language projection per file. |
| Analysis document, snapshot and request options | Symbols, folds, links, projected documents, embedded commands, JSON values, validation results, completions and formatting can retain whole outputs. **Can hide full traversals.** Completion additionally depends on project generation, position, trigger and documentation. Changing revision retires the snapshot when readers release it. |
| Catalog and schema contexts, bundled definition, version, settings and query | Process-wide immutable rules and lazy schema validators avoid recompilation. Normalization, lookup and completion lists can duplicate strings and mask schema walks. Configuration or active facts can replace a context. |
| Script service, captured source set | The retained TypeScript program, import data, journal and worker can dominate memory. Source identity changes attempt incremental updates and may rebuild the checker. A crash discards the program. |
| Diagnostics and transport, revision and request | Closed results, fingerprints, encoded responses, semantic delta history and persisted startup data can hide broad recomputation. Publication and cancellation are host concerns. A fast server result alone does not measure paint latency. |

## Reproduce

Use the same catalog bundle, release profile and probe sources on all revisions. Copy the two analysis probes and their shared heap module to the baseline before compiling. Run each executable in a fresh process, alternating revisions without concurrent builds. Use a project with `config.json`, `BP` and `RP`. For the real sample, use Mojang bedrock-samples revision `8f675ac1018d3c170a8cc1027421275c7867ad2b` with only behavior_pack and resource_pack renamed to BP and RP, and the configuration below.

```sh
cargo bedrock-data
cargo build --release --locked -p salp_analysis --example index_edit_probe --example function_index_probe --example cold_index_probe
target/release/examples/index_edit_probe "$PROJECT" BP/entities/allay.json 41
target/release/examples/cold_index_probe "$PROJECT"
target/release/examples/function_index_probe
```

The edit probe reads UTF-8 files and represents non-UTF-8 assets with empty text. Cold time covers install through first index after loading the catalog and reading files. Edit samples include preparation, apply, commit, index, planner, open diagnostics and file references. The cancellation sample starts with the flag set. Function probe rows give round, microseconds, allocation calls, requested bytes, live bytes and peak live bytes. Round zero is cold. Build the first two probes separately with `SALP_PERF_ALLOCATIONS=1` for Rust allocator counts including background work. They exclude allocator overhead and non-Rust memory. Do not compare instrumented times.

For a generated project, run this Python in an empty directory and edit `BP/entities/e2048.json`.

```python
from pathlib import Path
import json

def write(path, data):
    Path(path).write_text(json.dumps(data, separators=(",", ":")))

for folder in ["BP/entities", "RP/entity", "BP/functions"]:
    Path(folder).mkdir(parents=True, exist_ok=True)
write("config.json", {"name": "probe", "packs": {"behaviorPack": "BP", "resourcePack": "RP"}})
for i in range(4096):
    name = f"e{i:04}"
    identifier = f"demo:{name}"
    write(f"BP/entities/{name}.json", {
        "format_version": "1.21.0",
        "minecraft:entity": {
            "description": {"identifier": identifier, "is_spawnable": True},
            "components": {"minecraft:health": {"value": 10}},
        },
    })
    write(f"RP/entity/{name}.json", {
        "format_version": "1.10.0",
        "minecraft:client_entity": {"description": {
            "identifier": identifier,
            "textures": {"default": f"textures/entity/{name}"},
        }},
    })
    Path(f"BP/functions/{name}.mcfunction").write_text(f"function e{(i + 1) % 4096:04}\n")
```

## Measurements

Change a value in Mojang's allay file, then ask for diagnostics and references. The server used to check 21,864 paths for scripts and build a JSON pointer at each step of an entity check. The planner now reads one count, and the lint reads key spans from the parse. Median time fell from 0.145 to 0.065 ms. Changing the identifier also used to rebuild the whole reference graph. That edit went from 16.040 to 0.175 ms.

Measured on Apple M6 with Rust 1.101.0. Columns compare main at `6606437`, the initial implementation at `a52b490` and the revised engine at `1113299`. Each revision used identical inputs and probe sources. The Mojang project had 21,864 files and the generated project had 12,289 including config. The function probe exercised 4,096 functions among 12,288 files.

Three fresh processes per build ran in rotating order with serialized benchmarks. Each process replaced the whole edited document 41 times per scenario. The p50 and p95 use nearest rank over 123 samples per scenario or 150 function edits. Timings include installing the change, rebuilding the index, checking whether other documents need diagnostics, running open diagnostics and asking for file references. The probe observes Salsa query executions, which omit validation of reusable results. Phase medians below use the median of three process medians. A displayed 0.000 ms means below the probe's reporting precision. Pre-cancelled diagnostics returned no findings on every revision in under 0.001 ms median.

Allocation counts and requested bytes come from a separate process with nine replacements per scenario. Final live and peak bytes come from its last sample. RSS is the median process maximum from the timing runs. MB are decimal. Declaration fingerprints, reference counts on each edit, group counts, member counts and group digests matched across all timed builds.

The measurements exclude disk reads, catalog installation, transport, rendering, Minecraft and the time to drop the last client-held previous index after a sample. They cannot establish a frame rate. Cold start and global group construction remain well above an 8.33 ms frame.

Cold install and group rows below come from the separate cold probe run alongside the three edit rounds. Cold results varied with machine load. In six additional back-to-back cold rounds covering all six build orders, Mojang install plus index medians were 97.49 / 87.66 / 77.85 ms, with ranges 85.98–107.05 / 82.25–95.82 / 73.91–84.92 ms. Group medians were 47.46 / 44.04 / 43.27 ms. Generated install plus index medians were 32.94 / 24.61 / 24.67 ms and group medians were 17.76 / 17.20 / 16.58 ms. The two sets of runs disagree on the size and even direction of some cold changes. Treat the reduction in allocations and executed queries as more reliable than a specific cold speedup.

### Mojang

| Metric | main | First pass | Second pass |
| --- | ---: | ---: | ---: |
| Cold install + index, ms | 77.11 | 72.89 | 78.92 |
| First references, ms | 20.042 | 2.624 | 2.931 |
| All groups, ms | 40.21 | 38.56 | 40.52 |
| Cold allocation calls / requested MB | 1,042,601 / 597.07 | 837,110 / 582.23 | 711,858 / 569.78 |
| Final live / peak MB | 177.86 / 179.63 | 165.30 / 165.60 | 159.22 / 159.54 |
| Peak RSS MB | 227.07 | 209.29 | 202.69 |
| Cold executions through first references | 126,273 | 60,707 | 38,186 |
| Value p50 / p95, ms | 0.145 / 0.299 | 0.184 / 0.326 | 0.065 / 0.137 |
| Value references p50 / p95, ms | 0.005 / 0.008 | 0.032 / 0.061 | 0.025 / 0.043 |
| Value diagnostics / planner, ms | 0.023 / 0.091 | 0.023 / 0.091 | 0.013 / 0.000 |
| Value calls / requested bytes | 805 / 168,926 | 888 / 175,006 | 400 / 166,032 |
| Value executions per 41 edits | 224 | 180 | 180 |
| Rename p50 / p95, ms | 16.040 / 18.092 | 0.271 / 0.463 | 0.175 / 0.292 |
| Rename references p50 / p95, ms | 15.461 / 17.515 | 0.010 / 0.024 | 0.010 / 0.021 |
| Rename diagnostics / planner, ms | 0.075 / 0.170 | 0.024 / 0.099 | 0.017 / 0.000 |
| Rename calls / requested bytes | 96,939 / 13,359,781 | 941 / 148,117 | 547 / 142,499 |
| Rename executions per 41 edits | 779 | 615 | 615 |
| Truncate and repair p50 / p95, ms | 17.134 / 19.834 | 0.288 / 0.460 | 0.190 / 0.250 |
| Truncate and repair references p50 / p95, ms | 16.540 / 19.156 | 0.010 / 0.015 | 0.010 / 0.013 |
| Truncate and repair diagnostics / planner, ms | 0.029 / 0.180 | 0.010 / 0.097 | 0.010 / 0.000 |
| Truncate and repair calls / requested bytes | 96,438 / 13,334,211 | 441 / 121,551 | 441 / 121,551 |
| Truncate and repair executions per 41 edits | 861 | 697 | 697 |

### Generated

| Metric | main | First pass | Second pass |
| --- | ---: | ---: | ---: |
| Cold install + index, ms | 26.46 | 19.37 | 22.02 |
| First references, ms | 11.389 | 0.244 | 0.228 |
| All groups, ms | 13.95 | 12.20 | 13.34 |
| Cold allocation calls / requested MB | 768,619 / 108.33 | 626,732 / 97.30 | 591,127 / 96.04 |
| Final live / peak MB | 50.49 / 51.62 | 41.13 / 41.28 | 40.88 / 41.03 |
| Peak RSS MB | 74.99 | 63.26 | 63.08 |
| Cold executions through first references | 78,778 | 41,908 | 41,908 |
| Value p50 / p95, ms | 0.063 / 0.128 | 0.068 / 0.114 | 0.018 / 0.068 |
| Value references p50 / p95, ms | 0.001 / 0.002 | 0.004 / 0.007 | 0.004 / 0.009 |
| Value diagnostics / planner, ms | 0.006 / 0.045 | 0.006 / 0.048 | 0.004 / 0.000 |
| Value calls / requested bytes | 311 / 24,265 | 316 / 24,957 | 230 / 22,549 |
| Value executions per 41 edits | 224 | 180 | 180 |
| Rename p50 / p95, ms | 11.526 / 14.610 | 0.141 / 0.181 | 0.111 / 0.171 |
| Rename references p50 / p95, ms | 10.815 / 13.848 | 0.004 / 0.006 | 0.004 / 0.005 |
| Rename diagnostics / planner, ms | 0.029 / 0.066 | 0.007 / 0.047 | 0.008 / 0.001 |
| Rename calls / requested bytes | 120,071 / 9,465,138 | 421 / 64,146 | 398 / 63,767 |
| Rename executions per 41 edits | 779 | 615 | 615 |
| Truncate and repair p50 / p95, ms | 10.629 / 13.066 | 0.133 / 0.186 | 0.088 / 0.123 |
| Truncate and repair references p50 / p95, ms | 10.044 / 12.478 | 0.004 / 0.005 | 0.003 / 0.005 |
| Truncate and repair diagnostics / planner, ms | 0.020 / 0.062 | 0.006 / 0.049 | 0.006 / 0.001 |
| Truncate and repair calls / requested bytes | 119,980 / 9,389,788 | 330 / 54,360 | 330 / 54,360 |
| Truncate and repair executions per 41 edits | 779 | 615 | 615 |

### Function navigation and artifact sizes

| Metric | main | First pass | Second pass |
| --- | ---: | ---: | ---: |
| Cold functions, ms | 5.046 | 2.978 | 2.698 |
| Function edit p50 / p95, ms | 1.912 / 2.884 | 0.511 / 0.735 | 0.206 / 0.230 |
| Function edit calls / requested bytes | 38,947 / 3,596,616 | 77 / 2,033,443 | 550 / 41,044 |
| Function final live / peak MB | 26.20 / 26.20 | 13.22 / 13.28 | 9.05 / 9.05 |
| Analysis + Bedrock rlibs, bytes | 56,697,312 | 55,539,424 | 55,709,816 |
| Stripped edit probe, bytes | 29,659,712 | 29,536,800 | 29,537,888 |

### Remaining costs

- A repeated reference request with unchanged connections costs 0.025 ms on Mojang, up from 0.005 ms on main. The old server kept a completed report per path. The current resolver repeats the joins and checks derived texture lists each time. Catalog matches borrow record names and values, but some reverse queries still check every source of a relevant kind.
- A function edit creates 550 allocations, up from 77 in the flat implementation. Rebuilding one page repeats path and position work for its neighbors. The smaller total request of 41 KB replaces 2.03 MB of allocations. Looking up one name searches multiple sorted runs. Global symbol enumeration still sorts borrowed rows.
- The combined Rust libraries and stripped executable are smaller than main but slightly bigger than the first implementation. The executable is the edit probe, not the shipped application.
- Mixed sparse tables still compact paths. A changed declaration still gathers a shared pointer per file in its kind. Edited documents still pay for parsing, positions, diagnostics and the returned strings. Projects containing scripts still enumerate importable inputs in the sweep planner.
