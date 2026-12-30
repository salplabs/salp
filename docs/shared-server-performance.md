# Editing a shared source

This report describes the earlier Salsa implementation. See [CLI and IDE backend performance](backend-performance.md) for the current design and benchmarks.

Typing in one tab updates that file in the workspace. Opening or closing a tab, changing several files or losing the active path still updates the full set of unsaved files. If two tabs point at the same file, the workspace uses the revision selected by the project.

## What changed since `6884da97`

A build can hold a previous version of a file while you type in the current one. The old JSON parser joined every piece of the new file to find out what changed. It now compares the shared ranges from both ends, skips ranges that point to the same bytes and reads the changed value. The translation and command parsers can read a single edited line. They still update positions in subsequent lines.

The filesystem, workspace, TypeScript inputs, extension projections, Molang, language services and build loaders now pass the same revision between them. The TypeScript checker replaces unread JSON inputs in its existing file table. It no longer needs a second map for edits. Reading declarations from the acquisition memo shares the package instead of cloning its file table.

With the original parse still live, inserting one character halfway through a 4 MB JSON string and reparsing it went from **4,000,400 bytes allocated to 376 bytes**. The median of 12 run averages dropped from 172.45 to 0.22 µs. This measures a plain string edit. It excludes the first consumer that needs the resulting file as one continuous string.

### What changed in autocomplete

A profile of valid JSON completion showed time in the schema walk and the check for transformer directives. Many keys start with `minecraft:`. The index now compares lengths before reading a key's bytes. The transformer check scans for `$` first, then verifies the quote and name only at those positions. Neither change needs a cache. These measurements show the effect on the request as a whole. They don't isolate the cause of the earlier 2 µs difference.

The burst comparison used 3,000 background files and an entity with 400 components. An initial 12 pairs showed an inconsistent p95 for incomplete properties (159.46 → 192.79 µs pooled, 145.29 → 140.77 µs for the median run p95). I repeated both burst cases for 40 additional pairs. The table shows pooled times for that repeat, with 2,400 edits per case. Paced typing used 4 pairs of 60 edits with diagnostics active and an 80 ms interval. Across all three tests and the initial run, all 6,480 completion and resolve pairs matched byte for byte.

| Input | Completion median | Completion p95 | Edit through resolve median | Median peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Valid JSON, burst | 110.29 → 99.50 µs | 135.17 → 123.38 µs | 125.13 → 114.21 µs | 39.26 → 39.08 MB |
| Incomplete property, burst | 117.62 → 116.83 µs | 149.54 → 147.62 µs | 137.67 → 136.92 µs | 41.61 → 41.58 MB |
| Incomplete property, paced | 929 → 1,076 µs | 1,354 → 1,330 µs | 1,203 → 1,319 µs | 46.74 → 47.54 MB |

Paced completion was slower at the median in three of four pairs. The updated process retired fewer instructions in all four, including setup and background work. That doesn't explain the latency difference. In a separate 52-pair test on a 5.7 MB text document, median peak RSS rose from 66.80 to 67.03 MB. The median edit stayed at 1.29 µs and 3,777 bytes. A full contiguous read after a near-start insertion with the previous version released still requested 9 bytes.

### CLI startup and memory

The macOS executable shrank from 62,397,408 to **60,952,720 bytes**. Only `salp_cli` uses `opt-level = "z"`. The server and parsers keep their release settings. I discarded a separate size setting for the two command-line dependencies because the executable grew.

An intermediate build used 32.77 MB peak RSS over 400 stdio edits, up from 31.44 MB. In one heap comparison, live allocations grew by just 16 KiB. Most of the difference was unused space in the macOS allocator. The CLI now parses arguments before it starts Tokio and pins the command on the stack. In 30 alternating pairs of the final builds the median peak was **31.47 → 31.55 MB**. One heap sample after 400 edits showed 7,672 → 7,624 KiB in live allocations.

The table measures the actual `salp lsp` process. Startup ends at the initialize response. Edit time includes sending the change and waiting for completion. All 48,000 measured replies matched.

| Sessions per version | Startup median | Edit median | Pooled p95 | Median session p95 |
| --- | ---: | ---: | ---: | ---: |
| 200 × 40 edits | 6.71 → 6.98 ms | 128.08 → 128.21 µs | 365.38 → 357.21 µs | 176.23 → 184.42 µs |
| 100 × 400 edits | 8.58 → 8.77 ms | 124.04 → 124.00 µs | 177.67 → 165.83 µs | 137.46 → 137.60 µs |

The CLI starts slightly slower in these runs. Pooled tails varied. In an earlier 20-pair run of 400 edits the pooled p95 increased from 137.46 to 144.25 µs. The longer comparison above showed no consistent latency advantage for the CLI as a whole.

### Where a copy remains

Reading a contiguous slice while a build holds the original allocation can still copy the file. Full parses, first-time tokenization, extension calls and line mapping can require that slice. The TypeScript compiler's `read_file` API returns an owned string. Its adapter copies the pieces directly into that result. Some lint, configuration, bundling and Bedrock APIs still own exact strings. A padded slice can require a second allocation there. Serialization and generated or transformed text also allocate.

### How to repeat this comparison

Use the release settings in each revision and the same Bedrock data. Alternate which version runs first. For the retained reader, use this revision's `crates/json/examples/arena_cost.rs` on both revisions and run `cargo run --locked --release -p salp_json --example arena_cost`. The `retained_string_edit` row measures a one-byte insertion halfway through a 4 MB JSON string and the incremental reparse together. It keeps the original document alive and never requests a flat string for the result. Each run times 100 edits and counts allocations in a separate edit.

For the server use `revision_cost` and `typing_latency 1500 400` with the flags under “How to repeat the follow-up”. For CLI timings use the stdio sequence under “Repeating the measurements”. The first request includes opening the file. The numbers describe backend request latency on Apple Silicon. They don't measure display refresh or the time that browser rendering takes.

## Earlier measurements at `6884da97`

Taking a build snapshot used to copy the entire saved-file map whenever one tab had unsaved changes. It also joined the pieces of each edited file into a single string. Now the editor, saved files, build inputs, JSON parser, token index and diagnostics pass the same `Revision` handle. A snapshot holds references to two maps. A lookup checks the editor's map first. Iteration merges the maps in path order, with the editor's entry winning ties.

### What happens when a build is running

I measured 31 snapshots of 100,000 saved files with one unsaved edit. After each capture I saved another file and checked that the build still saw the old contents. These are median times and average bytes requested per operation in a standalone release test. The control used the earlier workspace implementation with the new text representation.

| Implementation | Capture | Save with snapshot held |
| --- | ---: | ---: |
| Copy the combined map | 1,032 µs, 10,004,380 B | 0.67 µs, 590 B |
| Share both maps, copy on first write | 0.04 µs, 0 B | 1,076 µs, 10,004,912 B |
| Share both maps and split saved files into pages | Below timer resolution, 0 B | 2.83 µs, 22,726 B |

The middle version just moved the cost to the next save. The final version copies the directory of page handles and the one affected page, which holds at most 256 saved files. The first change to an editor map held by a build can still copy that editor's map of open buffers. Run `cargo bench --locked -p salp_workspace --bench snapshot -- capture_` for the capture and capture-plus-save timings.

### Reading a whole document after an edit

For a plain text or JSON document of at least 64 KiB opened for deferred analysis, the editor reserves 64 bytes at each end. After a small edit the server can hand a parser one continuous slice by shifting the shorter side into the spare space. This requires exclusive access to the original allocation. A midpoint insertion can still move half the file.

The following release measurements compare `5d3efceb` with this change on Apple Silicon. Each process opened the same 100,000-line file five times, made 100 alternating edits and then inserted one character near the start. Both reads after that insertion checked every byte. The table shows medians across 12 alternating pairs. Allocations cover the dispatcher and its workers. Peak RSS covers the entire process.

| Operation | Before | After |
| --- | ---: | ---: |
| Open | 153.73 µs | 154.31 µs |
| One ranged edit | 1.25 µs, 3,634 B | 1.29 µs, 3,777 B |
| Scan all pieces | 92.90 µs, 73 B | 92.50 µs, 73 B |
| Then read a single string | 158.54 µs, 5,700,033 B | 97.96 µs, 9 B |
| Both reads together | 250.88 µs | 190.38 µs |
| Process peak RSS | 69.83 MB | 66.86 MB |

The contiguous read improved in all 12 pairs. In a separate stress test I inserted one ASCII byte at offset four of a 5.7 MB string 150 times. After each edit I read the entire string and compared it with a Rust `String`. Requested bytes for all edits and reads fell from 855.06 MB to 11.46 MB. Two edits exhausted the spare room and needed a new buffer.

When a reader kept the previous revision alive through every read, both implementations requested about 855 MB. Overwriting the old bytes would change the reader's document. Several unrelated edits can also require a join. Use `for_each_chunk` for scans that can process pieces independently.

At this revision, filesystem, TypeScript, projection and parser inputs could also request a second allocation to represent a padded window as an exact `Arc<str>`. The later migration above removes that requirement from their shared inputs.

### Memory and autocomplete

Workspace files now allocate editor token metadata only when a consumer asks for it. Only inputs that carry a previous parse pay for its fields. In 12 alternating pairs, median peak RSS fell from 39.93 to 39.23 MB for valid JSON and from 41.93 to 41.36 MB for incomplete properties. With diagnostics enabled it went from 46.31 to 46.29 MB in two pairs.

Each cell shows median / p95 in microseconds across all keystrokes, including the first request. The workspace holds 3,000 background files and an open entity with 400 components. Each burst case has 720 keystrokes across 12 paired runs. The paced case has 120 across two pairs with workspace diagnostics and 80 ms between keystrokes. All 1,560 completion and resolve pairs matched the previous version in the JSON trace.

| Input | Completion before | Completion after | Edit through resolve before | Edit through resolve after |
| --- | ---: | ---: | ---: | ---: |
| Valid JSON | 107.25 / 132.79 | 109.08 / 135.50 | 122.25 / 147.79 | 123.96 / 150.17 |
| Incomplete property | 115.69 / 147.33 | 116.17 / 172.17 | 135.44 / 174.71 | 136.00 / 210.04 |
| Incomplete, paced | 1,031.98 / 1,253.46 | 1,039.27 / 1,278.12 | 1,235.71 / 1,541.67 | 1,285.54 / 1,615.21 |

I repeated both burst tests for 40 more alternating pairs because the incomplete case had a slower p95. All 4,800 additional replies matched. The slower tail switched to valid JSON. The table distinguishes the p95 across all keystrokes from the median of the 40 individual p95s. Valid JSON took about 2 µs longer at the median in both sets of runs.

| Edit through resolve | Pooled median | Pooled p95 | Median run p95 | Median peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Valid JSON | 123.17 → 124.87 µs | 150.17 → 179.21 µs | 146.38 → 146.10 µs | 39.86 → 39.22 MB |
| Incomplete property | 135.71 → 135.42 µs | 185.42 → 178.62 µs | 168.96 → 169.31 µs | 42.08 → 41.55 MB |

### Release binary

The Apple Silicon `salp` executable, which includes the language server, shrank from 65,917,632 to 62,397,408 bytes (5.34%). Only the CLI crate uses the size optimization. Library crates retain their release settings. The standalone benchmark executables exclude the CLI. They grew by about 182 KB each. Both WebAssembly configurations compiled. The packaged WebAssembly sizes later in this report predate these changes.

For the actual executable, I timed `salp lsp` over standard input and output. Launch through initialization took 6.062 → 6.023 ms at the median. Editing through completion took 124.21 → 124.48 µs at the median and 194.96 → 186.96 µs at p95. All 800 measured replies matched byte for byte.

To isolate the size change I also rebuilt this same source with `cargo build --config 'profile.release.package.salp_cli.opt-level=3' --locked --release -p salp_cli`. This produced a 66,148,976-byte executable. Each pair below launched both versions, alternating order. The first request includes opening the file. All 30,400 measured responses matched.

| Session length | Launch median | Edit through completion median | Pooled p95 |
| --- | ---: | ---: | ---: |
| 60 pairs × 40 edits | 6.62 → 6.49 ms | 126.52 → 126.44 µs | 232.17 → 247.54 µs |
| 200 pairs × 40 edits | 6.39 → 6.64 ms | 126.19 → 126.33 µs | 220.50 → 249.63 µs |
| 50 pairs × 400 edits | 7.47 → 7.75 ms | 120.85 → 121.42 µs | 132.54 → 133.04 µs |

The smaller CLI had a higher pooled p95 in short sessions. In the 200-pair run, the median of the individual sessions' p95s went from 169.65 to 168.54 µs. In longer sessions the median and p95 differed by less than 1 µs. This checks the language server only. It doesn't establish the speed of every CLI command.

### Repeating the measurements

Build each revision with `cargo build --locked --release -p salp_cli`. Measure the complete `target/release/salp` file, including the language server. Only the CLI crate uses the size optimization. All library crates retain their existing optimization levels.

Use each revision’s own server examples with the tracing flags under “How to repeat the follow-up” below. In the new example both the scan and the contiguous read must request less than 1 KiB. For the CLI test, run `salp lsp` over standard input and output. Time launch through the initialize response. Open an incomplete entity, alternate inserting and deleting a letter after the component prefix `minecraft:`, and request completion after each edit. Compare every response byte for byte. Alternate launch order, discard the first pair and measure 20 pairs of 40 requests.

## Earlier measurements at `5d3efceb`

This section compares `655de457` with `5d3efceb` for repeated opens, file reads and autocomplete. Earlier measurements below use a different baseline and machine load.

### Reading a 100,000-line file

The editor keeps an insertion and the surrounding text in separate pieces. Looking up a path, checking for unsaved changes and collecting open documents used to join those pieces. They now keep a handle to the revision or compare the pieces directly. Reopening identical content shares the text and indexes. A fresh document identity still invalidates work started before the reopen, even when the editor reuses the version number.

Medians from 12 alternating pairs of release builds on Apple Silicon. Each process opens the same file five times, including the first open. Allocation figures are bytes requested per operation, including the dispatcher and its workers. Peak RSS covers the entire process.

| Operation | Previous head | Updated |
| --- | ---: | ---: |
| Open time | 239.56 µs | 159.90 µs |
| Allocation per open | 11,415,495 B | 6,855,483 B |
| One ranged edit | 1.25 µs | 1.25 µs |
| Check all bytes after an insertion | 161.69 µs | 93.17 µs |
| Allocation for that check | 5,700,097 B | 73 B |
| Then require a single string | 97.40 µs | 162.46 µs |
| Both checks together | 260.56 µs | 254.92 µs |
| Process peak RSS | 76.32 MB | 69.84 MB |

Both versions check every byte after inserting one character. The new reader uses `Revision::for_each_chunk`. The next operation explicitly requests one contiguous string. At `5d3efceb` that cost a full copy on a split revision. Subsequent readers shared the string. The old reader already paid for this copy during the first check. Peak memory includes both reads on both versions. Peak RSS fell in all 12 pairs. The edit itself requested 3,634 bytes on both versions. Its median stayed flat and its p95 rose from 1.46 to 1.63 µs.

### Getting suggestions while typing

Schema indexing skips properties that cannot contribute declarations. The server still checks names that affect `additionalProperties`. Large JSON property menus share the encoded edit range within a reply. Lists with mixed ranges or extra fields go through the standard encoder.

Each cell shows median / p95 in microseconds across all keystrokes, including the first request. The workspace holds 3,000 background files and an open entity with 400 components. Each burst case has 720 keystrokes across 12 paired runs. The paced case has 120 across two pairs with workspace diagnostics and 80 ms between keystrokes. All 1,560 completion and resolve pairs matched the previous version in the JSON trace.

| Input | Completion before | Completion after | Edit through resolve before | Edit through resolve after |
| --- | ---: | ---: | ---: | ---: |
| Valid JSON | 122.33 / 160.12 | 108.25 / 134.12 | 137.19 / 186.12 | 123.04 / 146.75 |
| Incomplete property | 150.77 / 183.58 | 117.79 / 149.08 | 170.88 / 211.87 | 137.98 / 178.29 |
| Incomplete, paced | 1,258.81 / 1,532.83 | 1,060.83 / 1,305.58 | 1,467.13 / 1,861.25 | 1,260.60 / 1,681.92 |

In every paired run, both the median and p95 fell for completion alone and for the three operations together. The first request improved in 11 of 12 pairs for each burst case and in one of two paced pairs. The separate typing processes used slightly more peak memory during bursts. Median peak RSS rose from 39.52 to 39.76 MB for valid JSON and from 41.91 to 42.19 MB for incomplete properties. With diagnostics it fell from 46.73 to 46.34 MB.

### How to repeat the follow-up

Use the release build and native commands below with the same Bedrock data on both revisions. Copy the `revision_cost` example from `5d3efceb` to `655de457`. There, replace the chunk loop with `rest = rest.strip_prefix(current.text.as_ref()).unwrap();` and omit the two new allocation limits on reads and opens. Keep the second read. Alternate which executable runs first in each pair.

For `typing_latency 1500 400`, enable `TRACE=1 RESOLVE=1 OBS=1` on all runs. Set `BURST=1` for the two burst cases and add `VALID=1` for the valid case only. For paced typing set only `WORKSPACE_DIAGNOSTICS=1` in addition to the three tracing flags. Compare the JSON lines on stdout. Sum the last three nanosecond fields of each `OBS` line on stderr to measure edit, completion and first-item resolution together. This excludes the time the test client spends decoding the reply. For p95 use the zero-based index `floor(0.95 × (count − 1))` in the sorted samples. The table pools the keystrokes, while the paired comparisons calculate each statistic per run.

## What gets copied

- Small sources up to 4 KiB keep the flat representation. A larger revision copies a directory of byte ranges and shares immutable UTF-8 allocations. Adjacent small inserts coalesce up to 512 bytes. Undo can rejoin adjacent slices of the original allocation. A deletion that would leave a backing more than twice the size of the document compacts the remaining pieces. A revision never links to its parent. Comparing two revisions skips byte ranges that occupy the same memory. A changed range can span pieces or contain multibyte characters.
- Typing inside an ASCII row records one byte displacement at the next line boundary. Forward and reverse lookups account for it directly. Undo can cancel it. A resize on a different row or a structural edit applies the displacement to the packed line ends and the directory. With a live older snapshot this copies the directory and the affected page. Other splices rescan touched rows, joining those rows if necessary. Cost still grows with page count (512 lines per full page), fragmentation and the length of a touched Unicode line.
- Saves and build snapshots share revisions. A contiguous read consumes the directory of pieces. It can reuse a uniquely owned buffer, otherwise it joins the pieces once. A borrowed slice can point into a larger allocation. Callers that need a separate exact string can trigger an additional copy.
- Warm JSON scalar edits share the token vector. Each distinct resized token adds a boundary with a cumulative displacement. The start of that token uses the previous displacement, the end uses the new one. Undo removes redundant boundaries. Updating the sorted directory costs O(changed tokens), locating an offset costs O(log boundaries) per token. This favors typing runs over scattered edits. Formatting, symbols and structural reparses can request a complete absolute array. Syntax arena reuse still uses #147's checked shift and fresh parsing fallback. A cold token stream stays cold.
- The worker pools leave waiting requests in the scheduler. Only free workers get input snapshots. Results wake the actor and free capacity when collected. Cancellation removes a waiter or cancels the last one's job. A running Salsa query can still delay a write until it checks cancellation or drops its handle. Open diagnostics choose the oldest due document on native. The threadless engine still runs analysis inline.

## Internal service version 74

Clients check the host protocol before opening a language session. Third-party LSP connections still use JSON-RPC. A batch can mix JSON and binary messages. Decoding the complete batch before dispatch prevents a truncated last command from applying any earlier messages. Unknown extensions, multi-edit notifications, full replacements, progress tokens and unsupported number ranges retain their ordinary JSON path.

The service frame contains a JSON envelope and aligned blobs. Each binary request starts with `ff`, a one-byte kind (1 for edit, 2 for colors), then six little-endian 32-bit words. They are the signed document version or unsigned request ID, start line and UTF-16 column, end line and UTF-16 column, and UTF-8 URI byte count. The URI follows, then replacement UTF-8 for edits only. There is no second document ID registry. Both encodings share the same request IDs, ordering, cancellation, stale checks and error responses.

A binary color reply has `ff`, the smallest lossless integer width (1, 2 or 4), the little-endian request ID and five words per token. Four-byte words have two padding bytes after the ID. The client reads an aligned typed view over the reply frame and copies only for unaligned wide words or big-endian hosts. A frame crossing still copies the blob into the outgoing frame. Rust owns decoded text and URI bytes and packs the result once per binary waiter. The web replay counts both complete request and response frames. Internal allocator and IPC copies are outside that byte count.

## Ownership and cache audit

This pass adds no caches. The most expensive work hidden by existing caches is rebuilding the project for TypeScript, walking schemas to compute a menu and flattening a document to satisfy a string API. The tests above change the input between requests to exercise invalidation.


| Existing state | Key, lifetime and costs |
| --- | --- |
| Source inputs, saved text, overlays | Per project path and session owner. Authoritative saved and unsaved bytes may differ. A single edit replaces one B-tree entry. A build keeps handles to the saved pages and the active editor map. The next write copies shared handles and the affected page or editor map. Close restores disk or empties the editor-only input. Watcher removal retains the prior identity and content for existing readers. |
| Line and token positions | Owned by the revision. Unchanged pages and token allocations are shared. Changed rows invalidate local column mappings. Structural changes discard incompatible token metadata. |
| Contiguous conversion | The revision releases its piece directory on conversion. If a reader needs an exact allocation after borrowing a padded slice, the revision keeps that copy until the last handle drops. |
| Salsa parse and prior parse input | The file input invalidates dependent queries. An editor change may carry one previous parse as the splice base. Dormant Salsa memos can outlive a close, so clearing input bytes does not guarantee immediate RSS reclamation. |
| JSON paths, keys, validation and projections | Lazy per syntax or editor snapshot. Scalar resizes share compatible token IDs, keys and paths. New structure requires rebuilding them. These hide traversal and schema work on repeated queries. |
| Completion lists, origins and semantic history | Snapshot-local menus avoid schema work. On clean input, completion can use existing JSON path checkpoints. A short backwards scan checks nearby delimiters, with the original full traversal for ambiguous cases. Origins support later resolution. External full-token delta history retains up to four revisions per URI. Range answers add no history. |
| Shared JSON parses | The workspace holds weak references keyed by the address and length of contiguous text. They avoid duplicate parsing across the build and language server. Registering a split revision would require a join, so the store skips it. A later build may need to parse it again. |
| Translation key order, command symbols, references and folding | Lazy indexes hide sorting and whole-document walks. A translation value edit keeps the key order. Editing a command invalidates its projections. Parser scratch buffers reuse capacity across calls. |
| Diagnostics and startup snapshots | Fingerprints and persisted results can hide a project-wide scan or a cold analysis. Script and JSON handles in the diagnostic snapshot now share the project version. Computing a persistent fingerprint still reads their contents. |
| TypeScript program, file reads and line maps | The program and script journal hide expensive compiler and input-selection work. The compiler records which JSON files it used. It can replace an unread input without a second overlay map. Replacing a file drops its line map. |
| Declaration acquisition | Disk metadata and packages avoid network requests. The existing in-memory memo avoids decoding the same declarations again. A hit now shares the declaration map. |
| Worker queues and wake state | Per session. Only dispatched jobs own analysis snapshots. Waiting requests retain identifiers, ranges and replies. The number of client requests and bytes in a single reply are separate from worker capacity. A completion wakes the existing subscriber instead of arming a retry timer. |

See also the [LSP inventory](lsp-performance.md) and [analysis measurements](analysis-performance.md).

## Reproducing the original comparison

Use the original combined baseline `b617043f` (main `66064375`, #140 `790ea418`, #141 `ddcd722f`, #147 `e7305ee5`). The PR comparison branch `b45b1788` also includes #147 projected empty-string retention `b6eac9a5`, #140 cancellation, delta, alias, ownership and deadline fixes through `16399178`, and #154 editor navigation `3aa42ae2`. Both sides of the PR retain those fixes. The historical benchmark baseline remains unchanged. The baseline service probe adds the ignored test alone, using the original JSON decoder and `send_batch`. The candidate also runs the binary variant of that probe.

On each revision build once, keep copies of the release executables, then alternate the two sets on the same host. Run the server probes serially with the same data bundle. Avoid measuring Cargo itself.

```sh
cargo bedrock-data
export SALP_BEDROCK_DATA="$PWD/target/bedrock-data/salp-bedrock-0.1.0.bin"
cargo build --locked --release -p salp_lsp --example revision_cost --example typing_latency -p salp_json --example arena_cost
cargo build --locked --release -p salp_source --example json_revision
cargo test --locked --release -p salp_service --lib shared_overlay_cost -- --ignored --nocapture
/usr/bin/time -l target/release/examples/revision_cost
target/release/examples/arena_cost
target/release/examples/json_revision
# Candidate only, compares both line update paths
cargo run --locked --release -p salp_text --example line_edit
BURST=1 TRACE=1 RESOLVE=1 OBS=1 target/release/examples/typing_latency 1500 400
VALID=1 BURST=1 TRACE=1 RESOLVE=1 OBS=1 target/release/examples/typing_latency 1500 400
WORKSPACE_DIAGNOSTICS=1 RESOLVE=1 OBS=1 target/release/examples/typing_latency 1500 400
```

Compare the JSON lines on stdout byte for byte. The per-step observations go to stderr. The service probe reports nanoseconds for decoding alone and total time through publication. Source query timings use two already allocated strings and include the tracked parse. The arena probe uses the checked-in lantern moth sample plus generated wide, dense, malformed and deeply nested inputs.

For the integrated web measurement apply the changes from #150 at `85c0426b` in addition to this branch. Build both artifacts, then run the production queue and frame codecs against the workspace engine in Node.

```sh
(cd packages/salp-wasm && node scripts/build.mjs build --release)
node packages/ide-runtime/scripts/editor-cost.mjs
```

The replay uses in-memory browser file handles for `fixtures/base`, a generated CRLF overlay with emoji and two service calls per step. It alternates binary and JSON requests in blocks of four, pairing each format with insertion and deletion. It asserts the same token words for each resulting document. Queue time counts time between admission and dispatch and between the first reply and second dispatch. Transport includes message creation, outer frame encoding and reply decoding. Engine time includes the WASM boundary and dispatch. Total ends after reading every token word. This excludes editor debounce, worker messaging, layout and paint.

## Original release measurements

Apple Silicon, local release builds. The JSON query used `c738fce4`. The native service probe used the publication implementation at `124d16d5` with the #147 fix. Its build overlapped the #140 sync from `c738fce4` through `87447f78`, so it cannot distinguish the effects of those individual dependency changes. The dispatcher and typing probes use the final implementation at `0e1c83ff`, including all changes on the comparison branch. The host was shared with other builds. Times below are microseconds in median / p95 / worst order. The 8.33 ms frame budget includes much more than the work measured here.

### Publishing one edit

The native service test opened 1, 128 or 1,024 small JSON documents, then inserted and deleted one character before an emoji in a CRLF document. These are 303 observations per row and encoding, across three alternating runs. Timing starts at decoding the inner blob, ends after the workspace update and excludes the outer frame, actor admission, diagnostics and rendering.

| Tabs | Original JSON | New server with JSON | New server with binary |
| ---: | ---: | ---: | ---: |
| 1 | 7.25 / 8.50 / 1,025 | 7.17 / 7.92 / 64 | 1.88 / 4.38 / 20 |
| 128 | 42.58 / 46.54 / 78 | 7.50 / 8.50 / 102 | 2.04 / 4.67 / 22 |
| 1,024 | 416.42 / 480.88 / 4,819 | 3.67 / 8.46 / 69 | 4.79 / 5.21 / 56 |

At 1,024 tabs decoding alone took 1.96 / 3.58 / 94 on the baseline, 0.88 / 1.96 / 8 with JSON on the new server and 0.17 / 0.21 / 3 with the binary edit. Most of the saving comes from removing the per-tab rebuild. The two new paths had different noise levels. Binary had the lower p95, JSON the lower median at 1,024 tabs.

### JSON query

The tracked query fixture contains 20,001 objects. Each observation is the mean of five edits with a fresh database per edit, after one warm-up. These are 21 alternating observations per version, with the original and updated inputs already allocated.

| Operation | Baseline | Shared tokens |
| --- | ---: | ---: |
| Same width, cold tokens | 81 / 110 / 113 | 67 / 109 / 112 |
| Same width, warm tokens | 66 / 110 / 113 | 60 / 109 / 114 |
| Insert, cold tokens | 22 / 33 / 45 | 14 / 28 / 29 |
| Insert, warm tokens | 522 / 661 / 689 | 27 / 45 / 46 |

The warm insert used to copy absolute token ranges. The cold case does not scan the tokens. A separate fresh-scan probe on the wide object requested 4,275,888 bytes in six allocations, up from 4,275,840 in five. The arena-only plain insert still requested zero bytes, excluding input preparation.

Three alternating arena runs gave median lookup times of 31.17 and 32.12 µs, with no allocations. Buffer export took 418.71 and 414.38 µs. Both versions requested 2,466,272 bytes across 22 calls with 1,475,396 peak live bytes above the starting value. The many-pivot test edits 100 separate tokens in a 300-row CRLF array then undoes them in reverse, comparing every token and key lookup with the updated input.

### Line index in isolation

The optimized Rust example compares two update methods on the same revision. Each sample clones the index with a live snapshot, changes one character, checks the caret and finds a position on the final line. Strings are already allocated. The general method rescans the changed line. The direct method records its length change. Each cell gives median / p95 / worst **nanoseconds** over 1,000 edits after four warm-ups. Timer resolution was about 42 ns.

| Rows | Edit pattern | General | Direct |
| ---: | --- | ---: | ---: |
| 1 | Same row | 167 / 209 / 1,875 | 42 / 42 / 42 |
| 512 | Same row | 333 / 375 / 417 | 42 / 84 / 84 |
| 512 | First and last | 333 / 375 / 416 | 333 / 375 / 417 |
| 100,000 | Same row | 1,500 / 1,542 / 2,167 | 83 / 125 / 167 |
| 100,000 | First and last | 1,541 / 1,708 / 3,625 | 1,416 / 1,625 / 20,041 |
| 1,000,000 | Same row | 15,250 / 15,542 / 32,042 | 125 / 125 / 167 |
| 1,000,000 | First and last | 13,542 / 17,416 / 29,917 | 15,042 / 17,125 / 25,666 |

Alternating the first and last rows forces the previous change into the directory every time. At one million lines that cost 1.5 µs more at the median than the general path. This is the tradeoff for representing a typing run with just two machine words and no extra allocation.

### Native edit and first read

The dispatcher edited the first line of a 100,000-line text document 100 times per run, alternating insert and delete. The table uses the median of three run medians and p95s and the largest observed maximum. Allocator counts and requested bytes are per operation. The token row includes four external JSON-RPC full highlighting replies for a separate 4,000-row file after closing the text buffer.

| Operation | Original µs | Updated µs | Original calls / bytes | Updated calls / bytes |
| --- | ---: | ---: | ---: | ---: |
| Open | 677 / 962 / 3,138 | 690 / 1,321 / 3,245 | 35 / 11,415,239 | 35 / 11,415,495 |
| Edit | 153.17 / 205.62 / 672.17 | 3.29 / 3.50 / 92.38 | 47 / 5,716,958 | 46 / 3,634 |
| Full tokens | 1,276 / 1,541 / 4,262 | 1,390 / 1,584 / 2,085 | 124 / 3,421,469 | 116 / 3,421,412 |
| Completion menu | 371 / 574 / 5,048 | 373 / 473 / 4,203 | 1,191 / 368,531 | 1,138 / 367,246 |

After the 100 edits, undo had rejoined the original allocation. Reading and comparing the whole file took 207 µs median and requested 9 bytes. A separate insertion followed by requesting the complete string cost another 149 µs median, 198 µs worst and 5,700,097 bytes for the read. That cancels the edit saving when every keystroke needs contiguous text. These two extra probes ran only on the candidate. A cold lookup of the last object's keys took 2,086 and 2,375 µs, allocating 2,181,848 bytes on both. Installing 10,000 project inputs took 2,971 and 2,744 µs, requesting 8.52 and 9.01 MB respectively.

Live allocator bytes at the end of the edits were 15,450,240 and 15,450,224. After closing the large document and processing the JSON replies, 1,000 idle checks found no scheduled wake and made zero allocations. Live bytes then measured 13,060,897 and 7,362,281. Dropping the dispatcher brought both to 3,505,594. Median process peak RSS was 77,414,400 and 79,331,328 bytes, including the candidate's additional whole-file probes. User CPU was 0.12 and 0.10 s with 0.01 s system CPU on each. Less memory stayed live after close, but the process high water mark increased.

### Completion with 3,000 workspace files

All 1,080 completion and resolve pairs matched byte for byte. Each input has 540 steps, including the first response in each of nine alternating runs. The active file has 400 components. Combined time sums the three timers per step and excludes the harness decoding replies.

| Input and stage | Original µs | Updated µs |
| --- | ---: | ---: |
| Valid edit | 19.54 / 46.29 / 150.50 | 14.50 / 30.92 / 88.50 |
| Valid completion | 326.73 / 456.46 / 2,430.96 | 329.15 / 447.88 / 2,261.12 |
| Valid resolve | 24.12 / 40.46 / 94.92 | 21.79 / 33.04 / 80.83 |
| Valid combined | 374.52 / 519.79 / 2,566.92 | 366.50 / 498.92 / 2,335.25 |
| Incomplete edit | 32.96 / 61.54 / 115.54 | 29.44 / 60.08 / 116.25 |
| Incomplete completion | 356.56 / 509.71 / 3,686.33 | 378.56 / 504.62 / 3,795.96 |
| Incomplete resolve | 29.83 / 55.79 / 112.42 | 29.90 / 55.50 / 127.00 |
| Incomplete combined | 422.85 / 616.42 / 3,846.08 | 439.06 / 613.88 / 3,962.00 |

The combined p95 improved on valid input and barely changed on incomplete input. The incomplete median rose by 16 µs. First completion alone took 1,891 and 2,128 µs at the median on valid input and 3,031 and 3,075 µs on incomplete input. Median process peak RSS was 39.08 and 38.55 MB on valid input and 40.96 and 41.81 MB on incomplete input. Both versions used 0.09 s user and 0.01 s system CPU for valid input and 0.17 and 0.04 s for incomplete input.

Two more alternating runs enabled workspace diagnostics and spaced keystrokes 80 ms apart. All 120 incomplete-input reply pairs matched. Combined latency was 589 / 864 / 5,670 and 584 / 728 / 5,504 µs. Editing alone took 92 / 196 / 265 and 67 / 88 / 357 µs. Completion alone took 462 / 611 / 5,254 and 483 / 584 / 4,905 µs.

The delayed-worker test holds one completed result, queues 15 more documents, writes and requests completion on another file and cancels all 16 before releasing the worker. A separate test keeps a build snapshot while two sessions edit the same path. Neither measures the duration of a complete interactive build.

### Code size

Release probe executables increased from 37,584,640 to 37,784,880 bytes for the dispatcher and from 36,295,360 to 36,478,976 for typing. The JSON arena example grew from 677,840 to 678,048 bytes. These include probe code and exclude desktop packaging. With #154 on both sides, the minified Pegea LSP entry shrank from 69,103 to 69,027 bytes and from 22,016 to 22,006 gzip after reusing the highlighting buffer. This comparison uses Vite+ library mode, ES modules, Pegea and marked external, with dynamic entries excluded. The client size test remains in force.

### WebAssembly edit through token consumption

This comparison changes only the wire format on the same engine, with service protocol 74. The workspace engine used `87447f78` plus #150 at `85c0426b`. The world build ran after incorporating #154 and the #140 ownership changes. Both passed their unchanged release size checks. Workspace measured 33,254,840 bytes raw and 10,596,148 gzip. World measured 6,199,866 and 2,144,426. Each file was compressed separately.

There are 20 steps per encoding and row count after excluding the first pair. Every step has two calls. Bytes are median totals per direction. Each time column shows median / p95 / worst µs. The requested range spans the whole generated input to stress large replies.

| Rows | Format | Sent | Received | Queue | Transport | Engine | Total |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | JSON | 785 | 297 | 1.79 / 6.21 / 6.79 | 14.60 / 20.75 / 29.54 | 105.67 / 141.25 / 177.75 | 124.25 / 178.38 / 195.79 |
| 1 | binary | 444 | 232 | 2.00 / 5.00 / 9.21 | 15.75 / 27.58 / 28.08 | 90.75 / 131.08 / 182.83 | 110.29 / 164.58 / 207.83 |
| 100 | JSON | 785 | 4257 | 2.40 / 6.29 / 11.33 | 25.90 / 30.04 / 37.87 | 180.58 / 206.33 / 248.83 | 210.81 / 246.50 / 280.38 |
| 100 | binary | 444 | 2212 | 1.77 / 3.12 / 5.62 | 13.17 / 20.04 / 34.92 | 125.94 / 153.83 / 179.88 | 146.46 / 176.13 / 224.29 |
| 4000 | JSON | 785 | 160257 | 1.29 / 4.54 / 6.04 | 307.00 / 361.83 / 374.75 | 1,140.13 / 1,359.00 / 1,438.42 | 1,486.31 / 1,757.83 / 1,809.00 |
| 4000 | binary | 444 | 80212 | 1.33 / 2.58 / 2.75 | 10.06 / 15.96 / 17.79 | 523.67 / 730.92 / 742.54 | 587.40 / 804.71 / 835.58 |

The first replay consumed 0.45 s user and 0.02 s system CPU with 253,755,392 bytes peak RSS for Node including setup and assertions. This is a local engine replay. It does not measure phone hardware, operating system IPC, a live Minecraft session, an installed desktop package, worker wake latency, the browser's frame rate or peak WASM heap separately. No end-to-end frame rate follows from these numbers.

### Repeat with the integrated server

A second release build paired `6d325939` with the same #150 patch (`85c0426b`). Both size checks passed. Workspace measured 33,347,276 bytes raw and 10,632,105 gzip. World measured 6,199,879 and 2,144,239. The same replay used 0.70 s user and 0.05 s system CPU with 253,902,848 bytes peak RSS. The host ran this replay more slowly. Compare encodings within a run because the build and host conditions changed between runs.

| Rows | Format | Sent | Received | Queue | Transport | Engine | Total |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | JSON | 785 | 297 | 1.77 / 8.58 / 8.62 | 14.56 / 22.33 / 38.96 | 123.56 / 181.12 / 238.17 | 141.96 / 229.83 / 259.21 |
| 1 | binary | 444 | 232 | 1.96 / 6.67 / 12.00 | 14.94 / 29.83 / 30.29 | 103.88 / 118.29 / 121.29 | 122.96 / 155.54 / 163.63 |
| 100 | JSON | 785 | 4257 | 2.15 / 10.29 / 18.54 | 31.19 / 58.71 / 74.46 | 205.58 / 320.42 / 346.29 | 241.35 / 389.17 / 426.67 |
| 100 | binary | 444 | 2212 | 2.08 / 3.88 / 16.83 | 16.17 / 29.37 / 34.08 | 151.38 / 164.67 / 173.63 | 173.83 / 201.79 / 221.71 |
| 4000 | JSON | 785 | 160257 | 2.19 / 3.58 / 5.29 | 385.00 / 571.12 / 851.54 | 1,446.33 / 2,218.33 / 3,535.54 | 1,884.85 / 2,830.96 / 4,447.00 |
| 4000 | binary | 444 | 80212 | 2.65 / 5.75 / 5.92 | 19.15 / 33.42 / 43.21 | 693.92 / 899.75 / 969.71 | 784.02 / 1,035.96 / 1,094.92 |
