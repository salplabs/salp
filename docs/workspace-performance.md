# Opening a large workspace

A save used to scan every saved timestamp under the root mutex. With an old snapshot held, changing a file also copied all the path strings and source handles. Saved files now occupy sorted pages of up to 128 entries. A separate column of timestamps uses the same page and row positions. A watch update searches the page boundaries, then the affected rows. A retained reader shares the unchanged pages. Whole-page deletion drops handles in one range, and only partial boundary pages may need copying. The ticket and watcher maps use the same separator-first path order to extract just the matching entries.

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

Apple M6, macOS arm64, rustc 1.101.0, optimized fast-release binaries, two Cargo jobs. A machine-wide lock serialized the timing runs. Other jobs on the shared machine were possible. Each pair used fresh processes on the same fixture, alternating AB and BA. Values are median / nearest-rank p95 / maximum in milliseconds, except the three whole-process rows in seconds and maximum RSS in decimal MB. Each p95 is the nineteenth value in ascending order. All samples are included. Other compiler jobs overlapped some samples. The large swings in unchanged CPU-only phases make small differences and isolated tail values inconclusive.

### Native, 100,000 files, 500 per directory, 20 pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `config` | 0.197 / 2.33 / 2.5 | 0.131 / 4.3 / 5.64 |
| `open` | 4,908.7 / 6,942.0 / 16,846.8 | 2,186.7 / 3,523.6 / 3,791.3 |
| `warm` | 3,275.7 / 11,420.4 / 12,962.8 | 520.8 / 955.8 / 1,065.5 |
| `analysis` | 5.26 / 19.5 / 19.7 | 3.92 / 20 / 24.6 |
| `install` | 73.4 / 322.1 / 329.4 | 57.4 / 110.8 / 115.8 |
| `index` | 374.0 / 1,243.9 / 1,358.8 | 316.3 / 661.7 / 1,555.8 |
| `index_again` | 0.00269 / 0.004 / 0.0055 | 0.00246 / 0.00387 / 0.00775 |
| `paths` | 4.92 / 23.7 / 58.6 | 3.65 / 8.87 / 9.3 |
| `reverse` | 40.1 / 194.1 / 208.7 | 3.66 / 8.06 / 38.3 |
| `build_reads` | 522.4 / 1,974.4 / 1,999.2 | 410.5 / 750.2 / 783.0 |
| `search_reads` | 305.5 / 1,180.3 / 1,214.8 | 179.3 / 424.2 / 500.6 |
| `search` | 3.97 / 19.9 / 22.8 | 2.38 / 7.29 / 24.8 |
| `edit` | 0.00219 / 0.00471 / 0.00588 | 0.00173 / 0.00654 / 0.0127 |
| `overlay` | 5.29 / 13.6 / 18.1 | 0.0101 / 0.0164 / 0.019 |
| `saved` | 0.000313 / 0.000917 / 0.00142 | 4.1e-05 / 8.3e-05 / 0.000125 |
| `overlay_held` | 4.56 / 21.6 / 24.2 | 0.00394 / 0.00604 / 0.00621 |
| `save_held` | 4.84 / 17.4 / 24.6 | 0.0061 / 0.00954 / 0.0103 |
| `release` | 3.83 / 11.9 / 22 | 0.005 / 0.00979 / 0.0197 |
| `save` | 0.0297 / 0.092 / 0.0983 | 0.000916 / 0.00154 / 0.003 |
| `watch` | 7.96 / 29.9 / 35.5 | 0.216 / 2.28 / 15.9 |
| `burst` | 881.3 / 3,916.4 / 4,390.6 | 2.14 / 4.72 / 16.9 |
| `rename` | 17.4 / 66.9 / 97.1 | 0.0069 / 0.0173 / 0.0187 |
| `delete` | 10.6 / 68.2 / 80.1 | 0.000708 / 0.00142 / 0.00187 |
| `churn` | 813.4 / 3,910.3 / 4,271.6 | 0.0505 / 0.0678 / 0.0695 |
| `directory_rename` | 13.3 / 69 / 83 | 0.285 / 0.375 / 0.381 |
| `directory_delete` | 10.4 / 49.6 / 54.5 | 0.0107 / 0.0152 / 0.0152 |
| `close` | 4.7 / 19.8 / 26.1 | 2.84 / 3.9 / 3.95 |
| `reopen` | 4,563.7 / 15,265.9 / 16,004.1 | 2,032.4 / 3,312.3 / 3,357.1 |
| `wall_s` | 16.9 / 49 / 304.1 | 6.17 / 10.4 / 11.2 |
| `user_s` | 8.37 / 31.1 / 37.2 | 2.92 / 3.74 / 3.91 |
| `system_s` | 60 / 141.6 / 205.5 | 11.8 / 17.7 / 18.4 |
| `max_MB` | 422.3 / 432.7 / 433.1 | 398.5 / 400.2 / 400.8 |

All reported native medians improved. Open, warm capture, reopen, both saves, watch, burst, close and peak RSS improved in each of the 20 large pairs. The earlier implementation at cecf21c measured 420.7 MB median peak RSS in a separate series against a 431 MB baseline. Use the paired figures above for the current comparison. One baseline process took 304 seconds of wall time, far longer than its phase timings. We kept it in the table. Config, analysis initialization and overlay publication have worse p95s, and several maxima increased. Watch and burst still exceed 8.33 ms in the worst case.

All 40 index fingerprints were `27f4be861e2fc159`. Counting JSON source paths alone, cold and reopened captures each require 100,000 content reads with a file stamp. Warm capture validates 100,000 stamps and can skip every payload on this unchanged fixture. The old loop issued 100,000 individual canonicalizations and 100,000 individual read or metadata requests. The new loop submits 391 groups for each nonempty stage, still checking each path. The build and search passes each submit 196 groups of up to 512 paths. These are logical request counts derived from the verified fixture sizes and code paths. The operating system reported zero block input and output operations on these cached files, which does not measure individual filesystem calls. The discovery record took 3,308,870 bytes.

The probe executable including debug information shrank from 38,348,144 to 38,300,720 bytes. Its Mach-O text segment shrank by 16,384 bytes. These figures cover the probe. They cannot establish a change to the packaged application size. Process CPU totals include blocking threads. Returning hundreds of results at once can delay the first progress callback and leave more I/O in flight on early failure. Dropping a pending request revokes only its own tickets.

### Native, 1,000 files, 50 per directory, 20 pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `open` | 51.3 / 60.4 / 86 | 14.8 / 29.4 / 29.5 |
| `warm` | 36.2 / 55.6 / 58.7 | 4.97 / 8.43 / 8.57 |
| `watch` | 0.135 / 0.3 / 0.324 | 0.0835 / 0.158 / 0.16 |
| `burst` | 5.96 / 11.6 / 12.1 | 1.13 / 1.76 / 1.8 |
| `churn` | 5.98 / 11.3 / 11.3 | 0.0284 / 0.0542 / 0.0605 |
| `close` | 0.0496 / 0.0772 / 0.0795 | 0.0246 / 0.0456 / 0.0477 |
| `reopen` | 43.2 / 56.8 / 67.5 | 10.6 / 20.2 / 23.7 |

### Portable MemFs, 8,192 files, 128 per directory, 20 pairs

| Phase | 66064375 | This change |
| --- | ---: | ---: |
| `populate` | 3.19 / 6.17 / 6.21 | 3.88 / 6.16 / 6.17 |
| `list` | 0.268 / 0.584 / 0.601 | 0.296 / 0.605 / 0.617 |
| `open` | 32.4 / 43.7 / 48.1 | 27 / 33.7 / 36.4 |
| `warm` | 28.9 / 40.1 / 41.4 | 25.1 / 33.6 / 37.1 |
| `watch` | 0.773 / 0.824 / 0.841 | 0.0091 / 0.0143 / 0.0192 |
| `burst` | 49.8 / 68.1 / 68.9 | 0.162 / 0.233 / 0.233 |
| `churn` | 49.7 / 65.7 / 85.5 | 0.0381 / 0.0523 / 0.0941 |
| `close` | 0.332 / 0.473 / 0.512 | 0.192 / 0.283 / 0.285 |
| `reopen` | 30.2 / 41.2 / 41.4 | 25.2 / 34 / 35.9 |

MemFs population and listing had higher medians. These operations precede workspace capture and their code is unchanged. Within each pair, the median ratio of new time to baseline was 1.024 for population and 0.962 for listing. The new binary won 9 and 12 of 20 pairs respectively. This leaves the small setup differences unresolved. These timings omit JS handle and protocol costs, so they cannot predict browser performance.

### Lost watcher events

On macOS, 12 of 32 fresh processes running the existing `events_of_reported_saves_and_outputs_are_no_news` test echoed the local save before the rescan fix. In a separate instrumented set, all eight failures contained a lost-event marker with the parent directory and both file paths. That branch bypassed the ordinary check for an already reported save. With the fix, 32 of 32 fresh processes passed. A deterministic test also injects the root marker, verifies identical bytes are suppressed, then changes the same file to different bytes of the same length and confirms the next build picks up an unreported sibling too. Unknown paths, directories and failed reads remain visible.

### Web enumeration

As a separate boundary check, run the Node 26.12.1 worker probe from [the WASM branch](https://github.com/salplabs/salp/blob/85c0426b/packages/salp-wasm/bench/engine.mjs) against the checkout's existing generated workspace module, recording a second timestamp immediately before the listEntries call. Five 8,192-file runs gave 14.6 ms median for mock JS handle population and 163 ms for listing (188 ms worst). Fresh workers sharing compiled modules gave 13.1 and 109 ms (125 ms worst listing). One 100,000-file single-directory run spent 135 and 1,706 ms respectively, then 95 and 1,742 ms on reopen. WASM memory reached 42,336,256 bytes and stayed there on unregister.

These are diagnostic numbers for an existing artifact. They do not compare this patch or reproduce a real browser's storage latency. The earlier populate-and-list regression reported on #150 includes per-entry async JS iterator crossings, FsaFs handle retention, service sorting and protocol encoding. It does not exercise the native capture loop or MemFs. This change leaves that loader and enumeration bridge alone.

### Allocator sample, native 100,000 files

Each cell gives baseline → new. Deltas and peaks use bytes. The first changed save under a retained reader requested 16,352 bytes, down from 11,907,671. Its page copy duplicates keys and Arc handles, with zero copied source payload bytes. Watch bursts omit the timestamp array when nothing has a reusable stamp. Parallel search collects matches in order in groups of 64 files, avoiding one result vector per file. The index alone retained about 228 MB in either version. Parallel allocation counts vary across runs, including activity on worker threads during short phases.

| Phase | Calls | Requested bytes | Live delta | Peak delta |
| --- | ---: | ---: | ---: | ---: |
| `config` | 30 → 30 | 2,255 → 2,255 | 718 → 718 | 1,446 → 1,446 |
| `open` | 5,794,009 → 3,396,708 | 624,678,706 → 386,887,999 | 45,562,029 → 29,134,815 | 69,113,719 → 45,935,881 |
| `warm` | 4,042,369 → 1,570,924 | 486,807,157 → 218,323,294 | 8,600,126 → 8,600,126 | 31,551,890 → 25,401,266 |
| `analysis` | 14,306 → 14,306 | 12,406,028 → 12,406,027 | 4,022,358 → 4,022,358 | 4,022,390 → 4,022,390 |
| `install` | 338,887 → 338,884 | 76,132,348 → 76,131,770 | 29,946,487 → 29,345,957 | 32,771,585 → 32,171,585 |
| `index` | 6,331,843 → 6,331,904 | 496,089,010 → 496,117,640 | 228,042,095 → 228,067,155 | 228,783,576 → 228,808,636 |
| `index_again` | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 |
| `paths` | 66 → 21 | 12,058,530 → 9,464,290 | 6,029,312 → 5,532,160 | 6,029,312 → 5,532,160 |
| `reverse` | 122 → 21 | 14,644,886 → 9,464,290 | 5,960,508 → 5,532,160 | 6,307,128 → 5,532,160 |
| `build_reads` | 1,334,424 → 931,226 | 136,341,374 → 118,555,242 | 0 → 0 | 212,144 → 180,192 |
| `search_reads` | 622,678 → 322,286 | 69,497,084 → 57,216,528 | 0 → 0 | 210,536 → 178,792 |
| `search` | 6,177 → 3,327 | 18,242,141 → 9,604,541 | 94,104 → 93,032 | 9,857,844 → 4,415,796 |
| `edit` | 5 → 5 | 1,143 → 1,143 | 1,143 → 1,143 | 1,143 → 1,143 |
| `overlay` | 115,945 → 134 | 11,891,121 → 16,440 | 11,891,091 → 16,410 | 11,891,091 → 16,410 |
| `saved` | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 |
| `overlay_held` | 115,945 → 132 | 11,891,121 → 16,328 | 11,891,091 → 16,298 | 11,891,091 → 16,298 |
| `save_held` | 116,086 → 133 | 11,907,671 → 16,352 | 11,891,085 → 16,322 | 11,891,145 → 16,352 |
| `release` | 0 → 2 | 0 → 112 | -23,782,270 → -34,508 | 0 → 0 |
| `save` | 142 → 3 | 16,588 → 126 | 8 → 72 | 3,134 → 126 |
| `watch` | 35 → 23 | 2,147 → 1,933 | 86 → 280 | 1,115 → 961 |
| `burst` | 1,230 → 821 | 142,017 → 100,889 | 1,632 → 0 | 53,239 → 49,522 |
| `rename` | 143 → 3 | 16,576 → 67 | -111 → -81 | 2,961 → 30 |
| `delete` | 1 → 1 | 13 → 13 | -37 → -37 | 13 → 13 |
| `churn` | 9,216 → 256 | 1,061,474 → 4,844 | 0 → 0 | 3,134 → 76 |
| `directory_rename` | 72,083 → 2,062 | 8,343,682 → 133,746 | -113,904 → -10,416 | 18 → 18 |
| `directory_delete` | 1 → 1 | 8 → 8 | -67,664 → -58,840 | 8 → 8 |
| `close` | 0 → 0 | 0 → 0 | -42,879,537 → -25,998,316 | 0 → 0 |
| `reopen` | 4,280,968 → 1,884,731 | 499,616,625 → 261,416,062 | 45,905,820 → 28,522,121 | 68,857,584 → 45,323,261 |

## Ownership and cache inventory

Here N counts retained files, D directories, K affected paths and B source bytes. Costs include the lengths of compared or copied paths. No new cache or external library is required.

| State and owner | Key, lifetime and invalidation | Cost and remaining work |
| --- | --- | --- |
| Service WorkspaceRoots, ArtifactRoots and Speculations | Host-admitted identity, weak references. Last consumer releases the owner. Registry lookup sweeps dead entries. | O(roots) sweep, ordered lookup. Stale weak keys live until the next lookup. |
| WorkspaceSources saved map and stamps | Canonical PathKey per root. Saves replace text and clear stamps. Watch notifications revoke stamps even at equal size and time. Unknown times force reads. Config and scope reconciliation remove excluded paths. | O(N + B) plus one set of owned keys. Stamp rows keep all timestamp bits and distinguish missing time. Subtree invalidation seeks to the first page and visits affected pages and rows. Structural changes can shift page handles. Partial deletions can leave spare page capacity. Full reconciliation still scans. |
| Read tickets and temporary batch state | Latest generation per canonical path. Supersession, config change, event, completion, error or cancellation retires ownership. A late read can return bytes to its caller but cannot publish them. | O(in flight), ordered lookup. Complete selections now borrow the input paths. A temporary ticket key transfers to a changed saved source. A batch of stamp hits retires the tickets without republishing sources, except when config needs refreshing. |
| Editor overlays and saved snapshots | Per root, editor ID and canonical path. Replace or clear on publication and close. Saved pages live until the last reader drops them. | Saved capture is one Arc increment. Editing under a retained snapshot or composing overlays copies the page directory and the keys and source handles on touched pages. Payloads stay shared. Equal saves and invalidations update only live stamps. A snapshot of every file with every file overlaid can still copy all pages. |
| Config, SourceExclusions, PackSources, gitignore matcher and loader globs | Root config and selected config path, resolved outputs, rules and manifests. Config changes reset exclusions. Current-exclusion queries reload project rules and list outputs. Walks and loader selection hold their own policy. | Proportional to roots, rules and manifests. Shared exclusion handles avoid deep copies on reads. Synchronous saves still reconstruct config-only rules when a gitignore was loaded. |
| Discovery walk records | Per project and walk kind, version, packs, ignore fingerprint, pruned names and exclusions. Validate folder times, reject links, recent changes and untrusted timestamps. Draft views bypass base discovery records. | O(N + D) disk and JSON decode, O(D) stamp checks. Cold trust verification relists directories. A hit still reconstructs paths and must revalidate contents. |
| Native filesystem | Per-walk physical root, ancestor identities and directory paths. Per-batch parent resolution map, verified write directories and missing prefixes expire at batch end. Clones share an internal-ignore marker. OS file and directory pages outlive the session. | O(D) transient identities plus listings. Canonicalization and file opens still cost system calls. No application eviction control over OS pages. |
| Browser FsaFs | Registered root, directory handles by path and up to 8,192 discovered file handles. Mutation and stale handle failures forget affected entries. Unregister releases the host when consumers finish. | O(cached paths) space. Async iterator crossings, handle registration and encoding scale with entry count. WASM memory high water need not fall on close. |
| Build Reported and watch queue | Per-session last announced content or tombstone by path, invalidated on descendant changes and directory events. Changes are sorted and deduplicated after quiet periods of 20 or 80 ms. | O(reported paths + queued events), Arc payloads may retain old bytes. Ordered removal avoids scanning unrelated reports. A lost batch forces refresh. It also checks named previously reported saves against disk to avoid echoing the editor’s own write. This adds one read per such file in a lost batch. |
| Search session and query | Revision, generation gate, current paths, selected text and request-local overlays. Revision changes invalidate all stamps. Supersession and close cancel reads. | O(N) discovery and presence set, O(N log N) ordered reconciliation, plus matching. A cached timestamp cannot skip discovery. |
| Build SourceCapture, graph and inventory | Saved and overlay text lanes, binary lanes, path fingerprints, module contents, reverse edges and checkpoints. Session mutations update dependencies and revisions, failed config restores a checkpoint. | O(files + edges + held bytes). Salsa inputs and content-keyed build results can hide full scans and hashing. One-shot build snapshots store a single sorted buffer, preserving last-write semantics for aliases. |
| ArtifactStore and analysis | Weak JSON parses keyed by checked allocation address and length. Per-editor effective outputs use tickets, config and input provenance. Salsa memos follow input revisions and database lifetime. | Retained parses and index facts can exceed source memory. A memo hit hides the initial index build. |
| LSP startup diagnostics and seed | Shared seed future per session. Persisted snapshot keyed by application version, bundle digest, URI, config and extensions. Check file stamps and captured input fingerprint, replace settled diagnostics, abort seed on close. | Up to 32 MiB decoded snapshot payload limit. Full validation still visits paths and fingerprints file bytes. |
| ModuleGraph PathTable | Canonical arena, spans, sorted and recent runs, free list and ID-indexed graph slots. Explicit release only after all references in that owner are gone. Compaction reclaims obsolete text. | O(total path bytes + allocated IDs). Bulk construction reserves known row counts and accepts increasing or decreasing canonical paths in linear time. A duplicate, alias or change of direction falls back to incremental insertion. Repeated insertions into the recent run shift IDs. Bulk release scans runs. At least 4 KiB of garbage occupying half the arena triggers compaction. |

## Why the boundaries remain

At this revision the production call sites of `WorkspaceSources::snapshot` read the saved revision in analysis and saved config at language binding. The owner-taking calls in workspace, service and stdio tests are under test configuration. The production overlay-composition count is therefore zero for these flows, even with an edited document. Search layers request-local overlays and speculative builds obtain the editor lane. The benchmark explicitly calls the owner-taking branch to separate its cost from production. The same page sharing benefits real saved readers and changed writes.

The build graph still owns stable PathTable IDs. A measured intermediate version (cecf21c) also used PathTable for saved metadata. That removed the stamp tree but needed another path arena, left 41.4 MB live at open and still copied 12.3 MB on a held save. Using the source pages themselves as the only ordered index brought open live heap to 29.1 MB. Positions never leave the owner lock. Pending reads carry a path and generation so insertion, splitting and deletion cannot redirect a completion. A differential test compares 4,096 out-of-order inserts, Unicode, case, prefix siblings, invalidation, removal and retention against an ordered map. Another checks that a held edit replaces just one page. Stable IDs across separately owned server snapshots would require a lifetime contract. Directory-prefix compression would need a way to keep the borrowed contiguous path API without storing a second spelling.

A shared watch stream would have to preserve different roots, draft paths, output filters, debounce deadlines and independent session shutdown. This change shares the range operation across consumers and leaves event ordering intact. Full capture and first indexing remain background work far beyond a 120 Hz frame.
