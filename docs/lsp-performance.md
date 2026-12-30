# Language server performance

This report describes the earlier Salsa implementation. See [CLI and IDE backend performance](backend-performance.md) for the current design and benchmarks.

## Where work happens

A single ranged edit validates its UTF-16 boundaries against the current snapshot,
then fills one immutable source allocation. A real change still copies the source
once. Byte-identical replacements advance the version and reuse the source.
A prepared change checks both the version and the source identity.
The line index stores relative line ends with a CRLF bit and a sparse column for
Unicode rows. Edits rescan touched lines and reconstruct at most two partial
pages plus inserted rows. Moving later pages changes the directory, without
walking all their rows. Keeping old snapshots alive retains their source and
any replaced pages. A batch applies edits in order before publishing a revision.

Like Pegea's chunked text tree, the index shares relative line ends across
adjacent chunks with matching layouts. Different line contents can share
the same break table. A single-line edit with unchanged Unicode runs adjusts
only the affected suffix of that table and later page bases. Reopening an
already installed document with byte-identical text shares its indexes while
a fresh source identity invalidates pending work. A close releases the
document, so a later open starts cold.

JSON sibling lookup uses sorted object token IDs, group offsets and a flat
column of key ordinals. The high bit selects decoded escaped text. Plain keys
borrow from the current revision, so changing a preceding scalar's width
cannot leave stale slices. Logical paths still require interning during
construction. Schema completion rejects impossible sibling matches using a
last-byte and length mask, then checks exact equality by binary search.
The catalog must return name order even when it appends dynamic names.

An encoded completion reply borrows the original result vector. Truncated
menus release discarded capacity. JSON output reserves 320 bytes per item
for up to 512 items based on the observed entity menu. This bounds the
initial reservation to 160 KiB. Larger responses grow normally and small
items can leave spare capacity until the transport releases the response.

Workspace installation merges sorted disk rows with sparse open overlays.
A single pass updates text and binary membership. Directory deletion seeks
to the first descendant and stops at the prefix boundary. Canonicalizing a
differently cased open path can still scan the disk rows. Source identities
survive reseeding. Concurrent filesystem reads preserve notification order.
Native stdio updates one existing overlay on change or save. Open, close,
missing entries and URI aliases reconcile the full set in URI order.

Project overlays track the editor URIs only when a second view opens the
same input. That first collision can search the open documents. Closing a
view looks up a surviving owner directly and restores disk text only after
the last view closes. Ordinary URI segments are borrowed during comparison.

Pending changes have one deadline per path. A path lookup keeps the earlier
deadline when edits overlap. A second ordering by time lets a poll drain due
paths without visiting later edits. Both orderings share the path allocation.

Eight alternating optimized dev runs compared the change with 16fee59.
Each run opened and closed the same TypeScript buffer 2,000 times with
other tabs pending. A second probe also changed one digit and queried the
next deadline before closing. Times are median run p50/p95 in microseconds.

| Other tabs | Close before | Close after | Full cycle before | Full cycle after |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 0.65/1.06 | 0.67/0.75 | 3.15/5.46 | 2.50/4.46 |
| 32 | 0.79/0.88 | 0.79/0.88 | 3.50/4.23 | 2.79/3.94 |
| 256 | 1.79/2.02 | 0.83/0.90 | 5.27/6.23 | 2.98/5.25 |

At 256 tabs the worst close sample fell from 136 to 13 µs. Full-cycle
maxima were noisier, reaching 0.21 ms before and 6.45 ms after across all
tab counts. These short probes measure local analysis work during a burst.

Semantic token requests with identical document, revision and range share
one worker. The dispatcher submits the requested job before filling remaining
worker slots with diagnostics. Ready JSON and mcfunction jobs read their
document without holding a database view. Cold jobs release that view after
snapshot preparation, before walking tokens. A request takes that view only
when the token worker is free, so waiting requests never delay an edit.
Queued diagnostics of other open files still hold one and can delay it.
Cancellation detaches a waiter and stops work when none remain.
The worker handle distinguishes a late result from a reused request ID.
A cancelled database read terminates the job without publishing empty data.
Each waiter selects its own delta baseline. Result IDs use a session counter
because saves and reopens can reuse versions. Only the latest result with
the same version and identical tokens can reuse its ID. Full responses can
share the serialized array, though each response needs its own envelope.

Five alternating local runs of the optimized dev build of `revision_cost`
compared 790ea41 with 5261853. For four simultaneous full requests on
4,000 JSON rows, median run p50/p95 moved from 0.906/0.927 ms to
0.901/0.930 ms. The worst sample rose from 1.86 to 2.61 ms. Requested
bytes per batch fell from 3,421,469 to 3,421,391 and calls from 124 to 122.
The four history entries cost 32 additional live bytes in this probe.

When URI aliases have different text, Molang and language files use the
requested buffer's parse. In 10,000 warm reads of `return 1` and `demo=😀`,
the matching project input took 375 and 291 ns at p50. With another buffer
overriding the input, the local path took 416 and 458 ns respectively.
These small inputs measure dispatch and token generation without transport.

## Cache inventory

The following inventory covers the editing path and the startup work that
feeds it. A fast repeat request alone says little about the cost of a new
revision.

| State | Assessment |
| --- | --- |
| JSON completion lists and formatted source | **Masks expensive work.** A miss can traverse schema candidates or reformat the whole file. Keep only the most recent result of each per snapshot. Switching options or cursors can cost more. |
| Symbols, folds and links | **Masks scans and output construction.** Snapshot-local results survive repeated view requests. Symbols and folds now expose slices internally. Serialization still visits the output. |
| JSON validation result and catalog validator, shallow property cache | **Can mask traversal.** Measure distinct schemas, instance changes and cold validation separately. Value menus have no cache: each request ranks the compiled enums and project sets in place and copies one page. |
| Closed diagnostics, encoded diagnostics and persisted workspace startup snapshots | **Can mask broad diagnostics work.** Reuse avoids repeated transport and startup computation. Check a fresh project and invalidation after edits independently. |
| Parsed JSON value, tokens, path checkpoints, sibling columns and embedded command projections | Revision-owned derived data. Lazy construction avoids work for unused features. Width-changing edits can still copy token ranges. Recovery or structural changes may require a new parse. |
| Salsa query results and TypeScript ScriptCache, captured inputs and journal | Incremental dependency and compiler state. Broad dependencies can still invalidate a whole project. Project selection and compiler memory need separate measurement. |
| Saved workspace content, open overlays, source handles and line pages | Authoritative revision state and indexes. Saved and unsaved content must remain distinct. Retained handles and old snapshots still cost memory. |
| Parsed project configuration, compiled extension modules, acquired TypeScript metadata and declaration archives | Avoid configuration parsing, guest compilation and network or disk work. Exercise cold activation separately from warm reuse. |
| Semantic delta history and completion origins | Protocol state for later requests. Four semantic revisions per document bound history. A missing baseline falls back to a full response. |

## Local checks

With the bundled data available through SALP_BEDROCK_DATA, run the following
in a release-like profile. Use the same hardware, data and build profile
and alternate baseline and candidate processes. Keep builds outside timing
windows. The allocation probe includes worker activity and counts requested
bytes. Its live count excludes allocations made outside Rust's global allocator.
Measure process RSS separately.

```sh
cargo run --locked --profile fast-release -p salp_lsp --example revision_cost
cargo run --locked --profile fast-release -p salp_lsp --example startup_activation -- 50000
BURST=1 RESOLVE=1 TRACE=1 OBS=1 cargo run --locked --profile fast-release -p salp_lsp --example typing_latency -- 1500 400
cargo bench --locked --profile fast-release -p salp_lsp --bench lsp_latency
```

Compare completion traces byte for byte and report p50, p95 and maxima.
Process-wide instruction counts include parsing replies and writing traces.
Use separate counters around change, completion and resolve to attribute
CPU work. The idle probe checks scheduling and allocations. It cannot establish OS
wake frequency. Server timings alone cannot establish next-frame rendering.
