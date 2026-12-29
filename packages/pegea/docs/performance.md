# Pegea performance measurements

These tests compare the extension branch at `545e388` with the performance branch. Both builds have the same editing and rendering features. The IDE still loads CodeLens and the minimap on request. Editable peek and grey suggestions remain demo features.

## Download size

Gzip bytes. Each library row uses the Vite ES build in the package tests, in the same project path for both revisions. Each graph gets its own gzip stream. The extension row subtracts the editor graph from the complete graph, so it includes commands and private helpers.

| Library                 | Before |  After | Current test limit |
| ----------------------- | -----: | -----: | -----------------: |
| Core                    | 41,125 | 40,898 |           < 41 KiB |
| Core with WebGPU        | 50,729 | 50,405 |           50,500 B |
| Extensions and commands | 30,018 | 29,683 |           29,900 B |
| Normal editor           | 76,983 | 76,322 |           76,600 B |
| All entry points        | 80,747 | 80,088 |         < 80,300 B |
| Eager language client   | 21,928 | 21,853 |         < 21.5 KiB |

The web IDE uses separate gzip streams at level 9. Two production graph builds used the same WASM assets and config, substituting the original modules at their original paths for the baseline. The emitted candidate assets agree with the in-memory sum. This excludes maps, CSS, HTML, WASM and public files copied outside the graph.

| Web IDE JavaScript                                       |    Before |     After |
| -------------------------------------------------------- | --------: | --------: |
| Index, preloads and their static dependencies, 57 chunks |   881,514 |   881,662 |
| With code editor and static dependencies, 62 chunks      |   967,387 |   967,475 |
| All 237 chunks                                           | 2,659,583 | 2,659,279 |
| Including emitted JS assets such as workers, 248 files   | 2,739,198 | 2,738,894 |
| Code editor chunk                                        |    17,017 |    17,005 |
| GPU chunk                                                |    16,294 |    16,237 |
| Editor tab recovery chunk                                |    21,206 |    21,594 |
| Git changes chunk                                        |     8,716 |     8,528 |
| Split diff chunk                                         |     9,932 |     9,710 |

The preload set grows by 148 B. The editor adds 85,813 B on top of it, down from 85,873 B. Those are dependency closures. They do not predict network latency or time to interaction. Sharing the grapheme segmenter through the editing command module initially made the GPU chunk 17,608 B. Importing it directly from the text layer kept the command graph out.

## Where the memory went

- Line-aligned leaves share identical immutable chunks and lexer transitions. Distinct chunks can share a newline table only if every offset matches. Bracket sums stay local to the incoming state. Edits can skip whole shared subtrees in either direction when comparing revisions.
- A single weak reference allows callers that have only strings to share the last large immutable text. The lexer, length and every character must match. Collection can turn any hit into a rebuild. A late mismatch can cost an extra comparison. Passing an existing Text remains the cheapest way to open one.
- A fold owns its hidden count. At 10,000 CodeLens placements the layout array takes 280,448 B instead of 320,512 B. Diff line names store the source selector in the offset. Signed indices replace two occurrence tables. Hash collisions still require an exact comparison.
- A completion key holds both score and rank. Narrowing writes into the same array and only visible matches need decoding. Extra typed storage for 5,000 items falls from 100,000 to 40,000 B, excluding the supplied order, names and lowercase strings.
- Rows retain only the token capacity they need. The last short gradient pattern can reuse its CSS declaration across rows because it contains roles and columns only. Palette lookup still reads computed CSS for each surface, so theme and host changes are visible.

A live IDE view could keep a closed file alive through a short substring in a spare row. Switching clears those strings, labels, input text and GPU layouts. In a separate diagnostic during development, after switching a 20 MiB file to five characters and collecting twice, total page JS heap fell from 22,440,100 to 1,484,932 B for DOM and from 22,474,248 to 1,518,640 B for WebGPU. The extension suite also exercises the blurred input case and checks for growth after 120 preview cycles.

## WebGPU work

The geometry page counts WebGPU API requests on an actual 40-row one-line scroll at 2×. The same probe was applied to the baseline. These figures measure requested resources and submitted work. Physical residency, driver copies, GPU duration, power and scanout latency remain unknown.

| Metric                               |    Before |     After |
| ------------------------------------ | --------: | --------: |
| Initial ASCII RGBA atlas bytes       | 8,388,608 | 2,097,152 |
| Frame and glyph buffer bytes written |     6,032 |     1,552 |
| Instances requested                  |     3,912 |     2,952 |
| Draw calls                           |         3 |         2 |

Row positions grow backwards from the header and boxes grow forwards. This keeps both in one contiguous write. Glyph writes include vacated positions when a row shrinks. The narrower initial stride can grow earlier on wide lines. The atlas doubles on demand, so a large alphabet can still reach the original maximum and briefly require two textures during a copy.

## Comparing revisions and filtering completions

Node 26.12.1, minified Vite ES builds in the order base, candidate, candidate, base. Milliseconds as median / p95 / max from the first pair. The last column gives the medians on the repeat in reverse order, still shown as base → candidate. The comparison fixture has 240,000 distinct JSON rows and a two-character insertion in the middle. Each case had four warmups and 21 measured calls. The load cases exercise the same live input repeatedly, alternating lengths, and two equal lengths differing at the last character.

| Work                                | Before                   | After                    | Repeat medians |
| ----------------------------------- | ------------------------ | ------------------------ | -------------- |
| Find the edit in a string           | 32.096 / 35.559 / 37.407 | 0.574 / 0.593 / 0.595    | 30.869 → 0.586 |
| Diff with shared branches           | 0.868 / 0.952 / 0.955    | 0.012 / 0.016 / 0.017    | 0.816 → 0.002  |
| Diff with independently loaded tree | 1.178 / 1.197 / 1.216    | 0.628 / 0.650 / 0.654    | 1.096 → 0.635  |
| Load identical live text            | 2.690 / 2.908 / 3.499    | 0.449 / 0.454 / 0.480    | 2.709 → 0.450  |
| Load different length               | 2.710 / 2.760 / 2.770    | 2.640 / 2.689 / 2.698    | 2.715 → 2.645  |
| Load with final character changed   | 2.731 / 2.775 / 2.778    | 3.139 / 3.167 / 3.170    | 2.706 → 3.148  |
| Filter and read 12 rows             | 0.247 / 0.324 / 0.436    | 0.274 / 0.298 / 0.401    | 0.252 → 0.279  |
| Read same query again               | 0.069 / 0.320 / 0.419    | 0.0003 / 0.0003 / 0.0007 | 0.073 → 0.0003 |

The last-character case pays for checking the weak snapshot before a complete rebuild. The matcher trades higher median CPU on changing queries for lower p95, smaller lists and a fast return on repeated queries. It used the 5,000-name package fixture, typing r through ride with each query repeated once, 280 samples per case after ten warmup sequences.

## Browser method

Headless Chrome 160.0.8195.44 on an Apple M6 at 2×, fresh isolated profiles, no frame cap or vsync. Browser comparisons ran serially on a machine in use. CPU frequency and load change during a run. Work times use the package's 0.142 ms probe normalization. The browser test preconnects WebGPU, warms the probe and generates text before starting the timer. First open includes the initial view and synchronous layout. First open does not include app loading, file IO or the full cost of device startup. Reopen creates a fresh document and view. Through-paint measurements include main-thread work through two animation frames.

The standard suite sends real key events and verifies inserted character counts. Its first reopen follows heap allocation sampling. The second reopen measures through paint separately, so it can be faster. In a development trace after profiling, 0.395 ms of 2.295 ms raw synchronous work went to the document and 1.900 ms to the view. Style recalculation took about 0.33 ms and layout about 0.08 ms. There was no major collection in that interval. Connecting reused the device. Neither sampling nor forced layout alone explains the whole gap.

The extension check closed 120 previews per renderer. Node and listener deltas were zero. Heap plus backing changes after warmup were +12,936 B DOM and +21,592 B GPU. Raw milliseconds follow.

| Action   | DOM median / p95 / max | GPU median / p95 / max |
| -------- | ---------------------- | ---------------------- |
| Preview  | 0.170 / 0.320 / 0.650  | 0.160 / 0.585 / 0.690  |
| Activate | 0.770 / 1.255 / 1.920  | 0.285 / 1.285 / 2.135  |
| Edit     | 0.105 / 0.195 / 0.310  | 0.040 / 0.165 / 0.475  |

## Standard JSON browser budget

Three fresh browsers per renderer per build. Earlier development runs are excluded. Values are median / maximum across the three browser results. Nearest-rank p95 equals maximum with this sample size. The script measures batches of actions, so these tails are across browser means. Times are normalized milliseconds, allocations are sampled KiB per action and heap is MB after forced collection. One-minute load averages at startup were 2.7–5.5 for the original and 2.4–15.7 for the candidate. Keep the high-load samples in mind when reading these results.

| Operation                   | DOM before    | DOM after    | WebGPU before | WebGPU after |
| --------------------------- | ------------- | ------------ | ------------- | ------------ |
| First 1 MiB open            | 7.67 / 8.39   | 6.45 / 7.44  | 6.90 / 10.03  | 7.99 / 8.54  |
| First reopen after sampling | 2.87 / 3.28   | 2.92 / 3.44  | 2.51 / 2.88   | 3.52 / 3.88  |
| Next reopen through paint   | 2.99 / 3.86   | 3.19 / 3.78  | 2.07 / 2.07   | 1.55 / 1.77  |
| Open 20 MiB                 | 10.46 / 11.58 | 9.74 / 10.62 | 10.15 / 10.39 | 9.39 / 10.10 |
| Type                        | 1.00 / 1.01   | 0.96 / 1.07  | 0.50 / 0.75   | 0.75 / 0.79  |
| Type at 8 keys/s            | 2.25 / 2.87   | 2.08 / 3.37  | 1.52 / 1.90   | 1.80 / 2.06  |
| Scroll a line               | 0.11 / 0.13   | 0.09 / 0.11  | 0.13 / 0.14   | 0.11 / 0.14  |
| Jump three pages            | 0.58 / 0.75   | 0.54 / 0.62  | 0.28 / 0.28   | 0.23 / 0.30  |
| Type in 20 MiB              | 0.98 / 1.22   | 0.73 / 1.03  | 0.65 / 0.76   | 0.60 / 0.74  |
| Jump in 20 MiB              | 0.61 / 0.69   | 0.65 / 0.69  | 0.24 / 0.25   | 0.20 / 0.25  |
| KiB per key                 | 5.47 / 5.54   | 4.01 / 4.10  | 5.49 / 5.86   | 3.96 / 4.18  |
| KiB per scroll              | 0.44 / 0.54   | 0.44 / 0.49  | 0.52 / 0.59   | 0.45 / 0.49  |
| Heap with 1 MiB             | 1.45 / 1.45   | 1.46 / 1.46  | 1.50 / 1.50   | 1.51 / 1.51  |
| Heap after closing 20 MiB   | 0.85 / 0.85   | 0.86 / 0.86  | 0.93 / 0.93   | 0.93 / 0.93  |

The WebGPU medians miss the first-open limit of 7.5 ms and the first-reopen limit of 2.6 ms. All three next opens through paint met 2.1 ms. DOM passed at the median, with individual misses for paced typing and both one-megabyte reopens. The ordinary 20 MiB load still exceeds an 8.33 ms frame. The raw message-channel scroll samples across 300 frames had median browser p50 / p95 / max of 0.02 / 0.07 / 0.66 ms DOM and 0.02 / 0.05 / 0.12 ms GPU. Uncapped headless frame callbacks can run ahead of presentation. These numbers cannot establish 120 Hz on a display or on mobile hardware.

A further paired check ran candidate then base for each renderer at loads of 3.1–4.0. WebGPU first open was 7.40 vs 7.71 ms, first reopen 2.86 vs 2.65 ms, next through paint 1.47 vs 1.58 ms and typing 0.45 vs 0.45 ms. DOM first open was 8.48 vs 7.12 ms, first reopen 2.81 vs 2.57 ms, next through paint 3.43 vs 2.97 ms and typing 0.67 vs 0.73 ms. This confirms a first-reopen issue on GPU. It also shows how much the cold result can vary. In a separate instrumented high-load run, skipping allocation profiling still left a slower first reopen. Changing the benchmark order would not fix the editor.

## Repeated opens and heavy extensions

A second diagnostic regenerated each fixture for every open. It used the browser page with five reopens after a separate first post-sampling open. Each block ran the base, an identical control and a development build in varying order. A fresh browser per renderer and fixture then checked the final build. Figures below use the base and control together and the final check. With ten baseline and five candidate samples, p95 equals max. Values are median / max in normalized ms. Treat these small samples as diagnostics.

JSON uses the regular 1 MiB fixture with guides. The other rows use full mode with guides, sticky lines, Git markers, search, directives, drag, selection matches, 80 CodeLens placements and overview with minimap. Mixed repeats CJK, combining marks, emoji, Arabic and Hebrew. Molang repeats an expression. Both target one million UTF-16 code units.

| Fixture         | Open before  | Open after  | Through paint before | Through paint after | Load before → after |
| --------------- | ------------ | ----------- | -------------------- | ------------------- | ------------------- |
| JSON DOM        | 1.63 / 1.79  | 1.29 / 1.40 | 3.41 / 3.74          | 2.29 / 2.82         | 3.0 + 2.7 → 3.3     |
| JSON GPU        | 1.02 / 1.38  | 0.71 / 1.03 | 1.48 / 1.92          | 1.22 / 1.58         | 2.5 + 2.3 → 13.2    |
| 20 MiB full DOM | 9.23 / 9.49  | 5.09 / 9.60 | 10.90 / 11.18        | 6.73 / 10.71        | 2.7 + 2.9 → 3.3     |
| 20 MiB full GPU | 9.35 / 12.72 | 4.75 / 4.78 | 10.46 / 13.73        | 5.71 / 5.73         | 3.0 + 2.7 → 4.6     |
| Mixed full DOM  | 2.89 / 3.24  | 2.06 / 5.61 | 5.02 / 5.73          | 4.02 / 7.68         | 7.2 + 6.7 → 4.4     |
| Mixed full GPU  | 2.77 / 3.48  | 1.77 / 5.88 | 3.86 / 5.45          | 3.55 / 6.94         | 2.6 + 3.5 → 4.7     |
| Molang full DOM | 3.31 / 3.62  | 3.12 / 3.16 | 5.91 / 7.57          | 4.50 / 4.57         | 4.4 + 4.3 → 4.1     |
| Molang full GPU | 1.59 / 1.91  | 1.00 / 1.27 | 2.91 / 4.25          | 2.05 / 2.91         | 5.7 + 5.0 → 4.1     |

Each action had 25 warmups and five batches of 30 frames per browser. The driver focused the editor and checked length after every batch of key events. Cells give median / max of batch means in normalized ms.

| Fixture         | Key before  | Key after   | Scroll before | Scroll after | Jump before | Jump after  |
| --------------- | ----------- | ----------- | ------------- | ------------ | ----------- | ----------- |
| JSON DOM        | 0.74 / 0.80 | 0.92 / 1.32 | 0.13 / 0.15   | 0.11 / 0.16  | 0.64 / 0.67 | 0.62 / 0.63 |
| JSON GPU        | 0.49 / 0.57 | 0.51 / 0.90 | 0.11 / 0.24   | 0.09 / 0.31  | 0.27 / 0.32 | 0.20 / 0.28 |
| 20 MiB full DOM | 0.94 / 1.33 | 1.36 / 1.80 | 0.18 / 0.22   | 0.18 / 0.19  | 0.91 / 0.97 | 0.93 / 0.97 |
| 20 MiB full GPU | 0.93 / 1.09 | 0.94 / 1.06 | 0.21 / 0.22   | 0.16 / 0.19  | 0.54 / 0.62 | 0.51 / 0.65 |
| Mixed full DOM  | 1.01 / 1.14 | 0.94 / 1.28 | 0.18 / 0.22   | 0.17 / 0.24  | 0.95 / 1.06 | 0.88 / 1.00 |
| Mixed full GPU  | 0.85 / 1.14 | 1.70 / 2.45 | 0.32 / 0.38   | 0.29 / 0.37  | 0.65 / 0.74 | 0.59 / 0.61 |
| Molang full DOM | 1.15 / 1.36 | 0.99 / 1.12 | 0.23 / 0.27   | 0.19 / 0.22  | 0.71 / 0.84 | 0.62 / 0.64 |
| Molang full GPU | 0.91 / 1.22 | 1.21 / 1.93 | 0.21 / 0.25   | 0.18 / 0.23  | 0.42 / 0.45 | 0.49 / 0.50 |

Separate allocation sampling included collected objects at a 512 B interval over 100 keys and 150 scrolled lines. Each cell gives before → after in bytes. Live and closed values are deltas from a freshly collected page. Chrome reports backing storage separately. Closed includes warmed code. Sampling rates differ from the standard budget above.

| Fixture         | Per key         | Per scroll    | Live heap               | Live backing      | Closed heap           | Closed backing  |
| --------------- | --------------- | ------------- | ----------------------- | ----------------- | --------------------- | --------------- |
| JSON DOM        | 5,467 → 4,115   | 556 → 630     | 1,451,844 → 1,460,916   | 64,295 → 18,006   | 802,902 → 823,572     | 576 → 551       |
| JSON GPU        | 5,617 → 4,583   | 1,004 → 547   | 1,498,624 → 1,508,248   | 136,035 → 64,334  | 829,916 → 851,388     | 641 → 2,529     |
| 20 MiB full DOM | 7,966 → 6,767   | 891 → 881     | 21,862,836 → 21,809,644 | 720,575 → 188,863 | 1,169,062 → 1,201,956 | 7,911 → 9,260   |
| 20 MiB full GPU | 7,913 → 6,434   | 903 → 814     | 21,905,014 → 21,839,792 | 792,291 → 235,186 | 1,194,222 → 1,217,664 | 7,964 → 11,248  |
| Mixed full DOM  | 8,000 → 7,166   | 1,040 → 963   | 2,610,248 → 2,594,744   | 307,847 → 183,105 | 1,124,574 → 1,135,004 | 7,933 → 7,746   |
| Mixed full GPU  | 35,094 → 22,819 | 2,187 → 2,109 | 2,756,262 → 2,762,232   | 383,464 → 229,489 | 1,185,478 → 1,193,372 | 8,045 → 9,793   |
| Molang full DOM | 8,053 → 7,538   | 1,472 → 1,328 | 1,620,184 → 1,615,140   | 247,200 → 181,598 | 1,137,386 → 1,152,712 | 8,019 → 8,120   |
| Molang full GPU | 8,844 → 9,387   | 1,338 → 1,406 | 1,695,886 → 1,688,764   | 322,894 → 236,315 | 1,163,452 → 1,178,640 | 11,937 → 14,101 |

The identical baseline controls had 20 MiB median synchronous opens of 9.15 and 9.27 ms DOM, 9.09 and 9.76 ms GPU. On the candidate, document construction alone fell from 7.70 to 3.65 ms DOM and from 7.69 to 3.59 ms GPU on repeated opens. A fresh 20 MiB full-mode first open still took 15.81 and 14.55 ms respectively. Reusing the last live snapshot explains most of the repeated-open gain. Neither the repeated-open timings nor the storage savings imply lower peak memory during every edit. The measured full-mode DOM key batches were slower despite lower allocations.

Mixed-script WebGPU typing varied substantially. A separate fresh candidate/base pair at loads 4.5 and 4.2 gave 0.59 / 1.20 vs 0.75 / 1.13 ms median / max, reversing the timing result in the table. Sampled bytes per key again decreased, from 34,640 to 22,338. There is no reliable typing speedup for this case. Full-mode Molang on GPU also showed higher key time and allocation in the table.

For a distant change the page inserted a block-comment opener before 50,000 lines of Squirrel and verified the resulting lexer state at the far end. One 101-edit run on the 20 MiB DOM test page gave raw median / p95 / max of 0.005 / 0.010 / 0.140 ms before and 0.005 / 0.015 / 0.165 ms after. These are close to clock resolution.

## Reproduction

Run from the repository root with the same Chromium binary and flags on both revisions. Use a fresh browser for each round and alternate revisions. Use the same candidate fixture driver on the original sources when comparing new inputs. The full browser gate retains its JSON limits even for alternate inputs. Expect different numbers at display cadence or on phones.

```sh
pnpm -C packages/pegea test --silent=false
pnpm -C packages/pegea-lsp test --silent=false
pnpm -C packages/pegea bench
pnpm -C packages/pegea bench:browser --rounds=1 --samples
pnpm -C packages/pegea bench:browser --rounds=1 --samples --dom
pnpm -C packages/pegea bench:browser --rounds=1 --samples --mode=full --fixture=mixed
pnpm -C packages/pegea bench:browser --rounds=1 --samples --mode=full --fixture=molang --dom
node packages/pegea/bench/extensions.mjs
node packages/pegea/bench/geometry.mjs
```
