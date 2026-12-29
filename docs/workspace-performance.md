# Opening a large workspace

One filesystem event used to parse components on every saved metadata key while holding the root mutex. Deletion also scanned the saved map twice. The workspace now stores timestamps in a dense column indexed by the existing PathTable. A watch event looks up at most two ordered ranges and clears only those rows. The saved source and watcher maps use the same separator-first order to count and extract just the matching entries. Removing a path from the dense table can still shift the tail of a vector of 32-bit IDs. A real content change while a saved snapshot is held still copies that map.

Native analysis used to issue separate asynchronous root and file canonicalizations and a blocking read for each text file. It now submits 256 paths at a time through the existing shared reader. Native batches resolve the root once, share parent resolutions and check links individually, with up to four blocking tasks per operation. We still check exclusions at read time because a link or the config can change after discovery. Virtual hosts keep their sliding window of 32 independent futures. Captured paths transfer into the result map and ticket keys transfer into changed saved entries. The build filesystem forwards walks with physical identities to its host instead of reconstructing them in a second pass.

## Reproduce

From the repository root, with the Rust toolchain pinned by the checkout, run

```sh
cargo run --locked -j2 --profile fast-release -p salp_bedrock_bundle --bin package_bedrock_data
cargo build --locked -j2 --profile fast-release -p salp_analysis --example workspace_open
probe=target/fast-release/examples/workspace_open
"$probe" 100000 500 seed
sleep 3
INDEX=1 /usr/bin/time -l "$probe" 100000 500
INDEX=1 COUNT_HEAP=1 "$probe" 100000 500
"$probe" 1000 50
MEM=1 "$probe" 8192 128
```

The two arguments are file count and files per directory. Each generated fixture in `target/workspace-fixture-COUNT-WIDTH` contains that many distinct minified entity JSON files plus config. Seeding and waiting for the two-second directory timestamp margin are outside measurement. Remove the generated directory to regenerate. The probe clears only its discovery record before each run. Keep both binaries and run from the same directory. To obtain the baseline, copy the example alone into the same location on 66064375 and build with the same flags.

- **Config** measures the initial config-only capture. **Open** calls the full production `salp_analysis::capture`, including discovery, writing the walk record, extension and script checks, reads, conversion and sorting. Cold means a new owner and no discovery record. OS pages can be warm. **Warm** repeats on the same owner with the first result held and asserts equality. **Reopen** creates a fresh owner with the disk record after closing the old one.
- **Install** and **index** use the actual analysis database. The second index access exercises memoization. Build reads go through the saved filesystem, search reads through the 512-file discovered-path batches, then a case-sensitive absent literal runs through snapshot search. These isolate source access. They omit transforms, service search reconciliation, protocol traffic, diagnostics and UI rendering.
- **Edit** publishes one owner overlay. **Overlay** captures that owner alone, **saved** captures the saved map, **overlay_held** repeats while the saved snapshot is live. **Save_held** updates the saved text under both readers. **Release** drops those readers. **Save** updates again without them.
- **Watch** invalidates one path and rereads the real file. **Burst** invalidates 128 paths separately and rereads them in one batch. Rename, delete, 64 create/delete pairs and a directory move and removal replay source-owner events, without modifying fixture files. This measures application of changes, excluding notification delivery, debounce and physical moves. **Close** drops the saved filesystem, owner and path list. Timings for returned objects end at return, with disposal separate. Whole-process time includes all drops.
- CSV times are nanoseconds. Allocation counting is a separate run. The system allocator wrapper counts allocation and reallocation requests, requested bytes, net live bytes and high water above the phase's initial live bytes, including worker threads. These are allocator requests, independent of OS page residency. A negative delta means the phase released memory.

## Measurements

Apple M6, macOS arm64, rustc 1.101.0, optimized fast-release binaries, two Cargo jobs. A machine-wide lock serialized the timing runs. Other jobs on the shared machine were possible. Each pair used fresh processes on the same fixture, alternating AB and BA. Values are median / nearest-rank p95 / maximum in milliseconds, except the three whole-process rows in seconds and maximum RSS in decimal MB. With fewer than 20 samples p95 equals the maximum. All samples are included. Other compiler jobs overlapped some samples. The large swings in unchanged CPU-only phases make small differences and isolated tail values inconclusive.

### Native, 100,000 files, 500 per directory, 10 pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `config` | 0.106 / 0.121 / 0.121 | 0.0978 / 0.122 / 0.122 |
| `open` | 5,051.9 / 6,165.9 / 6,165.9 | 1,172.2 / 2,076.6 / 2,076.6 |
| `warm` | 2,743.2 / 3,330.3 / 3,330.3 | 294.8 / 389.4 / 389.4 |
| `analysis` | 2.87 / 13.4 / 13.4 | 2.74 / 3 / 3 |
| `install` | 44.2 / 53.7 / 53.7 | 42.5 / 51.8 / 51.8 |
| `index` | 215.4 / 372.7 / 372.7 | 207.5 / 255.8 / 255.8 |
| `index_again` | 0.00196 / 0.00246 / 0.00246 | 0.00217 / 0.00292 / 0.00292 |
| `paths` | 3.04 / 3.89 / 3.89 | 2.97 / 3.48 / 3.48 |
| `reverse` | 23.5 / 30.4 / 30.4 | 2.71 / 3.35 / 3.35 |
| `build_reads` | 238.0 / 324.7 / 324.7 | 213.6 / 310.4 / 310.4 |
| `search_reads` | 149.1 / 210.0 / 210.0 | 120.6 / 176.1 / 176.1 |
| `search` | 2.64 / 3.4 / 3.4 | 2.48 / 2.65 / 2.65 |
| `edit` | 0.00169 / 0.00221 / 0.00221 | 0.00181 / 0.00187 / 0.00187 |
| `overlay` | 3.72 / 4.81 / 4.81 | 2.69 / 3.16 / 3.16 |
| `saved` | 8.4e-05 / 0.000334 / 0.000334 | 0.000146 / 0.0005 / 0.0005 |
| `overlay_held` | 2.42 / 3.38 / 3.38 | 1.95 / 2.37 / 2.37 |
| `save_held` | 2.56 / 3.59 / 3.59 | 2.69 / 3.12 / 3.12 |
| `release` | 2.47 / 3.57 / 3.57 | 1.84 / 2.1 / 2.1 |
| `save` | 0.0195 / 0.0268 / 0.0268 | 0.00535 / 0.00779 / 0.00779 |
| `watch` | 4.34 / 4.97 / 4.97 | 0.155 / 0.199 / 0.199 |
| `burst` | 468.1 / 520.6 / 520.6 | 1.19 / 2.29 / 2.29 |
| `rename` | 9.07 / 11 / 11 | 0.0124 / 0.0172 / 0.0172 |
| `delete` | 7.18 / 9.93 / 9.93 | 0.00123 / 0.00137 / 0.00137 |
| `churn` | 463.7 / 540.5 / 540.5 | 0.0768 / 0.0798 / 0.0798 |
| `directory_rename` | 9.88 / 11.1 / 11.1 | 0.393 / 0.432 / 0.432 |
| `directory_delete` | 6.9 / 8.53 / 8.53 | 0.028 / 0.029 / 0.029 |
| `close` | 3.05 / 3.73 / 3.73 | 2.29 / 2.8 / 2.8 |
| `reopen` | 4,269.4 / 6,012.1 / 6,012.1 | 1,051.2 / 1,897.6 / 1,897.6 |
| `wall_s` | 14.6 / 17.4 / 17.4 | 3.25 / 5.33 / 5.33 |
| `user_s` | 6.8 / 7.24 / 7.24 | 2.33 / 2.59 / 2.59 |
| `system_s` | 63.7 / 66.4 / 66.4 | 8.09 / 13.9 / 13.9 |
| `max_MB` | 431.0 / 432.7 / 432.7 | 420.7 / 422.0 / 422.0 |

All 20 index fingerprints were `27f4be861e2fc159`. Counting JSON source paths alone, cold and reopened captures each require 100,000 content reads with a file stamp. Warm capture validates 100,000 stamps and can skip every payload on this unchanged fixture. The old loop issued 100,000 individual canonicalizations and 100,000 individual read or metadata requests. The new loop submits 391 groups for each nonempty stage, still checking each path. The build and search passes each submit 196 groups of up to 512 paths. These are logical request counts derived from the verified fixture sizes and code paths. The operating system reported zero block input and output operations on these cached files, which does not measure individual filesystem calls. The discovery record took 3,308,870 bytes.

The probe executable including debug information shrank from 38,348,144 to 38,308,672 bytes. Its Mach-O text segment shrank by 16,384 bytes. These sizes cover the probe, not the packaged application. The process CPU totals include blocking threads. The retained-reader save median rose from 2.56 to 2.69 ms, though its worst time fell from 3.59 to 3.12 ms. Saved snapshot, edit and repeat index timings also rose by fractions of a microsecond. Returning hundreds of results at once can delay the first progress callback and leave more I/O in flight on early failure. Dropping a pending request revokes only its own tickets.

### Native, 1,000 files, 50 per directory, 12 pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `open` | 40.6 / 55.7 / 55.7 | 17.5 / 26.8 / 26.8 |
| `warm` | 34.5 / 53.4 / 53.4 | 5.26 / 5.56 / 5.56 |
| `watch` | 0.138 / 0.25 / 0.25 | 0.0923 / 0.111 / 0.111 |
| `burst` | 6.42 / 10.1 / 10.1 | 1.24 / 1.34 / 1.34 |
| `churn` | 6.04 / 9.49 / 9.49 | 0.0524 / 0.0609 / 0.0609 |
| `close` | 0.0482 / 0.0583 / 0.0583 | 0.0261 / 0.0295 / 0.0295 |
| `reopen` | 47.3 / 98.5 / 98.5 | 13.6 / 14.9 / 14.9 |

### Portable MemFs, 8,192 files, 128 per directory, six pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `populate` | 3.14 / 3.63 / 3.63 | 3.08 / 5.22 / 5.22 |
| `list` | 0.23 / 0.364 / 0.364 | 0.23 / 0.294 / 0.294 |
| `open` | 23.2 / 26.5 / 26.5 | 20.3 / 22.5 / 22.5 |
| `warm` | 21.7 / 23.5 / 23.5 | 19.2 / 20.6 / 20.6 |
| `watch` | 0.279 / 0.329 / 0.329 | 0.00496 / 0.017 / 0.017 |
| `burst` | 34.7 / 35.6 / 35.6 | 0.153 / 0.296 / 0.296 |
| `churn` | 36.1 / 36.7 / 36.7 | 0.0593 / 0.109 / 0.109 |
| `close` | 0.252 / 0.33 / 0.33 | 0.161 / 0.32 / 0.32 |
| `reopen` | 23.1 / 25.6 / 25.6 | 19.9 / 23.2 / 23.2 |

MemFs population and listing were unchanged in code. These timings omit JS handle and protocol costs, so they cannot predict browser performance.

### Lost watcher events

On macOS, 12 of 32 fresh processes running the existing `events_of_reported_saves_and_outputs_are_no_news` test echoed the local save before the rescan fix. In a separate instrumented set, all eight failures contained a lost-event marker with the parent directory and both file paths. That branch bypassed the ordinary check for an already reported save. With the fix, 32 of 32 fresh processes passed. A deterministic test also injects the root marker, verifies identical bytes are suppressed, then changes the same file to different bytes of the same length and confirms the next build picks up an unreported sibling too. Unknown paths, directories and failed reads remain visible.

### Web enumeration

As a separate boundary check, run the Node 26.12.1 worker probe from [the WASM branch](https://github.com/salplabs/salp/blob/85c0426b/packages/salp-wasm/bench/engine.mjs) against the checkout's existing generated workspace module, recording a second timestamp immediately before the listEntries call. Five 8,192-file runs gave 14.6 ms median for mock JS handle population and 163 ms for listing (188 ms worst). Fresh workers sharing compiled modules gave 13.1 and 109 ms (125 ms worst listing). One 100,000-file single-directory run spent 135 and 1,706 ms respectively, then 95 and 1,742 ms on reopen. WASM memory reached 42,336,256 bytes and stayed there on unregister.

These are diagnostic numbers for an existing artifact. They do not compare this patch or reproduce a real browser's storage latency. The earlier populate-and-list regression reported on #150 includes per-entry async JS iterator crossings, FsaFs handle retention, service sorting and protocol encoding. It does not exercise the native capture loop or MemFs. This change leaves that loader and enumeration bridge alone.

### Allocator sample, native 100,000 files

Each cell gives baseline → new. Deltas and peaks use bytes. Ordered batches leave a different B-tree shape. Copying that tree for the synthetic edited snapshot or the first changed save under a retained reader costs about 0.4 MB extra. Burst scratch space also grew by about 14 KB. Text and binary payloads still share their allocations. The first index alone retained about 228 MB. The matcher requested 0.49 MB more in this allocation sample despite a lower median wall time.

| Phase | Calls | Requested bytes | Live delta | Peak delta |
| --- | ---: | ---: | ---: | ---: |
| `config` | 30 → 30 | 2,255 → 2,255 | 718 → 718 | 1,446 → 1,446 |
| `open` | 5,794,009 → 3,401,183 | 624,678,706 → 410,639,349 | 45,562,029 → 41,373,627 | 69,113,719 → 58,174,693 |
| `warm` | 4,042,369 → 1,570,466 | 486,807,157 → 219,118,086 | 8,600,126 → 8,600,994 | 31,551,890 → 25,402,134 |
| `analysis` | 14,306 → 14,306 | 12,406,028 → 12,406,029 | 4,022,358 → 4,022,358 | 4,022,390 → 4,022,390 |
| `install` | 338,887 → 338,887 | 76,132,348 → 76,132,971 | 29,946,487 → 29,347,134 | 32,771,585 → 32,171,585 |
| `index` | 6,331,843 → 6,331,917 | 496,089,010 → 496,130,203 | 228,042,095 → 228,076,264 | 228,783,576 → 228,817,745 |
| `index_again` | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 |
| `paths` | 66 → 21 | 12,058,530 → 9,464,290 | 6,029,312 → 5,532,160 | 6,029,312 → 5,532,160 |
| `reverse` | 122 → 21 | 14,644,886 → 9,464,290 | 5,960,508 → 5,532,160 | 6,307,128 → 5,532,160 |
| `build_reads` | 1,334,424 → 931,000 | 136,341,374 → 119,353,146 | 0 → 0 | 212,144 → 184,288 |
| `search_reads` | 622,678 → 322,090 | 69,497,084 → 58,016,528 | 0 → 0 | 210,536 → 182,888 |
| `search` | 6,177 → 8,627 | 18,242,141 → 18,734,525 | 94,104 → 94,744 | 9,857,844 → 9,869,124 |
| `edit` | 5 → 5 | 1,143 → 1,143 | 1,143 → 1,143 | 1,143 → 1,143 |
| `overlay` | 115,945 → 116,669 | 11,891,121 → 12,294,865 | 11,891,091 → 12,294,835 | 11,891,091 → 12,294,835 |
| `saved` | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 |
| `overlay_held` | 115,945 → 116,669 | 11,891,121 → 12,294,865 | 11,891,091 → 12,294,835 | 11,891,091 → 12,294,835 |
| `save_held` | 116,086 → 116,671 | 11,907,671 → 12,294,919 | 11,891,085 → 12,294,859 | 11,891,145 → 12,294,919 |
| `release` | 0 → 0 | 0 → 0 | -23,782,270 → -24,589,758 | 0 → 0 |
| `save` | 142 → 3 | 16,588 → 92 | 8 → 8 | 3,134 → 92 |
| `watch` | 35 → 19 | 2,147 → 1,709 | 86 → 56 | 1,115 → 737 |
| `burst` | 1,230 → 822 | 142,017 → 108,273 | 1,632 → 0 | 53,239 → 66,896 |
| `rename` | 143 → 5 | 16,576 → 96 | -111 → -65 | 2,961 → 46 |
| `delete` | 1 → 1 | 13 → 13 | -37 → -37 | 13 → 13 |
| `churn` | 9,216 → 320 | 1,061,474 → 5,730 | 0 → 0 | 3,134 → 76 |
| `directory_rename` | 72,083 → 2,592 | 8,343,682 → 101,026 | -113,904 → -32,152 | 18 → 2,050 |
| `directory_delete` | 1 → 1 | 8 → 8 | -67,664 → -68,944 | 8 → 8 |
| `close` | 0 → 0 | 0 → 0 | -42,879,537 → -38,207,360 | 0 → 0 |
| `reopen` | 4,280,968 → 1,889,835 | 499,616,625 → 285,210,991 | 45,905,820 → 40,760,933 | 68,857,584 → 57,562,073 |

## Ownership and cache inventory

Here N counts retained files, D directories, K affected paths and B source bytes. Costs include the lengths of compared or copied paths. No new cache or external library is required.

| State and owner | Key, lifetime and invalidation | Cost and remaining work |
| --- | --- | --- |
| Service WorkspaceRoots, ArtifactRoots and Speculations | Host-admitted identity, weak references. Last consumer releases the owner. Registry lookup sweeps dead entries. | O(roots) sweep, ordered lookup. Stale weak keys live until the next lookup. |
| WorkspaceSources saved map and stamps | Canonical PathKey per root. Saves replace text and clear stamps. Watch notifications revoke stamps even at equal size and time. Unknown times force reads. Config and scope reconciliation remove excluded paths. | O(N + B) plus owned source keys and a contiguous arena of metadata paths. O(log N + K) subtree invalidation. Full reconciliation still scans. Compact stamps store every u128 bit and distinguish missing time. Reused slots are overwritten before lookup. Capacity can track the high water until reset or close. |
| Read tickets and temporary batch state | Latest generation per canonical path. Supersession, config change, event, completion, error or cancellation retires ownership. A late read can return bytes to its caller but cannot publish them. | O(in flight), ordered lookup. Complete selections now borrow the input paths. A temporary ticket key transfers to a changed saved source. A batch of stamp hits retires the tickets without republishing sources, except when config needs refreshing. |
| Editor overlays and saved snapshots | Per root, editor ID and canonical path. Replace or clear on publication and close. Immutable saved maps live until the last reader drops them. | Saved capture is one Arc increment. Overlay composition copies every B-tree node, owned path string and text or binary Arc handle, **zero payload bytes**. A retained saved reader imposes the same cost on first changed write. Equal saves now clear stamps without copying. |
| Config, SourceExclusions, PackSources, gitignore matcher and loader globs | Root config and selected config path, resolved outputs, rules and manifests. Config changes reset exclusions. Current-exclusion queries reload project rules and list outputs. Walks and loader selection hold their own policy. | Proportional to roots, rules and manifests. Shared exclusion handles avoid deep copies on reads. Synchronous saves still reconstruct config-only rules when a gitignore was loaded. |
| Discovery walk records | Per project and walk kind, version, packs, ignore fingerprint, pruned names and exclusions. Validate folder times, reject links, recent changes and untrusted timestamps. Draft views bypass base discovery records. | O(N + D) disk and JSON decode, O(D) stamp checks. Cold trust verification relists directories. A hit still reconstructs paths and must revalidate contents. |
| Native filesystem | Per-walk physical root, ancestor identities and directory paths. Per-batch parent resolution map, verified write directories and missing prefixes expire at batch end. Clones share an internal-ignore marker. OS file and directory pages outlive the session. | O(D) transient identities plus listings. Canonicalization and file opens still cost system calls. No application eviction control over OS pages. |
| Browser FsaFs | Registered root, directory handles by path and up to 8,192 discovered file handles. Mutation and stale handle failures forget affected entries. Unregister releases the host when consumers finish. | O(cached paths) space. Async iterator crossings, handle registration and encoding scale with entry count. WASM memory high water need not fall on close. |
| Build Reported and watch queue | Per-session last announced content or tombstone by path, invalidated on descendant changes and directory events. Changes are sorted and deduplicated after quiet periods of 20 or 80 ms. | O(reported paths + queued events), Arc payloads may retain old bytes. Ordered removal avoids scanning unrelated reports. A lost batch forces refresh. It also checks named previously reported saves against disk to avoid echoing the editor’s own write. This adds one read per such file in a lost batch. |
| Search session and query | Revision, generation gate, current paths, selected text and request-local overlays. Revision changes invalidate all stamps. Supersession and close cancel reads. | O(N) discovery and presence set, O(N log N) ordered reconciliation, plus matching. A cached timestamp cannot skip discovery. |
| Build SourceCapture, graph and inventory | Saved and overlay text lanes, binary lanes, path fingerprints, module contents, reverse edges and checkpoints. Session mutations update dependencies and revisions, failed config restores a checkpoint. | O(files + edges + held bytes). Salsa inputs and content-keyed build results can hide full scans and hashing. Build snapshots are a separate producer. |
| ArtifactStore and analysis | Weak JSON parses keyed by checked allocation address and length. Per-editor effective outputs use tickets, config and input provenance. Salsa memos follow input revisions and database lifetime. | Retained parses and index facts can exceed source memory. A memo hit hides the initial index build. |
| LSP startup diagnostics and seed | Shared seed future per session. Persisted snapshot keyed by application version, bundle digest, URI, config and extensions. Check file stamps and captured input fingerprint, replace settled diagnostics, abort seed on close. | Up to 32 MiB decoded snapshot payload limit. Full validation still visits paths and fingerprints file bytes. |
| ModuleGraph PathTable | Canonical arena, spans, sorted and recent runs, free list and ID-indexed graph slots. Explicit release only after all references in that owner are gone. Compaction reclaims obsolete text. | O(total path bytes + allocated IDs). Bulk construction reserves known row counts and accepts increasing or decreasing canonical paths in linear time. A duplicate, alias or change of direction falls back to incremental insertion. Repeated insertions into the recent run shift IDs. Bulk release scans runs. Exact and subtree release search both runs and shift the suffix of each affected vector. At least 4 KiB of garbage occupying half the arena triggers compaction. |

## Why the boundaries remain

At this revision the production call sites of `WorkspaceSources::snapshot` read the saved revision in analysis and saved config at language binding. The owner-taking calls in workspace, service and stdio tests are under test configuration. The production overlay-composition count is therefore zero for these flows, even with an edited document. Search layers request-local overlays and speculative builds obtain the editor lane. The benchmark calls the costly branch explicitly to prevent confusing an artificial clone with production latency.

The build graph and saved metadata each own their IDs. The workspace replaces its metadata tree with PathTable and a dense vector. Metadata IDs never leave the mutex, including across awaits. Reads hold path and generation instead. A retained snapshot still owns independent immutable keys and Arc handles. Tests cover two ordered runs, Unicode and case, name-prefixed siblings, compaction, slot reuse and a retained reader. A server-wide ID would need a lifetime contract spanning saved maps, editor owners, hosts and independently dropping snapshots. Directory-prefix compression could save repeated bytes, but the borrowed contiguous path API would need reconstruction or another full spelling.

A shared watch stream would have to preserve different roots, draft paths, output filters, debounce deadlines and independent session shutdown. This change shares the range operation across consumers and leaves event ordering intact. Full capture and first indexing remain background work far beyond a 120 Hz frame.
