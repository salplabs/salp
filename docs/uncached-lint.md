# Uncached project lint

> The measurements below are historical. They compare the original change with
> 2307acc2, before the backend replaced Salsa with paged snapshots, and have not
> been repeated on the current code. The sections on reuse and on repeating the
> run describe the current code.

A full check of Mojang's sample packs fell from 302 to 254 ms. A generated
pack with many missing textures fell from 347 to 222 ms. The two workloads
exercise different costs. MyProject, AstroExp and Blightbound were unavailable
locally. We cannot apportion the historical 3.3 seconds in #31 from file
counts alone.

## Historical release measurements

Apple M6, 12 logical processors, macOS, baseline 2307acc2. Six alternating
pairs per project, reversing the starting revision each pair, serialized
against other benchmarks. Times below are medians in ms with the full range.
The first pair includes some large startup outliers. Even discarding that
pair, mixed went from 346 to 221 ms and Mojang from 297 to 255 ms.

| Input | Checked | Before | After | Load before → after | Language before → after | Diagnostics |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Small | 167 | 16 (16–55) | 14 (14–50) | 0 → 0 | 14.5 → 12 | 61 |
| Plugin | 330 | 23 (23–36) | 18.5 (18–25) | 1 → 1 | 20 → 15 | 332 |
| Mixed | 9,468 | 346.5 (333–560) | 222 (214–231) | 47.5 → 47.5 | 299 → 172.5 | 3,211 |
| Mojang | 21,864 | 301.5 (293–545) | 254 (248–260) | 59 → 58 | 238.5 → 191 | 446 |

All pairs and memory runs matched on diagnostic count and serialized hash.
The plugin rule offers a replacement on a marker. Its own phase typically
took less than 1 ms (integer ms resolution), so this run mainly measures
language work. Mojang had 8,062 language misses. Checked paths also include
assets. All runs had zero lint hits.

| Input | Allocation calls, millions | Requested MiB | Peak live MiB | Live at return MiB | Max RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Small | 0.384 → 0.131 | 91 → 67 | 22.9 → 16.0 | 8.89 → 8.94 | 55 → 45 |
| Plugin | 0.682 → 0.181 | 130 → 84 | 24.6 → 16.3 | 9.03 → 9.02 | 61 → 51 |
| Mixed | 16.724 → 2.439 | 2,272 → 948 | 64.4 → 53.6 | 9.89 → 9.97 | 119 → 101 |
| Mojang | 5.354 → 5.068 | 910 → 847 | 224.7 → 216.1 | 17.21 → 17.01 | 294 → 291 |

Heap columns come from one separate pair. Small and mixed retained slightly
more at return. RSS and process user/system seconds come from the timing
pairs (medians). Mixed went from 2.56/0.42 to 1.35/0.33 seconds and Mojang
from 0.88/0.26 to 0.84/0.25. The stripped probe shrank from 42,973,040 to
42,956,504 bytes. These measurements cover the probe only.

## Where the historical baseline spent time

A separate 1 ms macOS sample of mixed showed 3,300 inclusive validation
samples among 3,333 in document findings. Failure diagnostics accounted
for 1,782, including 1,094 in closest-match selection. On Mojang, validation
accounted for 398 of 654 document samples and failure diagnostics only 37.
Counts overlap across frames and workers. A missing texture can put thousands
of names into a tied union. The old code copied every value, sorted to
deduplicate, then sorted matches to return at most three. Keeping positions
instead trades a temporary hash table and indirect reads for fewer copies.
The full candidate scan remains.

For attribution only, time the original release with local Instant spans
around analyze_paths, finish_scripts and run_project_batch_file. Group by
path segment and sum worker elapsed times per stage before taking medians
of three runs. These are **worker ms**, including waits. They overlap on
the wall clock. Snapshot includes embedded languages. Schema includes
resolution, validation and suggestions. Follow-up includes diagnostic
conversion and semantic checks such as Molang, geometry and entity rules.
Columns omit setup and early returns.

| Mixed input | Files | Snapshot | Context | Schema | Follow-up | Whole file |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Behavior entity | 1,578 | 5.1 | 4.5 | 13.5 | 1.7 | 36.7 |
| Client entity | 1,578 | 3.9 | 3.2 | 2,676.2 | 1.3 | 2,691.4 |
| Animation | 1,578 | 7.6 | 4.0 | 7.2 | 0.8 | 30.5 |
| UI | 1,578 | 3.7 | 3.1 | 5.7 | 0.3 | 21.8 |
| Function | 1,578 | 1.2 | <0.1 | — | — | 13.9 |

The remaining inputs were config and 1,577 scripts. Scripts took 38 ms in
one overlapping batch. The explicit projection step took under 0.2 worker ms
across these groups. Timed json_parse lookups in index_queries took about
1 ms over the first 6,300 calls. This only measures that call site, where
parses can already exist. On Mojang, schema worker ms were 101 for behavior
entities, 36 for client entities, 6 for animations, 45 for UI and 167 for
other JSON. There was no script batch.

| Baseline wall ms | Mixed | Mojang |
| --- | ---: | ---: |
| Install analysis | 6 | 12 |
| Sweep fingerprint including declaration work | 19 | 104 |
| File batch with 1 / 4 / 8 / 12 workers | 1,373 / 438 / 292 / 249 | 289 / 118 / 98 / 87 |
| Record findings | 3 | 40 |
| Unused-file query | 10 | <1 |

Only the file batch worker count was overridden. Other rows use 12 workers.
Database checkout including language detection cost about 12 worker ms on
mixed and 11 on Mojang. Parallel speedup rules out a single serial validator.
Scaling tails off, especially on Mojang. Wait samples include idle runtime
threads, so they cannot isolate lock contention. The allocator itself can
cause contention. With shared counters enabled, mixed took 951 → 261 ms.
Keep those numbers separate from wall benchmarks.

## What a fresh process still reuses

- Persisted lint results normally key the whole run by engine versions, rule settings, installed manifests and plugin versions. Four project hashes can retain sweep fingerprints and unused-file reports. A language entry needs both a file hash (including transformed output) and the project fingerprint. A plugin entry needs the content hash. A complete hit can skip installation, indexing, the reference graph and all diagnostics. A cached run updates the loaded memo in place and writes it only after a miss or removal. It hashes each text once for both the project hash and its file key, and again only when it stores a new result. Previously `no_cache` skipped reading and saving but still computed those hashes, split the inventory twice, copied findings and populated a throwaway memo. It now has no memo. Hashes required to check fixes against the original source still run. A retained backend still supplies its own inventory.
- TypeScript discovery walks beyond pack roots to find configuration, declarations and imports. It previously read pack scripts again. It can now take successful disk reads from lint, retaining its own exclusions and error handling. Overlay text is applied after discovery. The config text lint uses, overlay included, decides what discovery excludes. A second walk, path checks and the script checker's captured project remain. The script batch runs on one worker while other workers take pack files.
- The source database and project index retain source parses, classification, per-file facts, index partitions and declarations within a run. A sweep fingerprint requests declarations and therefore pays for much of the index. Skipping that fingerprint moves the necessary index work to batch startup. The unused-file rule still needs a whole-project graph. Repeated editor requests can hide both costs. The shared source store can reuse a live JSON arena by allocation identity. Strict errors and tolerant facts use the same recovered parse. A file's embedded command and Molang work happens during snapshot construction. Only extension documents need the separate projection step.
- Each JSON file gets an active validation context over the shared index. Transformed files can use a separate context. Validators share compiled schema nodes when recorded context reads match. Closed-file checks bypass open-document result reuse. Compiled validators did not save the work of building failure messages. Within one validation, identical unions reuse their list only for identical branch sources in the same order. No new cache is needed. The merge now keeps branch positions as pairs of 32-bit indices and uses temporary sets to retain the first occurrence of each string or other JSON value. Only the best three ranked fixes survive a scan. Entries with equal scores retain their order.
- Native lint normally starts up to the available processor count, with a locked queue and result vector and a short database checkout per file. Schema and semantic checks run after checkout. Plugin checking uses a separate pool after the language stage and skips files that match no rule. Ignore directives can require a separate comment scan when a plugin has no parser trivia. These changes do not reserve cores, alter editor priorities or measure frame latency.

## How to repeat the run

Use the same probe source on both revisions. Build the matching Bedrock data first. Use a fresh process for every observation. The operating system can keep file pages warm. The lint request sets `no_cache` and supplies neither a retained editor session nor a build adapter. Generated build output, open documents, and a real editor's input latency are outside this measurement.

```sh
cargo bedrock-data
cargo build --locked --release -p salp_lint --example lint_memory_probe
probe=target/release/examples/lint_memory_probe
/usr/bin/time -l "$probe" "$project" --timing
"$probe" "$project"
```

The timing run disables both the heap sampler and shared allocation counter updates. The allocator still checks a relaxed flag. The memory run counts successful Rust allocations, including zeroed allocations and reallocations at their full new size. Requested bytes include short-lived allocations. Peak and retained live bytes include runtime state and the returned report, exclude native allocator overhead and stop before serializing diagnostics. The sampler's last sleep used to round the reported time up by as much as 100 ms. Wall time now ends when lint returns. Compare the full serialized diagnostic hash, including ranges and fixes, across runs from the same directory.

For sampling on macOS, keep the release symbols with `cargo rustc --locked --release -p salp_lint --example lint_memory_probe -- -C strip=none`, then run `sample "$pid" 5 1 -file stacks.txt` against the timing process. The profiler and the allocator counters each perturb concurrency. Keep both out of timing pairs.

Use the behavior_pack and resource_pack directories of
[Mojang/bedrock-samples](https://github.com/Mojang/bedrock-samples/tree/8f675ac1018d3c170a8cc1027421275c7867ad2b)
as BP and RP. The root config.json is
`{"name":"probe","packs":{"behaviorPack":"BP","resourcePack":"RP"}}`.

For the generated inputs, cycle through the following files with a common
zero-padded name e0000, e0001, etc. per group. Stop after 166, 328 or 9,467
pack files and add the same config. The plugin case also has a JavaScript
extension under salp/extensions that checks for demo and offers to replace
the first character with x.

1. BP/entities JSON with a demo identifier, is_spawnable and health 10.
   Every 31st group starting with zero uses the truncated `{"broken":`.
2. RP/entity client entity with an absent textures/entity/eNNNN texture.
3. RP/animations looping root rotation using query.anim_time times 30.
4. RP/ui panel with its own namespace and 100% width and height.
5. BP/functions mcfunction saying demo then calling itself.
6. BP/scripts TypeScript exporting a number initialized with a string.
