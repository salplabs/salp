# Pegea performance measurements

See [the next comparison](./sharing.md) for snapshot reloads, dense lexing, glyph pages, production chunk sharing and the browser measurements against `12cd841`.

## Sparse lexer and opening follow-up

The comparison uses the extension baseline at `545e388`, the first draft at `1713993` and the follow-up at `cf18e19`. The last section preserves the earlier experiments and limitations, including results that changed on retest.

### What changes the cost

- Each finite lexer compiles a mask of the states that care about each byte. While several paths are possible, a byte that affects none of them needs no transition. When paths converge, the scanner switches to the single-state event loop. Its one-byte entries carry both bracket polarity and destination. The packed base-nine summary and tree composition stay the same.
- A newline that resets every state discards everything up to the last newline. Otherwise, each cross-line delimiter has a monotonic search cursor. Complete lines between matches preserve every line-start state. The first character can complete a delimiter from a preceding chunk, so the first unmarked line applies that character and its newline. The final partial line always runs. Nearby markers share a pass through at least 512 more units or the last complete line. Even repeated unmatched openers cannot restart the search for a closer from the beginning.
- The seven-state JSON lexer previously reserved 6,912 bytes for byte events and destinations alone. It now needs 1,792 for the combined table, 512 for masks and 8 for delimiter positions. This excludes the class and transition tables, JS objects and headers. There is no per-file marker list. JavaScript and TypeScript still use their contextual lexer.
- Appending to a small leaf composes the two existing summaries. Two single-line fragments need no newline search. The regression test types 505 additional UTF-16 units at a leaf boundary and allows only those 505 units to enter `scan`.
- A GPU layout can extend a verified prefix at a printable ASCII boundary on an unlabeled row. This avoids allocating an entire row of grapheme records when typing after multilingual text. Complex joins still use the segmenter. Geometry checks compare every caret position with a fresh layout across ASCII, a combining mark and a split emoji sequence.
- Each view keeps one DOM painter across renderer changes. DOM line-number nodes are created only when the DOM draws numbers. Box layers grow with their contents, replacing eight eager 320-byte allocations on a typical DOM-to-GPU setup. Palette uploads reuse header space while reading the host's computed colors every time.

### Download and actual application graph

Gzip bytes. The library uses the package tests. The production web IDE uses separate level-9 streams and identical module paths and WASM inputs. Preload includes JS named in the HTML and its transitive static imports. The next row also includes the code editor's static imports. These are transfer sizes, excluding CSS, HTML, WASM, maps and unrelated public files.

| Graph                             |      #111 | First draft | Follow-up |
| --------------------------------- | --------: | ----------: | --------: |
| Core                              |    41,125 |      40,898 |    40,695 |
| Core with WebGPU                  |    50,729 |      50,405 |    50,176 |
| Commands and extensions, marginal |    30,018 |      29,683 |    29,684 |
| Normal                            |    76,983 |      76,322 |    76,100 |
| All entry points                  |    80,747 |      80,088 |    79,860 |
| Eager LSP                         |    21,928 |      21,853 |    21,853 |
| IDE preload, 57 chunks            |   881,510 |     881,687 |   881,494 |
| With editor, 62 chunks            |   967,383 |     967,500 |   967,196 |
| 237 JS chunks                     | 2,659,571 |   2,659,312 | 2,658,982 |
| 248 emitted JS files              | 2,739,186 |   2,738,927 | 2,738,597 |
| Code editor                       |    17,017 |      17,005 |    17,002 |
| GPU                               |    16,294 |      16,237 |    16,107 |
| Languages                         |    27,385 |      27,464 |    27,486 |
| Editor tab recovery               |    21,206 |      21,594 |    21,600 |

The language chunk grew by 22 bytes and marginal extensions by one byte versus the first draft. A second build after rebuilding release WASM reproduced the 248-file total on disk. The earlier graph gave 881,514 / 881,662 / 881,486 preload bytes respectively. The 16-byte preload saving in the release build against #111 is small enough to disappear with other chunk changes. Editor, normal and combined limits tightened to ≤50,250, ≤76,250 and <79,950 bytes. No other limit changed.

### Lexer work and fresh trees

The 1 MiB JSON fixture is 1,048,596 UTF-16 units. Replacing the opening of a string value with a same-length block comment and quote every 350 lines starting at line 175 produces 38 comments. Instrumenting character reads on identical line-aligned chunks gives 2,548 → 66 reads on clean input and 1,046,858 → 3,086 with comments. Native searches still read memory. Timing runs used primitive strings in separate processes to avoid perturbing JIT optimization with the counting wrapper.

Minified Vite ES builds in Node. Each row alternates the order of the three versions, with five warmups then 25 measurements. Cells show median / p95 / max in ms. The scan rows use the same pre-sliced chunks across versions. Tree construction uses each version’s actual chunking. Live and last-character cases use Text.of in the same JS job, so weak references remain available. The mismatch alternates equal-length inputs.

| Work                                  |                  #111 |           First draft |             Follow-up |
| ------------------------------------- | --------------------: | --------------------: | --------------------: |
| Clean scan                            | 0.056 / 0.074 / 0.100 | 0.056 / 0.064 / 0.076 | 0.039 / 0.049 / 0.052 |
| 38 comments                           | 2.925 / 3.186 / 3.235 | 2.922 / 3.126 / 4.201 | 0.054 / 0.061 / 0.063 |
| 38 comments, compiled JSON            | 2.848 / 3.158 / 3.202 | 2.967 / 3.144 / 3.220 | 0.052 / 0.063 / 0.071 |
| 38 comments, Unicode                  | 3.113 / 3.270 / 3.328 | 2.997 / 3.310 / 3.352 | 0.086 / 0.118 / 0.124 |
| Comment on every record               | 2.911 / 3.163 / 3.166 | 2.872 / 3.161 / 3.532 | 1.988 / 2.374 / 2.398 |
| Overlapping delimiters                | 5.273 / 5.598 / 5.803 | 5.200 / 5.822 / 6.271 | 5.846 / 6.524 / 7.781 |
| One JSON line                         | 4.616 / 5.505 / 5.512 | 4.836 / 5.604 / 5.608 | 2.963 / 3.589 / 3.904 |
| One uniform line                      | 2.318 / 2.573 / 2.807 | 2.260 / 2.548 / 2.727 | 2.077 / 2.197 / 2.221 |
| Resetting Molang lexer on JSON input  | 0.011 / 0.011 / 0.014 | 0.011 / 0.018 / 0.024 | 0.004 / 0.008 / 0.009 |
| Fresh clean tree                      | 0.159 / 0.177 / 0.177 | 0.165 / 0.215 / 0.223 | 0.159 / 0.203 / 0.209 |
| Fresh tree with 38 comments           | 2.973 / 3.137 / 3.252 | 2.986 / 3.239 / 3.254 | 0.164 / 0.188 / 0.190 |
| Same live input                       | 0.154 / 0.161 / 0.164 | 0.024 / 0.030 / 0.030 | 0.024 / 0.030 / 0.033 |
| Different last character              | 0.155 / 0.163 / 0.171 | 0.185 / 0.198 / 0.209 | 0.179 / 0.204 / 0.215 |
| Different last character, 38 comments | 2.961 / 3.094 / 3.149 | 2.991 / 3.142 / 3.197 | 0.193 / 0.223 / 0.224 |

A second process reversed the order. Median scan times with 38 comments were 3.552 / 3.560 / 0.067 ms, and fresh clean trees took 0.155 / 0.155 / 0.140 ms. The repeated three-character overlap followed by a newline is a tradeoff. Paths alternate between code and block comment without converging. That case took 5.657 / 5.673 / 7.089 ms on repeat. A rejected version followed each distinct state independently and took 18.88 ms on the same input. It also slowed a long uniform line from 2.08 to 6.64 ms. The mask and grouped searches avoid those regressions on long lines. Checking the live snapshot can still cost extra on a late mismatch.

The package benchmark builds a fresh tree with 0, 38 and 13,194 comments in 0.138, 0.182 and 2.216 ms respectively. The 240,000-row changed-string, shared-tree and independent-tree comparisons took 0.610, 0.005 and 0.723 ms. A separate differential run compared 600 generated inputs per configuration against the first draft for JSON, Molang, lang, mcfunction, two compiled languages and a nine-state custom lexer. It checked every entry state, partial advances, tokens, bracket offsets and sums. The committed tests include split composition, malformed delimiters, escaping, edits, distant state and a bound on sparse transition inputs.

### What the browser measures

Headless Chrome on the same Mac, with the original 2× viewport, no frame cap and no vsync. Each timing command took the shared exclusive benchmark lock. Regular tests and builds also ran at low priority during part of the series. These are fresh profiles, with the package probe normalization and a preconnected GPU. No file I/O, network, device startup, presentation timing or physical GPU residency is implied.

An instrumented development build separated the cost of each phase over three fresh profiles, after 290 scroll frames including 200 under allocation sampling. Median raw synchronous times in ms were as follows. The sample and live cases use two successive opens. The next open forced collection beforehand. These diagnostics omit the standard suite's typing and jump phases and use extra clocks.

| WebGPU phase         | Document | Construct view | Attach GPU | Flush | Final layout | Total |
| -------------------- | -------: | -------------: | ---------: | ----: | -----------: | ----: |
| Cold                 |    0.920 |          0.770 |      0.525 | 2.015 |        0.060 | 4.310 |
| First after sampling |    0.175 |          0.320 |      0.120 | 0.400 |        0.045 | 1.055 |
| Live snapshot        |    0.065 |          0.295 |      0.130 | 0.195 |        0.040 | 0.765 |
| After forced GC      |    0.415 |          0.395 |      0.125 | 0.610 |        0.050 | 1.610 |

The synchronous total includes extension setup and connection lookup. Phase medians need not sum to the total. The first sampled open spent more time flushing than constructing the document. Collection also increased both costs. Reading the last layout value alone explains little of the difference. The regular gate below includes browser task work and can miss even when the synchronous timer looks good.

### Standard browser budget

Normalized milliseconds unless otherwise specified. Cells give median / max across separate browsers. With two or three samples nearest-rank p95 equals max. Each typing and scrolling sample is a batch mean. Reopen after sampling and the next open through paint are separate operations. Each creates a new document and view, and only the latter is guaranteed to have just opened the same source. The large open follows the small one.

#### WebGPU

| Work                         |        #111 |   First draft |    Follow-up |
| ---------------------------- | ----------: | ------------: | -----------: |
| First open, document         | 1.02 / 1.17 |   1.39 / 1.76 |  1.01 / 1.20 |
| First open, view             | 6.08 / 8.33 |   5.95 / 6.70 |  5.90 / 6.15 |
| First open, total            | 7.11 / 9.51 |   7.34 / 8.46 |  7.10 / 7.15 |
| Heap with 1 MiB open (MB)    | 1.50 / 1.50 |   1.51 / 1.51 |  1.50 / 1.50 |
| typing                       | 0.66 / 0.70 |   0.69 / 0.74 |  0.74 / 0.83 |
| type, 8 keys a second        | 1.87 / 1.91 |   1.93 / 2.02 |  1.81 / 1.96 |
| scroll by a line             | 0.14 / 0.15 |   0.13 / 0.18 |  0.14 / 0.15 |
| Scroll, slowest frames       | 0.17 / 0.17 |   0.13 / 0.53 |  0.22 / 0.24 |
| jump 3 pages                 | 0.29 / 0.29 |   0.28 / 0.33 |  0.27 / 0.28 |
| KiB per key                  | 5.69 / 5.77 |   3.99 / 4.00 |  3.73 / 3.99 |
| KiB per scroll               | 0.50 / 0.52 |   0.50 / 0.60 |  0.50 / 0.60 |
| First reopen after profiling | 3.17 / 3.52 |   2.83 / 3.58 |  4.22 / 4.29 |
| Next reopen through paint    | 2.01 / 2.16 |   1.69 / 2.51 |  1.86 / 1.89 |
| Open 20 MiB                  | 9.36 / 9.94 | 11.32 / 11.51 | 9.55 / 10.61 |
| type in 20 MiB               | 0.64 / 0.80 |   0.65 / 0.89 |  0.63 / 0.63 |
| jump 3 pages in 20 MiB       | 0.26 / 0.27 |   0.25 / 0.27 |  0.25 / 0.28 |
| Heap after close (MB)        | 0.92 / 0.92 |   0.94 / 0.94 |  0.93 / 0.93 |

#### DOM

| Work                         |          #111 |   First draft |    Follow-up |
| ---------------------------- | ------------: | ------------: | -----------: |
| First open, document         |   1.04 / 1.06 |   1.33 / 1.55 |  0.96 / 1.08 |
| First open, view             |   4.69 / 4.70 |   5.34 / 6.05 |  5.09 / 5.28 |
| First open, total            |   5.73 / 5.76 |   6.67 / 7.59 |  6.05 / 6.36 |
| Heap with 1 MiB open (MB)    |   1.45 / 1.45 |   1.46 / 1.46 |  1.45 / 1.45 |
| typing                       |   0.84 / 0.86 |   0.99 / 1.04 |  0.92 / 0.98 |
| type, 8 keys a second        |   2.14 / 2.16 |   2.49 / 2.81 |  2.13 / 2.29 |
| scroll by a line             |   0.11 / 0.12 |   0.11 / 0.12 |  0.13 / 0.13 |
| Scroll, slowest frames       |   0.90 / 0.92 |   0.88 / 0.89 |  0.95 / 0.95 |
| jump 3 pages                 |   0.58 / 0.59 |   0.55 / 0.58 |  0.63 / 0.63 |
| KiB per key                  |   5.67 / 5.68 |   3.88 / 3.92 |  4.07 / 4.12 |
| KiB per scroll               |   0.45 / 0.48 |   0.53 / 0.58 |  0.52 / 0.52 |
| First reopen after profiling |   3.04 / 3.13 |   3.33 / 3.42 |  3.43 / 3.53 |
| Next reopen through paint    |   3.79 / 3.91 |   3.43 / 3.49 |  3.36 / 3.53 |
| Open 20 MiB                  | 12.44 / 13.48 | 11.30 / 12.24 | 9.68 / 10.03 |
| type in 20 MiB               |   0.87 / 0.88 |   0.87 / 0.96 |  0.86 / 0.95 |
| jump 3 pages in 20 MiB       |   0.64 / 0.64 |   0.62 / 0.64 |  0.63 / 0.65 |
| Heap after close (MB)        |   0.85 / 0.85 |   0.86 / 0.86 |  0.85 / 0.86 |

There were three WebGPU profiles per version and two DOM profiles per earlier version with three DOM profiles for the follow-up. All three follow-up WebGPU first opens met 7.5 ms. All three first reopens after sampling exceeded 2.6 ms. Subsequent reopens through paint met 2.1 ms. The standard WebGPU typing median stayed under 0.8 ms with one 0.83 ms sample. The 20 MiB loads still exceed an 8.33 ms frame.

DOM first reopen measured 3.43 ms against 3.4 ms. The next open through paint measured 3.36 ms with one 3.53 ms run. Load averages during the standard runs ranged from 2.7 to 6.0.

Two additional instrumented WebGPU runs per build preserved the full sequence through allocation sampling. Follow-up raw synchronous reopen took 1.47 and 2.67 ms, including document creation (0.375 / 0.600), view construction (0.300 / 0.965), GPU attachment (0.120 / 0.325), flush (0.580 / 0.690) and layout (0.085 / 0.080). GPU acquisition took 0.005 ms both times. Browser task duration was 1.95 / 3.55 ms, normalized to 2.97 / 5.38 ms. First draft synchronous totals were 3.215 / 1.510 ms and normalized task durations were 6.69 / 4.00 ms. The ordering reversed across repetitions. These diagnostics show variation across several phases and do not establish a fix for the first reopen.

### Real-key and extension controls

The matched driver ran the same fixture generator from the first draft for all versions, including mixed-direction text. Each group used three fresh profiles in alternating order. GPU JSON and DOM JSON use 1 MiB with guides. Full adds sticky lines, Git markers, search, directives, drag, selection matches, 80 CodeLens placements and overview with minimap. Mixed and Molang use about one million UTF-16 units. The large DOM case uses distinct JSON records.

After 25 warmup keys, each profile sent five batches of 30 real key presses at the end of the middle line and checked the resulting length. Typing gives median / max of 15 batch means in normalized ms. Nearest-rank p95 equals max for these sample counts. Other action rows give median / max of three profile means, with p95 equal to max. Scrolls and jumps used 30 warmups and 90 actions each. Allocation sampling used another 80 keys at a 512 B interval after scrolling and jumping. Live and closed rows show median JS heap + backing storage in KiB relative to an empty page after forced GC. Closed includes compiled code and page resources. These short batches are more sensitive to compilation and concurrent system activity than the standard 200-frame run.

| Work                        |            #111 |     First draft |       Follow-up |
| --------------------------- | --------------: | --------------: | --------------: |
| GPU JSON typing             |     0.74 / 0.93 |     0.74 / 0.91 |     0.70 / 0.95 |
| GPU JSON KiB per key        |     5.85 / 5.93 |     4.66 / 4.93 |     4.70 / 4.70 |
| GPU JSON scroll             |     0.20 / 0.20 |     0.12 / 0.13 |     0.13 / 0.15 |
| GPU JSON jump               |     0.28 / 0.32 |     0.25 / 0.26 |     0.27 / 0.32 |
| GPU JSON live KiB           |  1463.5 + 132.8 |   1472.9 + 62.8 |   1460.8 + 61.5 |
| GPU JSON closed KiB         |     742.4 + 0.6 |     768.5 + 2.5 |     754.9 + 2.4 |
| Full GPU mixed typing       |     0.99 / 1.41 |     1.12 / 1.52 |     0.99 / 1.46 |
| Full GPU mixed KiB per key  |   33.37 / 33.84 |   21.35 / 21.93 |     8.81 / 9.28 |
| Full GPU mixed scroll       |     0.34 / 0.35 |     0.35 / 0.42 |     0.40 / 0.41 |
| Full GPU mixed jump         |     0.65 / 0.68 |     0.71 / 0.72 |     0.74 / 0.81 |
| Full GPU mixed live KiB     |  2683.2 + 374.5 |  2684.0 + 224.1 |  2681.3 + 222.8 |
| Full GPU mixed closed KiB   |    1077.2 + 7.9 |    1093.0 + 9.6 |    1088.5 + 9.5 |
| Full GPU Molang typing      |     0.90 / 1.21 |     1.00 / 1.34 |     1.06 / 1.27 |
| Full GPU Molang KiB per key |     8.51 / 8.63 |     9.04 / 9.10 |     8.89 / 8.95 |
| Full GPU Molang scroll      |     0.19 / 0.24 |     0.21 / 0.23 |     0.21 / 0.21 |
| Full GPU Molang jump        |     0.42 / 0.54 |     0.47 / 0.54 |     0.47 / 0.47 |
| Full GPU Molang live KiB    |  1655.3 + 315.3 |  1649.2 + 230.8 |  1643.9 + 229.5 |
| Full GPU Molang closed KiB  |   1053.3 + 11.8 |   1073.8 + 13.8 |   1067.0 + 13.7 |
| Full DOM 20 MiB typing      |     1.05 / 1.19 |     1.14 / 1.27 |     1.22 / 1.46 |
| Full DOM 20 MiB KiB per key |     7.66 / 8.31 |     6.58 / 6.59 |     6.70 / 6.85 |
| Full DOM 20 MiB scroll      |     0.21 / 0.22 |     0.20 / 0.20 |     0.20 / 0.21 |
| Full DOM 20 MiB jump        |     0.95 / 1.01 |     1.01 / 1.01 |     1.01 / 1.01 |
| Full DOM 20 MiB live KiB    | 21351.7 + 703.7 | 21297.6 + 184.4 | 21290.2 + 183.2 |
| Full DOM 20 MiB closed KiB  |    1066.4 + 7.7 |    1089.9 + 9.0 |    1084.4 + 9.0 |
| DOM JSON typing             |     0.86 / 0.96 |     0.84 / 1.16 |     0.93 / 1.10 |
| DOM JSON KiB per key        |     5.32 / 5.52 |     3.89 / 3.93 |     4.15 / 4.22 |
| DOM JSON scroll             |     0.12 / 0.14 |     0.11 / 0.13 |     0.12 / 0.14 |
| DOM JSON jump               |     0.64 / 0.67 |     0.64 / 0.66 |     0.65 / 0.67 |
| DOM JSON live KiB           |   1417.8 + 62.8 |   1426.7 + 17.6 |   1415.5 + 16.3 |
| DOM JSON closed KiB         |     727.1 + 0.6 |     757.7 + 0.5 |     744.5 + 0.5 |

One-minute system load ranged from 2.1 to 6.1 during these runs. Mixed GPU allocation fell 59% versus the first draft. Short GPU JSON batches improved slightly while the longer standard run went the other way. Mixed scrolling and jumping, Molang typing and large DOM typing took more time in this series. Molang allocation is still above #111. The extra sampling at 512 B after a jump has a different starting point and sampling interval from the regular budget.

A second matched check used two fresh profiles per version in forward and reverse order, 60 warmup keys and four 50-key batches per profile. Median / max in ms for Molang were 1.213 / 1.397, 1.183 / 1.269 and 1.154 / 1.235 in table order. For 20 MiB full DOM the figures were 1.336 / 1.391, 1.355 / 1.481 and 1.230 / 1.340. Both comparisons reversed. The consistently lower mixed-script allocation is stronger evidence than any claim of a universal typing speedup.

The separate compiled-lexer browser check met its typing, scrolling, heap and distant-edit limits. Squirrel distant-edit p95 was 0.005 ms. The two-round check uses the higher of two observations. Its compiled reopen through paint missed 2.1 ms for both JSON (3.43) and Molang (4.65). Single-round rechecks returned 2.56 and 2.69 ms respectively, versus 4.20 and 6.66 ms on the first draft. The languages and builds ran in fresh profiles at different loads.

### Correctness and retention

Both geometry suites passed, including incremental shaping, palette changes and growth. The 40-row scroll still requested a 2 MiB atlas, 1,552 bytes of buffer writes, 2,952 instances and two draws. After 120 preview cycles neither renderer retained extra nodes or listeners. Heap plus backing deltas were +12,432 B DOM and +21,744 B WebGPU. Switching a live 20 MiB document to a small file returned below the warm baseline in both renderers.

Pegea passed 266 enabled tests and all five benchmark cases. LSP passed 60, JSON form 102, IDE runtime 763 and the IDE 5,521 with three skips. Type checks for those five packages, release WASM, IDE and site builds passed.

## First draft measurements at 1713993

These tests compare the extension branch at `545e388` with the performance branch. Both builds have the same editing and rendering features. The IDE still loads CodeLens and the minimap on request. These measurements predate on-demand definition peek in the IDE. Grey suggestions remain demo-only.

### Download size

Gzip bytes. Each library row uses the Vite ES build in the package tests, in the same project path for both revisions. Each graph gets its own gzip stream. The extension row subtracts the editor graph from the complete graph, so it includes commands and private helpers.

| Library                 | Before |  After | First draft limit |
| ----------------------- | -----: | -----: | ----------------: |
| Core                    | 41,125 | 40,898 |          < 41 KiB |
| Core with WebGPU        | 50,729 | 50,405 |          50,500 B |
| Extensions and commands | 30,018 | 29,683 |          29,900 B |
| Normal editor           | 76,983 | 76,322 |          76,600 B |
| All entry points        | 80,747 | 80,088 |        < 80,300 B |
| Eager language client   | 21,928 | 21,853 |        < 21.5 KiB |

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

### Where the memory went

- Line-aligned leaves share identical immutable chunks and lexer transitions. Distinct chunks can share a newline table only if every offset matches. Bracket sums stay local to the incoming state. Edits can skip whole shared subtrees in either direction when comparing revisions.
- A single weak reference allows callers that have only strings to share the last large immutable text. The lexer, length and every character must match. Collection can turn any hit into a rebuild. A late mismatch can cost an extra comparison. Passing an existing Text remains the cheapest way to open one.
- A fold owns its hidden count. At 10,000 CodeLens placements the layout array takes 280,448 B instead of 320,512 B. Diff line names store the source selector in the offset. Signed indices replace two occurrence tables. Hash collisions still require an exact comparison.
- A completion key holds both score and rank. Narrowing writes into the same array and only visible matches need decoding. Extra typed storage for 5,000 items falls from 100,000 to 40,000 B, excluding the supplied order, names and lowercase strings.
- Rows retain only the token capacity they need. The last short gradient pattern can reuse its CSS declaration across rows because it contains roles and columns only. Palette lookup still reads computed CSS for each surface, so theme and host changes are visible.

A live IDE view could keep a closed file alive through a short substring in a spare row. Switching clears those strings, labels, input text and GPU layouts. In a separate diagnostic during development, after switching a 20 MiB file to five characters and collecting twice, total page JS heap fell from 22,440,100 to 1,484,932 B for DOM and from 22,474,248 to 1,518,640 B for WebGPU. The extension suite also exercises the blurred input case and checks for growth after 120 preview cycles.

### WebGPU work

The geometry page counts WebGPU API requests on an actual 40-row one-line scroll at 2×. The same probe was applied to the baseline. These figures measure requested resources and submitted work. Physical residency, driver copies, GPU duration, power and scanout latency remain unknown.

| Metric                               |    Before |     After |
| ------------------------------------ | --------: | --------: |
| Initial ASCII RGBA atlas bytes       | 8,388,608 | 2,097,152 |
| Frame and glyph buffer bytes written |     6,032 |     1,552 |
| Instances requested                  |     3,912 |     2,952 |
| Draw calls                           |         3 |         2 |

Row positions grow backwards from the header and boxes grow forwards. This keeps both in one contiguous write. Glyph writes include vacated positions when a row shrinks. The narrower initial stride can grow earlier on wide lines. The atlas doubles on demand, so a large alphabet can still reach the original maximum and briefly require two textures during a copy.

### Comparing revisions and filtering completions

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

### Browser method

Headless Chrome 160.0.8195.44 on an Apple M6 at 2×, fresh isolated profiles, no frame cap or vsync. Browser comparisons ran serially on a machine in use. CPU frequency and load change during a run. Work times use the package's 0.142 ms probe normalization. The browser test preconnects WebGPU, warms the probe and generates text before starting the timer. First open includes the initial view and synchronous layout. First open does not include app loading, file IO or the full cost of device startup. Reopen creates a fresh document and view. Through-paint measurements include main-thread work through two animation frames.

The standard suite sends real key events and verifies inserted character counts. Its first reopen follows heap allocation sampling. The second reopen measures through paint separately, so it can be faster. In a development trace after profiling, 0.395 ms of 2.295 ms raw synchronous work went to the document and 1.900 ms to the view. Style recalculation took about 0.33 ms and layout about 0.08 ms. There was no major collection in that interval. Connecting reused the device. Neither sampling nor forced layout alone explains the whole gap.

The extension check closed 120 previews per renderer. Node and listener deltas were zero. Heap plus backing changes after warmup were +12,936 B DOM and +21,592 B GPU. Raw milliseconds follow.

| Action   | DOM median / p95 / max | GPU median / p95 / max |
| -------- | ---------------------- | ---------------------- |
| Preview  | 0.170 / 0.320 / 0.650  | 0.160 / 0.585 / 0.690  |
| Activate | 0.770 / 1.255 / 1.920  | 0.285 / 1.285 / 2.135  |
| Edit     | 0.105 / 0.195 / 0.310  | 0.040 / 0.165 / 0.475  |

### Standard JSON browser budget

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

### Repeated opens and heavy extensions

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

### Reproduction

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
