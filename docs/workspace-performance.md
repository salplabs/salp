# Opening a large workspace

A single filesystem event used to parse components on every saved metadata key while holding the root mutex. Deletion also scanned the saved map twice. The maps already order separators before every other byte. We can seek to the event, count the contiguous matches, then extract that many entries without touching a sibling. A project reset still clears the map. A real content change while a saved snapshot is held still copies that map.

The other expensive path was opening a project. Native analysis issued separate asynchronous root and file canonicalizations and a blocking read for each text file. It now overlaps two ordered batches of 256 paths through the existing shared reader. Native batches resolve the root once, share parent resolutions and check links individually, with up to four blocking tasks per operation. We still check exclusions at read time because a link or the config can change after discovery. Virtual hosts keep their 32 independent futures. The build filesystem now forwards walks with physical identities to its host instead of reconstructing them in a second pass.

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

Apple M6, macOS arm64, rustc 1.101.0, optimized fast-release binaries, two Cargo jobs. A machine-wide lock serialized the timing runs. Other jobs on the shared machine were possible. Each pair used fresh processes on the same fixture, alternating AB and BA. Values are median / nearest-rank p95 / maximum in milliseconds, except the three whole-process rows in seconds and maximum RSS in decimal MB. With fewer than 20 samples p95 equals the maximum. All samples are included. One baseline process took 23.6 seconds with spikes in unrelated CPU-only phases. The median is more informative than that tail.

### Native, 100,000 files, 500 per directory, 10 pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `config` | 0.114 / 0.246 / 0.246 | 0.119 / 3.76 / 3.76 |
| `open` | 5,135.1 / 6,192.3 / 6,192.3 | 1,618.8 / 1,879.4 / 1,879.4 |
| `warm` | 3,083.1 / 8,369.7 / 8,369.7 | 287.5 / 336.5 / 336.5 |
| `analysis` | 3.01 / 15.2 / 15.2 | 3.02 / 18.6 / 18.6 |
| `install` | 43.2 / 149.9 / 149.9 | 41.8 / 49.9 / 49.9 |
| `index` | 239.5 / 614.4 / 614.4 | 215.4 / 292.3 / 292.3 |
| `index_again` | 0.0024 / 0.00442 / 0.00442 | 0.00227 / 0.00308 / 0.00308 |
| `paths` | 2.94 / 6.38 / 6.38 | 3.05 / 4.19 / 4.19 |
| `reverse` | 23.9 / 169.0 / 169.0 | 23.3 / 26.8 / 26.8 |
| `build_reads` | 301.9 / 828.4 / 828.4 | 238.6 / 395.1 / 395.1 |
| `search_reads` | 200.7 / 426.2 / 426.2 | 138.3 / 185.5 / 185.5 |
| `search` | 2.71 / 78.2 / 78.2 | 2.93 / 3.21 / 3.21 |
| `edit` | 0.00158 / 0.00337 / 0.00337 | 0.00169 / 0.00208 / 0.00208 |
| `overlay` | 4.38 / 8.28 / 8.28 | 2.87 / 3.91 / 3.91 |
| `saved` | 0.000146 / 0.000667 / 0.000667 | 0.000208 / 0.00529 / 0.00529 |
| `overlay_held` | 2.81 / 3.52 / 3.52 | 2.13 / 3.03 / 3.03 |
| `save_held` | 2.74 / 3.71 / 3.71 | 2.47 / 3.63 / 3.63 |
| `release` | 2.55 / 3.76 / 3.76 | 2.56 / 3.48 / 3.48 |
| `save` | 0.0192 / 0.0287 / 0.0287 | 0.0049 / 0.0105 / 0.0105 |
| `watch` | 4.45 / 20.2 / 20.2 | 0.18 / 0.218 / 0.218 |
| `burst` | 502.0 / 1,477.9 / 1,477.9 | 1.38 / 2.22 / 2.22 |
| `rename` | 10.7 / 12.2 / 12.2 | 0.00675 / 0.00758 / 0.00758 |
| `delete` | 8.15 / 10.7 / 10.7 | 0.00117 / 0.00125 / 0.00125 |
| `churn` | 495.3 / 1,503.5 / 1,503.5 | 0.06 / 0.0735 / 0.0735 |
| `directory_rename` | 11 / 16.7 / 16.7 | 0.337 / 0.383 / 0.383 |
| `directory_delete` | 8.64 / 94 / 94 | 0.027 / 0.0302 / 0.0302 |
| `close` | 3.6 / 6.37 / 6.37 | 4.86 / 5.07 / 5.07 |
| `reopen` | 4,831.6 / 6,352.6 / 6,352.6 | 1,498.3 / 1,551.0 / 1,551.0 |
| `wall_s` | 15 / 23.6 / 23.6 | 4.21 / 4.93 / 4.93 |
| `user_s` | 6.94 / 8.16 / 8.16 | 2.5 / 2.85 / 2.85 |
| `system_s` | 60.2 / 62.8 / 62.8 | 18.3 / 19.8 / 19.8 |
| `max_MB` | 418.7 / 423.8 / 423.8 | 425.6 / 427.5 / 427.5 |

All 20 index fingerprints were `27f4be861e2fc159`. Counting JSON source paths alone, cold and reopened captures each require 100,000 content reads with a file stamp. Warm capture validates 100,000 stamps and can skip every payload on this unchanged fixture. The old loop issued 100,000 individual canonicalizations and 100,000 individual read or metadata requests. The new loop submits 391 groups for each stage, still checking each path. The build and search passes each submit 196 groups of up to 512 paths. These are logical request counts derived from the verified fixture sizes and code paths. The operating system reported zero block input and output operations on these cached files, which does not measure individual filesystem calls. The discovery record took 3,308,870 bytes.

The probe executable including debug information grew from 38,348,144 to 38,426,928 bytes. The process CPU totals include blocking threads. The smaller retained heap at capture did not reduce whole-process peak RSS. Close grew by about 1.3 ms and the isolated matcher median grew by 0.22 ms. The occasional config-only spike, first index and timings below a microsecond should not be read as reliable speedups. Returning hundreds of results at once can delay the first progress callback and leave more I/O in flight on early failure. Dropping a pending request revokes only its own tickets.

### Native, 1,000 files, 50 per directory, 12 pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `open` | 50.2 / 72.8 / 72.8 | 17.8 / 26.2 / 26.2 |
| `warm` | 30.2 / 71.9 / 71.9 | 3.91 / 6.96 / 6.96 |
| `watch` | 0.137 / 0.156 / 0.156 | 0.0981 / 0.125 / 0.125 |
| `burst` | 6.35 / 6.59 / 6.59 | 1.18 / 1.27 / 1.27 |
| `churn` | 5.81 / 10.5 / 10.5 | 0.0412 / 0.0437 / 0.0437 |
| `close` | 0.0471 / 0.0752 / 0.0752 | 0.0391 / 0.0443 / 0.0443 |
| `reopen` | 39.9 / 55.8 / 55.8 | 11.8 / 24.7 / 24.7 |

### Portable MemFs, 8,192 files, 128 per directory, six pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `populate` | 3.75 / 7.98 / 7.98 | 5.26 / 16.7 / 16.7 |
| `list` | 0.442 / 8.69 / 8.69 | 0.31 / 0.919 / 0.919 |
| `open` | 41.5 / 87.3 / 87.3 | 34.4 / 161.9 / 161.9 |
| `warm` | 29.8 / 34.5 / 34.5 | 23.4 / 72.8 / 72.8 |
| `watch` | 0.59 / 1.1 / 1.1 | 0.0158 / 0.0175 / 0.0175 |
| `burst` | 46 / 73.2 / 73.2 | 0.202 / 0.218 / 0.218 |
| `churn` | 49.1 / 65.6 / 65.6 | 0.0838 / 0.101 / 0.101 |
| `close` | 0.343 / 0.432 / 0.432 | 0.563 / 0.579 / 0.579 |
| `reopen` | 29.7 / 38.1 / 38.1 | 28.7 / 72.9 / 72.9 |

The MemFs population and listing code did not change. Their spread and the high capture maximum caution against extrapolating these timings to a browser.

### Web enumeration

As a separate boundary check, run the Node 26.12.1 worker probe from [the WASM branch](https://github.com/salplabs/salp/blob/85c0426b/packages/salp-wasm/bench/engine.mjs) against the checkout's existing generated workspace module, recording a second timestamp immediately before the listEntries call. Five 8,192-file runs gave 14.6 ms median for mock JS handle population and 163 ms for listing (188 ms worst). Fresh workers sharing compiled modules gave 13.1 and 109 ms (125 ms worst listing). One 100,000-file single-directory run spent 135 and 1,706 ms respectively, then 95 and 1,742 ms on reopen. WASM memory reached 42,336,256 bytes and stayed there on unregister.

These are diagnostic numbers for an existing artifact. They do not compare this patch or reproduce a real browser's storage latency. The earlier populate-and-list regression reported on #150 includes per-entry async JS iterator crossings, FsaFs handle retention, service sorting and protocol encoding. It does not exercise the native capture loop or MemFs. This change leaves that loader and enumeration bridge alone.

### Allocator sample, native 100,000 files

Each cell gives baseline → new. Deltas and peaks use bytes. The extra allocation in a synthetic edited snapshot comes from copying the retained tree shape. Text and binary payloads still share their allocations. The first index alone retained about 228 MB.

| Phase | Calls | Requested bytes | Live delta | Peak delta |
| --- | ---: | ---: | ---: | ---: |
| `config` | 30 → 30 | 2,255 → 2,255 | 718 → 718 | 1,446 → 1,446 |
| `open` | 5,794,009 → 3,620,336 | 624,678,706 → 411,342,843 | 45,562,029 → 43,457,917 | 69,113,719 → 67,006,479 |
| `warm` | 4,042,369 → 1,672,270 | 486,807,157 → 230,964,525 | 8,600,126 → 8,600,126 | 31,551,890 → 31,548,762 |
| `analysis` | 14,306 → 14,306 | 12,406,028 → 12,406,029 | 4,022,358 → 4,022,358 | 4,022,390 → 4,022,390 |
| `install` | 338,887 → 338,885 | 76,132,348 → 76,132,937 | 29,946,487 → 29,947,148 | 32,771,585 → 32,771,585 |
| `index` | 6,331,843 → 6,331,895 | 496,089,010 → 496,114,456 | 228,042,095 → 228,067,255 | 228,783,576 → 228,808,736 |
| `index_again` | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 |
| `paths` | 66 → 21 | 12,058,530 → 9,464,290 | 6,029,312 → 5,532,160 | 6,029,312 → 5,532,160 |
| `reverse` | 122 → 92 | 14,644,886 → 13,099,190 | 5,960,508 → 5,587,644 | 6,307,128 → 5,934,264 |
| `build_reads` | 1,334,424 → 931,419 | 136,341,374 → 119,435,606 | 0 → 0 | 212,144 → 184,288 |
| `search_reads` | 622,678 → 322,482 | 69,497,084 → 58,097,084 | 0 → 0 | 210,536 → 182,888 |
| `search` | 6,177 → 6,580 | 18,242,141 → 18,300,861 | 94,104 → 94,744 | 9,857,844 → 9,860,308 |
| `edit` | 5 → 5 | 1,143 → 1,143 | 1,143 → 1,143 | 1,143 → 1,143 |
| `overlay` | 115,945 → 116,664 | 11,891,121 → 12,292,145 | 11,891,091 → 12,292,115 | 11,891,091 → 12,292,115 |
| `saved` | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 |
| `overlay_held` | 115,945 → 116,664 | 11,891,121 → 12,292,145 | 11,891,091 → 12,292,115 | 11,891,091 → 12,292,115 |
| `save_held` | 116,086 → 116,666 | 11,907,671 → 12,292,199 | 11,891,085 → 12,292,109 | 11,891,145 → 12,292,169 |
| `release` | 0 → 0 | 0 → 0 | -23,782,270 → -24,584,318 | 0 → 0 |
| `save` | 142 → 3 | 16,588 → 92 | 8 → 8 | 3,134 → 92 |
| `watch` | 35 → 20 | 2,147 → 1,739 | 86 → 86 | 1,115 → 737 |
| `burst` | 1,230 → 845 | 142,017 → 123,193 | 1,632 → 0 | 53,239 → 49,613 |
| `rename` | 143 → 4 | 16,576 → 80 | -111 → -111 | 2,961 → 30 |
| `delete` | 1 → 1 | 13 → 13 | -37 → -37 | 13 → 13 |
| `churn` | 9,216 → 320 | 1,061,474 → 5,730 | 0 → 0 | 3,134 → 76 |
| `directory_rename` | 72,083 → 2,585 | 8,343,682 → 96,866 | -113,904 → -104,976 | 18 → 18 |
| `directory_delete` | 1 → 1 | 8 → 8 | -67,664 → -68,848 | 8 → 8 |
| `close` | 0 → 0 | 0 → 0 | -42,879,537 → -40,817,665 | 0 → 0 |
| `reopen` | 4,280,968 → 2,107,753 | 499,616,625 → 285,865,791 | 45,905,820 → 43,495,836 | 68,857,584 → 66,444,472 |

## Ownership and cache inventory

Here N counts retained files, D directories, K affected paths and B source bytes. Costs include the lengths of compared or copied paths. No new cache or external library is required.

| State and owner | Key, lifetime and invalidation | Cost and remaining work |
| --- | --- | --- |
| Service WorkspaceRoots, ArtifactRoots and Speculations | Host-admitted identity, weak references. Last consumer releases the owner. Registry lookup sweeps dead entries. | O(roots) sweep, ordered lookup. Stale weak keys live until the next lookup. |
| WorkspaceSources saved map and stamps | Canonical PathKey per root. Saves replace text and clear stamps. Watch notifications revoke stamps even at equal size and time. Unknown times force reads. Config and scope reconciliation remove excluded paths. | O(N + B) plus two copies of path text. O(log N + K) subtree invalidation. Full reconciliation still scans. Compact stamps store every u128 bit and distinguish missing time. |
| Read tickets and temporary batch state | Latest generation per canonical path. Supersession, config change, event, completion, error or cancellation retires ownership. A late read can return bytes to its caller but cannot publish them. | O(in flight), ordered lookup. Complete selections now borrow the input paths. A temporary ticket key transfers to saved metadata. |
| Editor overlays and saved snapshots | Per root, editor ID and canonical path. Replace or clear on publication and close. Immutable saved maps live until the last reader drops them. | Saved capture is one Arc increment. Overlay composition copies every B-tree node, owned path string and text or binary Arc handle, **zero payload bytes**. A retained saved reader imposes the same cost on first changed write. Equal saves now clear stamps without copying. |
| Config, SourceExclusions, PackSources, gitignore matcher and loader globs | Root config and selected config path, resolved outputs, rules and manifests. Config changes reset exclusions. Current-exclusion queries reload project rules and list outputs. Walks and loader selection hold their own policy. | Proportional to roots, rules and manifests. Shared exclusion handles avoid deep copies on reads. Synchronous saves still reconstruct config-only rules when a gitignore was loaded. |
| Discovery walk records | Per project and walk kind, version, packs, ignore fingerprint, pruned names and exclusions. Validate folder times, reject links, recent changes and untrusted timestamps. Draft views bypass base discovery records. | O(N + D) disk and JSON decode, O(D) stamp checks. Cold trust verification relists directories. A hit still reconstructs paths and must revalidate contents. |
| Native filesystem | Per-walk physical root, ancestor identities and directory paths. Per-batch parent resolution map, verified write directories and missing prefixes expire at batch end. Clones share an internal-ignore marker. OS file and directory pages outlive the session. | O(D) transient identities plus listings. Canonicalization and file opens still cost system calls. No application eviction control over OS pages. |
| Browser FsaFs | Registered root, directory handles by path and up to 8,192 discovered file handles. Mutation and stale handle failures forget affected entries. Unregister releases the host when consumers finish. | O(cached paths) space. Async iterator crossings, handle registration and encoding scale with entry count. WASM memory high water need not fall on close. |
| Build Reported and watch queue | Per-session last announced content or tombstone by path, invalidated on descendant changes and directory events. Changes are sorted and deduplicated after quiet periods of 20 or 80 ms. | O(reported paths + queued events), Arc payloads may retain old bytes. Ordered removal avoids scanning unrelated reports. Event delivery and session lifetimes are unchanged. |
| Search session and query | Revision, generation gate, current paths, selected text and request-local overlays. Revision changes invalidate all stamps. Supersession and close cancel reads. | O(N) discovery and presence set, O(N log N) ordered reconciliation, plus matching. A cached timestamp cannot skip discovery. |
| Build SourceCapture, graph and inventory | Saved and overlay text lanes, binary lanes, path fingerprints, module contents, reverse edges and checkpoints. Session mutations update dependencies and revisions, failed config restores a checkpoint. | O(files + edges + held bytes). Salsa inputs and content-keyed build results can hide full scans and hashing. Build snapshots are a separate producer. |
| ArtifactStore and analysis | Weak JSON parses keyed by checked allocation address and length. Per-editor effective outputs use tickets, config and input provenance. Salsa memos follow input revisions and database lifetime. | Retained parses and index facts can exceed source memory. A memo hit hides the initial index build. |
| LSP startup diagnostics and seed | Shared seed future per session. Persisted snapshot keyed by application version, bundle digest, URI, config and extensions. Check file stamps and captured input fingerprint, replace settled diagnostics, abort seed on close. | Up to 32 MiB decoded snapshot payload limit. Full validation still visits paths and fingerprints file bytes. |
| ModuleGraph PathTable | Canonical arena, spans, sorted and recent runs, free list and ID-indexed graph slots. Explicit release only after all references in that owner are gone. Compaction reclaims obsolete text. | O(total path bytes + allocated IDs). Bulk construction reserves known row counts. Repeated insertions into the recent run shift IDs. Release scans runs. |

## Why the boundaries remain

At this revision the production call sites of `WorkspaceSources::snapshot` read the saved revision in analysis and saved config at language binding. The owner-taking calls in workspace, service and stdio tests are under test configuration. The production overlay-composition count is therefore zero for these flows, even with an edited document. Search layers request-local overlays and speculative builds obtain the editor lane. The benchmark calls the costly branch explicitly to prevent confusing an artificial clone with production latency.

The build graph owns dense IDs. Reusing an ID while a reader still addresses the old table would alias two different files. The tests compare bulk and incremental IDs and recycle only in a separate owner while a reader holds the original. A server-wide ID would need a lifetime contract spanning saved maps, editor owners, hosts and independently dropping snapshots. Adding a second table here would keep the two ordered indexes and add another copy of every path. Directory-prefix compression could save repeated bytes, but the current borrowed contiguous path API would need reconstruction or a separate full spelling. The ordered maps already provide incremental ranges. Narrow metadata storage removes padding without reducing timestamp precision.

A shared watch stream would have to preserve different roots, draft paths, output filters, debounce deadlines and independent session shutdown. This change shares the range operation across consumers and leaves event ordering intact. Full capture and first indexing remain background work far beyond a 120 Hz frame.
