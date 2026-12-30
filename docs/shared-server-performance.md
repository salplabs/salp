# Editing a shared source

Typing in one tab updates that file in the workspace. Opening or closing a tab, changing several files or losing the active path still updates the full set of unsaved files. If two tabs point at the same file, the workspace uses the revision selected by the project.

## Large files and autocomplete

This follow-up compares the previous PR head (`655de457`) with the changes to document reads, repeated opens and JSON suggestions. Earlier measurements below use a different baseline and machine load.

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

Both versions check every byte after inserting one character. The new reader uses `Revision::for_each_chunk`. The next operation explicitly requests one contiguous string. That still costs a full copy on a split revision, and subsequent readers share the string. The old reader already paid for this copy during the first check. Peak memory includes both reads on both versions. Peak RSS fell in all 12 pairs. The edit itself requested 3,634 bytes on both versions. Its median stayed flat and its p95 rose from 1.46 to 1.63 µs.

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

Use the release build and native commands below with the same Bedrock data on both revisions. Copy the updated `revision_cost` example to the old revision. There, replace the chunk loop with `rest = rest.strip_prefix(current.text.as_ref()).unwrap();` and omit the two new allocation limits on reads and opens. Keep the second read. Alternate which executable runs first in each pair.

For `typing_latency 1500 400`, enable `TRACE=1 RESOLVE=1 OBS=1` on all runs. Set `BURST=1` for the two burst cases and add `VALID=1` for the valid case only. For paced typing set only `WORKSPACE_DIAGNOSTICS=1` in addition to the three tracing flags. Compare the JSON lines on stdout. Sum the last three nanosecond fields of each `OBS` line on stderr to measure edit, completion and first-item resolution together. This excludes the time the test client spends decoding the reply. For p95 use the zero-based index `floor(0.95 × (count − 1))` in the sorted samples. The table pools the keystrokes, while the paired comparisons calculate each statistic per run.

## What gets copied

- Small sources up to 4 KiB keep the flat representation. A larger revision copies a directory of byte ranges and shares immutable UTF-8 allocations. Adjacent small inserts coalesce up to 512 bytes. Undo can rejoin adjacent slices of the original allocation. A deletion that would leave a backing more than twice the size of the document compacts the remaining pieces. A revision never links to its parent.
- Typing inside an ASCII row records one byte displacement at the next line boundary. Forward and reverse lookups account for it directly. Undo can cancel it. A resize on a different row or a structural edit applies the displacement to the packed line ends and the directory. With a live older snapshot this copies the directory and the affected page. Other splices rescan touched rows, joining those rows if necessary. Cost still grows with page count (512 lines per full page), fragmentation and the length of a touched Unicode line.
- A parser, save, extension projection or whole-file snapshot that needs contiguous text joins the pieces once into a shared string. The directory is consumed on conversion. The first such request pays for the join and both representations briefly coexist. A reader of an old revision may still own the previous allocation. Requesting contiguous text after **each** edit can still copy the file each time.
- Warm JSON scalar edits share the token vector. Each distinct resized token adds a boundary with a cumulative displacement. The start of that token uses the previous displacement, the end uses the new one. Undo removes redundant boundaries. Updating the sorted directory costs O(changed tokens), locating an offset costs O(log boundaries) per token. This favors typing runs over scattered edits. Formatting, symbols and structural reparses can request a complete absolute array. Syntax arena reuse still uses #147's checked shift and fresh parsing fallback. A cold token stream stays cold.
- The worker pools leave waiting requests in the scheduler. Only free workers get input snapshots. Results wake the actor and free capacity when collected. Cancellation removes a waiter or cancels the last one's job. A running Salsa query can still delay a write until it checks cancellation or drops its handle. Open diagnostics choose the oldest due document on native. The threadless engine still runs analysis inline.

## Internal service version 74

Clients check the host protocol before opening a language session. Third-party LSP connections still use JSON-RPC. A batch can mix JSON and binary messages. Decoding the complete batch before dispatch prevents a truncated last command from applying any earlier messages. Unknown extensions, multi-edit notifications, full replacements, progress tokens and unsupported number ranges retain their ordinary JSON path.

The service frame contains a JSON envelope and aligned blobs. Each binary request starts with `ff`, a one-byte kind (1 for edit, 2 for colors), then six little-endian 32-bit words. They are the signed document version or unsigned request ID, start line and UTF-16 column, end line and UTF-16 column, and UTF-8 URI byte count. The URI follows, then replacement UTF-8 for edits only. There is no second document ID registry. Both encodings share the same request IDs, ordering, cancellation, stale checks and error responses.

A binary color reply has `ff`, the smallest lossless integer width (1, 2 or 4), the little-endian request ID and five words per token. Four-byte words have two padding bytes after the ID. The client reads an aligned typed view over the reply frame and copies only for unaligned wide words or big-endian hosts. A frame crossing still copies the blob into the outgoing frame. Rust owns decoded text and URI bytes and packs the result once per binary waiter. The web replay counts both complete request and response frames. Internal allocator and IPC copies are outside that byte count.

## Ownership and cache audit

| Existing state | Key, lifetime and costs |
| --- | --- |
| Source inputs, saved text, overlays | Per project path and session owner. Authoritative saved and unsaved bytes may differ. A single edit replaces one B-tree entry. A build copies the overlay handles to a temporary vector, then releases the workspace lock before copying the saved map and joining edited text. Close restores disk or empties the editor-only input. Watcher removal retains the prior identity and content for existing readers. |
| Line and token positions | Owned by the revision. Unchanged pages and token allocations are shared. Changed rows invalidate local column mappings. Structural changes discard incompatible token metadata. |
| Contiguous conversion | A one-way ownership change shared by all holders of the revision. The old directory is released. Keeping a second flat copy alongside editable pieces would hide the cost of the parser's contiguous API. |
| Salsa parse and prior parse input | The file input invalidates dependent queries. An editor change may carry one previous parse as the splice base. Dormant Salsa memos can outlive a close, so clearing input bytes does not guarantee immediate RSS reclamation. |
| JSON paths, keys, validation and projections | Lazy per syntax or editor snapshot. Scalar resizes share compatible token IDs, keys and paths. New structure requires rebuilding them. These hide traversal and schema work on repeated queries. |
| Completion lists, origins and semantic history | Snapshot-local menus avoid schema work. On clean input, completion can use existing JSON path checkpoints. A short backwards scan checks nearby delimiters, with the original full traversal for ambiguous cases. Origins support later resolution. External full-token delta history retains up to four revisions per URI. Range answers add no history. |
| Diagnostics, startup snapshots and TypeScript | Existing fingerprints, persisted results, script journals and compiler state can hide project-wide work. Edits still invalidate the affected inputs. Acquisition checks skip untracked paths that cannot affect a script or configuration. |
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
