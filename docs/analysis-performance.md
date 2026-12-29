# Analysis performance

## What an edit touches

The workspace already sorts each file kind by path. While partitioning it into stable hash buckets, the index records one byte per path identifying the bucket. A bucket has one optional entry per source, including empty slots. Reading the buckets in that byte order reconstructs a kind in linear time with no sorting. Dense tables share the inventory's path vector. A mix of present and absent entries needs a compact path vector. A declaration change still copies one shared pointer per entry of the affected kind. Additions and deletions can also change the bucket count.

A file's extracted facts are the boundary for cross-file invalidation. An active schema context separately reads its format version from the shared parse. Syntax diagnostics borrow that document. Neither a second diagnostic list nor a comparison of the entire JSON tree is needed.

An interactive file reference report walks outgoing rules once. For incoming edges it probes source postings with the target's values and path. First-match rules must respect file type priority and path order. Catalog joins must respect record scopes, so the resolver verifies possible matches. Derived textures and sidecars still require a scan of texture-producing kinds. A workspace-wide unused-file check or feature-group request can build the full graph. Both paths use the same forward rules.

Function definitions and references are flat sorted runs with shared names and paths. Equal names keep source order and the first definition wins. A function edit can still rebuild the combined arrays. Non-function files pay a suffix check when the workspace query runs.

## Retained state on these paths

Salsa stores dependencies and results by query and arguments. Reads after a write may validate dependencies even without a query execution. Equality can stop propagation. An observer counting `WillExecute` alone misses validation, allocation, locks and the cost of dropping old results.

| Owner and key | Work, space and invalidation |
| --- | --- |
| Source database, path and source lane | Saved text, overlays, bytes and splice bases are revision inputs. Old snapshots and pending jobs can pin text and replaced pages. A membership change also changes the workspace file list. |
| Source artifact store, allocation address and length | A weak reference lets another database share a live JSON arena. Equal text in a different allocation misses. Build tickets, input provenance and displaced outputs retain text until the lane is replaced or retired. |
| Salsa source and Bedrock parse, file and parse options | Reuse the arena, source spans and lazy tokens. Structural edits can still parse the whole file. Removed four analysis projection memos for JSON syntax, token count and diagnostics. |
| Salsa Bedrock classification and extraction, file, roots and relevant inventory | Path classification usually survives typing. Content-based guesses read syntax. Interned inventory sets cost space proportional to paths. Selecting image, sound, full or empty inventory limits invalidation. Removed per-file inventory-need and lightning projection memos. Warmup extracts only classified files and requests contributions only for language files. |
| Salsa membership, buckets and aggregate views, workspace, kind and bucket | Store source IDs, ordering bytes, paths, shared fact handles and raw or resolved tables. Hash partitioning isolates typical edits. **Can hide broad work** when a kind changes, a project crosses a bucket threshold or roots change. Catalog lookups depend on type, keys, reference and optional element. |
| Lightning entries and kind tables, entry or kind and key | Lazy row orders, present keys, posting lists, owned names, value-to-path maps and texture lists. A miss can sort a large table and retain copied strings. A changed kind drops those indexes. A global flat path order is built on demand per store. **Repeated hits hide index construction.** |
| Salsa project views, workspace and lookup arguments | Declarations, schema contexts, languages, translations, component and event uses, name-word buckets and unused names share unchanged parts. Project-wide summaries can still merge or compare many names. Active contexts additionally depend on the file, build output and fragments. |
| Salsa relationships, workspace, path or feature kind | Full outgoing graph and transpose cost space proportional to nodes and edges. Group, layer, asset, jigsaw, preview and unused-file queries can invalidate broadly. **A warm graph hid a full rebuild on one reference request.** Removed the per-path report memo and duplicate transient graph postings. Repeating an identical report now repeats its local joins. |
| Language analysis, immutable command or language document | Lazy command references, operands, spans, folds and translation key order retain arrays per document. New revisions can splice syntax but must refresh changed projections. Salsa combines function-file results into a workspace index. No empty function indexes for unrelated files. |
| Salsa language queries, file, requires context or decoded expression | Command services depend on project settings. Standalone Molang depends on source. Interned embedded expressions share parses by decoded text across revisions, but unique text grows the key set. Navigation retains a line index and one embedded-language projection per file. |
| Analysis document, snapshot and request options | Symbols, folds, links, projected documents, embedded commands, JSON values, validation results, completions and formatting can retain whole outputs. **Can hide full traversals.** Completion additionally depends on project generation, position, trigger and documentation. Changing revision retires the snapshot when readers release it. |
| Catalog and schema contexts, bundled definition, version, settings and query | Process-wide immutable rules and lazy schema validators avoid recompilation. Normalization, lookup and completion lists can duplicate strings and mask schema walks. Configuration or active facts can replace a context. |
| Script service, captured source set | The retained TypeScript program, import data, journal and worker can dominate memory. Source identity changes attempt incremental updates and may rebuild the checker. A crash discards the program. |
| Diagnostics and transport, revision and request | Closed results, fingerprints, encoded responses, semantic delta history and persisted startup data can hide broad recomputation. Publication and cancellation are host concerns. A fast server result alone does not measure paint latency. |

## Reproduce

Use the same catalog bundle, release profile and probe sources on both revisions. Copy the two analysis probes and their shared heap module to the baseline before compiling. Run each executable in a fresh process, alternating revisions without concurrent builds. Use a project with `config.json`, `BP` and `RP`. For the real sample, use Mojang bedrock-samples revision `8f675ac1018d3c170a8cc1027421275c7867ad2b` with only behavior_pack and resource_pack renamed to BP and RP, and the configuration below.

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
