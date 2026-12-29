# Editing a shared source

A ranged edit reaches the native session or the browser engine in one language message. A request for visible colors follows on the same queue. Only the changed workspace path needs publishing when membership is unchanged. Opening, closing, changing multiple files or losing the active path still reconciles the complete overlay map. Two URIs can refer to the same input, so publication reads the winning project revision.

## What gets copied

- Small sources up to 4 KiB keep the flat representation. A larger revision copies a directory of byte ranges and shares immutable UTF-8 allocations. Adjacent small inserts coalesce up to 512 bytes. Undo can rejoin adjacent slices of the original allocation. A deletion that would leave a backing more than twice the size of the document compacts the remaining pieces. A revision never links to its parent.
- A splice inside an ASCII row updates packed line ends without reading the whole line. Other splices rescan touched rows, joining those rows if necessary. The existing UTF-16 index copies the directory and touched pages, with 512 lines per full page. Cost still grows with page count, edit fragmentation and the length of a touched Unicode line.
- A parser, save, extension projection or whole-file snapshot that needs contiguous text joins the pieces once into a shared string. The directory is consumed on conversion. The first such request pays for the join and both representations briefly coexist. A reader of an old revision may still own the previous allocation. A sequence of edits with a whole-file read after **each** edit can still copy the file each time.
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
| Completion lists, origins and semantic history | Snapshot-local menus avoid schema work. Origins support later resolution. External full-token delta history retains up to four revisions per URI. Range answers add no history. |
| Diagnostics, startup snapshots and TypeScript | Existing fingerprints, persisted results, script journals and compiler state can hide project-wide work. Edits still invalidate the affected inputs. Acquisition checks skip untracked paths that cannot affect a script or configuration. |
| Worker queues and wake state | Per session. Only dispatched jobs own analysis snapshots. Waiting requests retain identifiers, ranges and replies. The number of client requests and bytes in a single reply are separate from worker capacity. A completion wakes the existing subscriber instead of arming a retry timer. |

See also the [LSP inventory](lsp-performance.md) and [analysis measurements](analysis-performance.md).

## Reproducing the comparison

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

## Release measurements

Apple Silicon, local release builds. The JSON query used `c738fce4`. The native service probe used the publication implementation at `124d16d5` with the #147 fix. Its build overlapped the #140 sync from `c738fce4` through `87447f78`, so it cannot distinguish the effects of those individual dependency changes. The remaining native probes used `87447f78` with the subsequent alias and cancellation fixes. Timings predate the final dependency sync and the change to release the workspace lock during snapshot conversion. The host was shared with other builds. Times below are microseconds in median / p95 / worst order. The 8.33 ms frame budget includes much more than the work measured here.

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

### Native edit and first read

The dispatcher edited the first line of a 100,000-line text document 100 times per run, alternating insert and delete. The table uses the median of three run medians and p95s and the largest observed maximum. Allocator counts and requested bytes are per operation. The token row includes four external JSON-RPC full highlighting replies for a separate 4,000-row file after closing the text buffer.

| Operation | Original µs | Updated µs | Original calls / bytes | Updated calls / bytes |
| --- | ---: | ---: | ---: | ---: |
| Open | 249 / 489 / 3,234 | 251 / 500 / 1,560 | 35 / 11,415,239 | 35 / 11,415,444 |
| Edit | 68.92 / 71.83 / 115 | 2.12 / 2.21 / 46.54 | 47 / 5,716,958 | 49 / 17,178 |
| Full tokens | 667 / 728 / 1,487 | 695 / 754 / 1,120 | 124 / 3,421,469 | 116 / 3,421,409 |
| Completion menu | 137 / 165 / 1,423 | 135 / 155 / 1,267 | 1,191 / 368,531 | 1,191 / 368,591 |

After the 100 edits, undo had rejoined the original allocation. Reading and comparing the whole file took 103 µs median and requested 9 bytes. A separate insertion followed by requesting the complete string cost another 68.5 µs median, 70.5 µs worst and 5,700,097 bytes for the read. That cancels the edit saving when every keystroke needs contiguous text. These two extra probes ran only on the candidate. A cold lookup of the last object's keys took 983 and 1,011 µs, allocating 2,181,848 bytes on both. Installing 10,000 project inputs took 1,323 and 1,223 µs, requesting 8.54 and 9.06 MB respectively.

Live allocator bytes at the end of the edits were 15,449,556 and 15,450,580. After closing the large document and processing the JSON replies, 1,000 idle checks found no scheduled wake and made zero allocations. Live bytes then measured 13,060,213 and 7,361,341. Dropping the dispatcher brought both to 3,504,910. Median process peak RSS was 74,235,904 and 74,448,896 bytes. User CPU was 0.05 and 0.04 s with system CPU below timer precision. The process high water mark did not fall.

### Completion with 3,000 workspace files

All 360 completion and resolve pairs matched byte for byte. Each row pools 180 calls, including the first response in each of three runs. The active file has 400 components.

| Input and stage | Original µs | Updated µs |
| --- | ---: | ---: |
| Valid edit | 8 / 12 / 25 | 6 / 24 / 37 |
| Valid completion | 98 / 128 / 867 | 104 / 165 / 953 |
| Valid resolve | 10 / 12 / 33 | 11 / 17 / 26 |
| Incomplete edit | 13 / 26 / 49 | 12 / 23 / 37 |
| Incomplete completion | 160 / 230 / 2,154 | 172 / 228 / 1,962 |
| Incomplete resolve | 12 / 20 / 222 | 13 / 23 / 77 |

Completion did not consistently improve. In an earlier round during other builds, valid completion p95 was 317 and 315 µs and incomplete completion p95 was 452 and 513 µs. With workspace diagnostics enabled in a separate paced run, completion was 519 / 689 / 3,479 and 618 / 670 / 3,170 µs. These earlier runs used the service probe revision. The delayed-worker test holds one completed result, queues 15 more documents, writes and requests completion on another file and cancels all 16 before releasing the worker. A separate test keeps a build snapshot while two sessions edit the same path. Neither measures the duration of a complete interactive build.

### Code size

Release probe executables increased from 37,584,640 to 37,668,304 bytes for the dispatcher and from 36,295,360 to 36,362,336 for typing. The JSON arena example grew from 677,840 to 678,048 bytes. These include probe code and exclude desktop packaging. With #154 on both sides, the minified Pegea LSP entry grew from 69,103 to 69,112 bytes and from 22,016 to 22,023 gzip. This comparison uses Vite+ library mode, ES modules, Pegea and marked external, with dynamic entries excluded. The client size test remains in force.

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
