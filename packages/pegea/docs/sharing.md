# Sharing text, layout and GPU work

Comparison against `12cd841` with the same dependencies and release WASM. The significant download saving came from the IDE graph. The fast text paths help periodic inputs and revisions of live snapshots. New numbered files still require indexing. Cold views and the first reopen after allocation sampling remain variable.

## Downloads

Gzip bytes. Library sizes follow the package budget tests. Web numbers use individual level-9 streams from the production Vite build. Count the scripts named by index.html and their static dependencies once, then add the static closure of codeEditor. The final row also counts workers and lazy files. This excludes CSS, HTML, WASM and source maps.

| Payload                          |    Before |     After |
| -------------------------------- | --------: | --------: |
| Core                             |    40,695 |    40,607 |
| With WebGPU                      |    50,176 |    50,109 |
| Marginal commands and extensions |    29,684 |    29,608 |
| Normal                           |    76,100 |    75,977 |
| Combined                         |    79,860 |    79,717 |
| Eager LSP                        |    21,853 |    21,934 |
| Web startup, 57 chunks           |   881,494 |   873,887 |
| Including editor, 62 chunks      |   967,196 |   944,061 |
| All JS, 248 → 249 files          | 2,738,597 | 2,708,933 |

The web inliner copied the text model into recovery and other consumers and copied the diff implementation into both Git and split diff. Grouping the public core with its static imports and isolating shared diff files leaves languages, GPU and extension UI lazy. The extra file belongs to diff. The production build rejects duplicate text, view or diff modules. Desktop chunk rules are unchanged. The LSP client spends 81 extra bytes on completion and semantic-token changes. It now uses four instead of eight bytes per score for ordinary lists, skips sorting ordered results and avoids temporary arrays for sort strings and edit starts. Oversize lists retain exact ranks with 64-bit keys.

## Text and lexer

Minified Vite ES builds in Node. Each row rotates through baseline, candidate and a second instance of the baseline in one process. Eight warmups, then 35 samples per build. Cells give median / p95 / max in ms. The repeated cases scan the same 32,768-unit input 32 times. Overlap repeats `/*/` and newline, dense uses a block comment on every repeated record, long omits newlines, uniform repeats one letter and sparse puts a marker after 350 records. Distinct cases use 32 different chunks of numbered JSON, with a marker on each line or newlines replaced by spaces. Tokenization runs 3,000 times per sample.

Fresh builds use Text.create. Live uses Text.of on the same string, last alternates the last character. These run within one job so the existing weak reference survives. A zero is below displayed precision. Mixed repeats Latin, CJK, joined emoji and Arabic. The 20M fixture contains 270,000 numbered records (22,616,669 UTF-16 units).

| Operation              |            Before |             After |           Control |
| ---------------------- | ----------------: | ----------------: | ----------------: |
| overlap                | 4.014/4.390/5.706 | 0.228/0.236/0.240 | 4.088/4.150/5.558 |
| dense                  | 1.610/1.845/1.860 | 0.107/0.119/0.144 | 1.622/1.890/1.907 |
| long                   | 2.048/2.062/2.080 | 0.164/0.175/0.179 | 1.825/1.886/1.888 |
| uniform                | 1.621/1.627/1.628 | 0.129/0.136/0.137 | 1.392/1.621/1.628 |
| sparse                 | 0.038/0.038/0.055 | 0.038/0.040/0.044 | 0.038/0.038/0.040 |
| json                   | 0.353/0.363/0.370 | 0.339/0.369/0.369 | 0.361/0.375/0.378 |
| jsonSpec               | 0.514/0.544/0.549 | 0.493/0.527/0.529 | 0.526/0.542/0.547 |
| molangSpec             | 0.887/0.937/0.940 | 0.876/0.929/0.932 | 0.893/0.937/1.241 |
| 1M fresh               | 0.135/0.190/0.197 | 0.135/0.195/0.199 | 0.136/0.193/0.199 |
| 1M live                | 0.023/0.032/0.035 | 0.000/0.000/0.001 | 0.023/0.028/0.031 |
| 1M last                | 0.164/0.210/0.211 | 0.046/0.051/0.052 | 0.161/0.205/0.207 |
| 20M fresh              | 2.737/2.791/2.797 | 2.725/2.782/2.830 | 2.739/2.787/2.952 |
| 20M live               | 0.495/0.521/0.719 | 0.000/0.000/0.000 | 0.493/0.518/0.624 |
| 20M last               | 3.277/3.300/3.317 | 0.988/1.010/1.014 | 3.269/3.294/3.306 |
| mixed fresh            | 0.054/0.058/0.077 | 0.053/0.057/0.067 | 0.053/0.068/0.075 |
| mixed live             | 0.037/0.037/0.037 | 0.000/0.000/0.000 | 0.037/0.041/0.042 |
| mixed last             | 0.170/0.183/0.198 | 0.097/0.099/0.099 | 0.179/0.186/0.216 |
| numbered json          | 0.036/0.037/0.037 | 0.036/0.038/0.044 | 0.036/0.037/0.042 |
| numbered jsonSpec      | 0.040/0.043/0.044 | 0.040/0.045/0.047 | 0.040/0.045/0.047 |
| distinctDense json     | 1.811/1.920/1.939 | 1.896/1.967/3.174 | 1.864/1.894/1.899 |
| distinctDense jsonSpec | 1.967/1.988/1.990 | 1.831/2.028/2.036 | 1.807/2.014/2.039 |
| distinctLong json      | 2.367/2.385/2.405 | 2.493/2.543/2.545 | 2.350/2.586/2.595 |
| distinctLong jsonSpec  | 2.540/2.767/2.771 | 2.654/2.730/2.742 | 2.360/2.529/2.534 |

Exact string equality can reuse the original snapshot. A same-length replacement with a matching edge compares each old leaf, binds its numeric summaries to the new string when equal and scans mismatches. Neither edits nor the shared empty text retain the source field. Unrelated replacements with different edges get fresh line-aligned chunking. Equality still reads memory for distinct backing strings. A collected weak reference gives a fresh build.

The lexer skips an adjacent repeated span only when the bytes match and the transition vector for all incoming states is unchanged. The tests interrupt repetitions and count transition inputs. The package benchmark also exercises numbered JSONC with 0, 38 and 13,194 comments, overlap and single-unit reloads. Plain nonperiodic data can pay extra comparisons without skipping anything. Distinct long-line JSON took 2.493 ms versus 2.367 and 2.350 in the controls. The 1 MiB sparse scan held at 0.038 ms. The package benchmark measured fresh trees at 0.132, 0.144 and 1.923 ms for 0, 38 and 13,194 comments respectively.

A separate differential run compared packed flows on 1,800 interrupted periodic inputs across handwritten and compiled JSON and Molang. It also checked line counts, lexer state and bracket depth against the previous version over 300 equal-size revisions. All comparisons agreed.

## Rendering and lifetime

At 390 CSS pixels the geometry helper observed 2,952 → 1,352 instances at two draw calls over 40 rows, and 2,097,152 → 1,572,864 bytes of initial RGBA texture capacity. One-line transfer rose from 1,552 to 1,744 bytes. Pages of 16 glyphs share a vertical coordinate and grow for tall or dense windows. A single wide line no longer sets every row's width. Crossing a page boundary can relocate later slots and require extra uploads. The atlas grows on demand, so a larger character set can trigger growth sooner. These are command counts and requested sizes, not GPU timings or physical residency.

The extension lifecycle check closed 120 views per renderer. After warmup, heap deltas were 12,612 bytes DOM and 21,744 WebGPU, with zero extra nodes or listeners. Preview activation median / p95 / max was 0.720 / 1.340 / 2.205 ms DOM and 0.285 / 0.970 / 1.815 ms WebGPU. Editing inside preview was 0.105 / 0.205 / 0.350 and 0.045 / 0.140 / 0.585 ms respectively.

## Browser matrix

Headless Chrome on a shared Mac with frame limiting and GPU vsync disabled. Serialized runs used fresh profiles and the repository browser fixture. Sizes 1 and 20 target 2²⁰ and 20 × 2²⁰ UTF-16 units respectively, rounded up to whole records. JSON 1 uses guides. Other cases include guides, sticky lines, Git, search, directives, drag, selection matches, 80 CodeLens rows and the minimap. Molang uses the compiled lexer. Mixed includes combining marks, emoji, Arabic, Hebrew and CJK. GPU order was before, after, baseline control. DOM started with the candidate. Treat small differences and isolated spikes cautiously.

First is one open through paint after warmup. Reopen includes six fresh views after allocation profiling. Key, line scroll and three-page jump each have five batches of 24 frames after 20 warmups. Keys used browser input events with a length check. Values are probe-normalized main-thread ms per operation, using the repository 0.142 ms probe. Triples show median / nearest-rank p95 / max. With these small samples the last two coincide. They describe batch means for interactions. Far edits insert a comment opener before 50,000 Squirrel records and check the final state 101 times in raw ms.

| Case                 | First |              Reopen |               Key |            Scroll |              Jump |          Far edit |
| -------------------- | ----: | ------------------: | ----------------: | ----------------: | ----------------: | ----------------: |
| GPU json 1 before    | 10.93 |   1.277/2.657/2.657 | 0.481/0.609/0.609 | 0.090/0.155/0.155 | 0.205/0.261/0.261 | 0.000/0.005/0.060 |
| GPU json 1 after     |  8.95 |   1.330/2.698/2.698 | 0.425/0.626/0.626 | 0.090/0.177/0.177 | 0.199/0.219/0.219 | 0.000/0.005/0.065 |
| GPU json 1 control   |  8.87 |   1.239/2.787/2.787 | 0.555/0.789/0.789 | 0.100/0.248/0.248 | 0.215/0.309/0.309 | 0.000/0.005/0.070 |
| GPU json 20 before   | 15.51 | 6.102/11.281/11.281 | 1.381/1.709/1.709 | 0.163/0.264/0.264 | 0.504/0.513/0.513 | 0.000/0.005/0.050 |
| GPU json 20 after    |  20.3 | 5.523/10.561/10.561 | 0.856/0.883/0.883 | 0.201/0.299/0.299 | 0.480/0.521/0.521 | 0.000/0.005/0.080 |
| GPU json 20 control  | 15.63 | 6.323/11.448/11.448 | 1.550/1.712/1.712 | 0.196/0.326/0.326 | 0.584/0.693/0.693 | 0.000/0.005/0.060 |
| GPU mixed 1 before   | 60.19 |   3.293/4.367/4.367 | 0.940/1.604/1.604 | 0.239/0.479/0.479 | 0.629/0.651/0.651 | 0.000/0.005/0.070 |
| GPU mixed 1 after    | 22.17 |   3.042/4.176/4.176 | 0.930/1.650/1.650 | 0.248/0.413/0.413 | 0.582/0.657/0.657 | 0.000/0.005/0.085 |
| GPU mixed 1 control  | 27.41 |   5.068/5.985/5.985 | 0.941/1.525/1.525 | 0.393/0.472/0.472 | 0.799/0.904/0.904 | 0.000/0.005/0.075 |
| GPU molang 1 before  | 23.13 |   2.675/2.977/2.977 | 0.886/0.913/0.913 | 0.154/0.303/0.303 | 0.351/0.383/0.383 | 0.000/0.005/0.075 |
| GPU molang 1 after   | 12.31 |   2.118/2.885/2.885 | 0.756/0.775/0.775 | 0.145/0.203/0.203 | 0.358/0.380/0.380 | 0.000/0.005/0.075 |
| GPU molang 1 control | 12.88 |   2.187/3.045/3.045 | 0.758/0.849/0.849 | 0.188/0.230/0.230 | 0.355/0.366/0.366 | 0.000/0.005/0.075 |
| DOM json 1 before    |  9.05 |   2.826/3.512/3.512 | 0.725/0.808/0.808 | 0.082/0.325/0.325 | 0.678/0.735/0.735 | 0.000/0.005/0.070 |
| DOM json 1 after     |  8.04 |   3.416/4.662/4.662 | 0.691/0.752/0.752 | 0.100/0.180/0.180 | 0.734/0.816/0.816 | 0.000/0.010/0.080 |
| DOM json 1 control   |  7.35 |   2.976/3.646/3.646 | 0.929/1.043/1.043 | 0.087/0.341/0.341 | 0.685/0.713/0.713 | 0.000/0.005/0.065 |
| DOM json 20 before   | 17.75 | 5.864/10.842/10.842 | 0.775/0.997/0.997 | 0.144/0.405/0.405 | 0.928/1.001/1.001 | 0.000/0.005/0.055 |
| DOM json 20 after    | 17.64 | 5.824/10.856/10.856 | 0.795/1.247/1.247 | 0.151/0.462/0.462 | 0.952/0.976/0.976 | 0.000/0.005/0.055 |
| DOM json 20 control  |  17.9 | 5.913/10.779/10.779 | 0.815/1.033/1.033 | 0.143/0.439/0.439 | 0.923/1.010/1.010 | 0.000/0.005/0.055 |
| DOM mixed 1 before   | 17.33 |   4.124/5.490/5.490 | 0.919/1.385/1.385 | 0.148/0.416/0.416 | 0.818/0.883/0.883 | 0.000/0.005/0.080 |
| DOM mixed 1 after    | 19.56 |   5.511/6.294/6.294 | 0.984/1.116/1.116 | 0.194/0.471/0.471 | 0.992/1.052/1.052 | 0.000/0.005/0.090 |
| DOM mixed 1 control  | 19.99 |   4.313/5.417/5.417 | 0.999/1.352/1.352 | 0.142/0.459/0.459 | 0.834/0.839/0.839 | 0.000/0.005/0.095 |
| DOM molang 1 before  | 13.08 |   4.588/4.931/4.931 | 0.877/1.077/1.077 | 0.148/0.499/0.499 | 0.607/0.648/0.648 | 0.000/0.005/0.075 |
| DOM molang 1 after   | 11.13 |   4.538/4.884/4.884 | 0.964/1.240/1.240 | 0.146/0.451/0.451 | 0.601/0.620/0.620 | 0.000/0.005/0.085 |
| DOM molang 1 control | 14.06 |   4.838/5.034/5.034 | 0.917/1.053/1.053 | 0.149/0.473/0.473 | 0.605/0.617/0.617 | 0.000/0.005/0.070 |

Allocation sampling used 80 operations each at a 512-byte interval including collected objects. Values are estimated bytes per operation. Live and closed show CDP heap / backing storage deltas in KiB against the empty warmed page after forced collection. They include browser harness and code overhead. Moving storage from typed arrays to ordinary arrays can increase heap while reducing backing bytes.

| Case                 | Key B | Scroll B |      Live KiB |  Closed KiB |
| -------------------- | ----: | -------: | ------------: | ----------: |
| GPU json 1 before    |  5310 |      601 |   1460.8/61.5 |   807.7/2.4 |
| GPU json 1 after     |  4915 |      588 |   1478.6/48.6 |   807.6/2.7 |
| GPU json 1 control   |  5147 |      641 |   1460.8/61.5 |   807.5/2.4 |
| GPU json 20 before   |  7702 |     1033 | 21318.9/228.4 | 1166.2/11.0 |
| GPU json 20 after    |  7686 |      960 | 21272.9/208.6 | 1162.5/11.0 |
| GPU json 20 control  |  7887 |     1337 | 21318.9/228.4 | 1166.1/11.0 |
| GPU mixed 1 before   |  7954 |     2544 |  2700.2/222.8 |  1145.3/9.5 |
| GPU mixed 1 after    |  8773 |     2952 |  2701.7/180.8 |  1141.7/9.3 |
| GPU mixed 1 control  |  8527 |     2762 |  2700.2/222.8 |  1145.1/9.5 |
| GPU molang 1 before  |  7583 |     1442 |  1655.5/229.5 | 1137.6/13.7 |
| GPU molang 1 after   |  7600 |     1535 |  1662.5/206.9 | 1131.2/13.6 |
| GPU molang 1 control |  7833 |     1413 |  1664.5/229.5 | 1137.5/13.7 |
| DOM json 1 before    |  3966 |      713 |   1415.5/16.3 |   785.1/0.5 |
| DOM json 1 after     |  4104 |      665 |    1424.3/5.5 |   780.1/0.8 |
| DOM json 1 control   |  4014 |      721 |   1415.5/16.3 |   785.3/0.5 |
| DOM json 20 before   |  6215 |     1169 | 21288.5/183.2 |  1138.4/9.0 |
| DOM json 20 after    |  6316 |     1131 | 21224.0/172.7 |  1135.0/9.2 |
| DOM json 20 control  |  6062 |     1219 | 21288.8/183.2 |  1138.4/9.0 |
| DOM mixed 1 before   |  6555 |     1308 |  2556.3/177.6 |  1089.3/7.6 |
| DOM mixed 1 after    |  6744 |     1111 |  2544.5/166.8 |  1082.4/7.3 |
| DOM mixed 1 control  |  6768 |     1451 |  2549.3/177.6 |  1089.5/7.6 |
| DOM molang 1 before  |  6402 |     1520 |  1577.6/176.1 |  1115.5/7.9 |
| DOM molang 1 after   |  6346 |     1427 |  1588.6/171.3 |  1105.5/7.8 |
| DOM molang 1 control |  6309 |     1725 |  1577.6/176.1 |  1115.5/7.9 |

### Mixed text check

The first DOM mixed sample had slower typing, jumps and reopen. Two further turns per renderer rotated order and used fresh profiles. Below are medians across the three profile medians, with the original run included. Allocation figures are medians of the three profile estimates. The initial matrix preceded the unrelated-file edge check. These fixtures reopen identical sources or change lengths, so they bypass that branch.

| Case                |   Key | Scroll |  Jump | Reopen | Key B | Scroll B |
| ------------------- | ----: | -----: | ----: | -----: | ----: | -------: |
| GPU mixed 1 before  | 0.661 |  0.239 | 0.621 |  3.398 |  8073 |     2771 |
| GPU mixed 1 after   | 0.795 |  0.248 | 0.575 |  3.837 |  8773 |     3120 |
| GPU mixed 1 control | 0.788 |   0.24 | 0.796 |   3.89 |  8527 |     2762 |
| DOM mixed 1 before  | 0.919 |  0.148 | 0.818 |  4.124 |  6555 |     1447 |
| DOM mixed 1 after   | 0.859 |  0.151 | 0.823 |  4.352 |  6725 |     1190 |
| DOM mixed 1 control | 0.999 |  0.142 | 0.822 |  4.313 |  6841 |     1432 |

The median DOM mixed key improved, and scrolling allocated fewer bytes. GPU mixed jumps got cheaper. GPU mixed key time and reopen tracked the slower baseline control. Sampled GPU allocations increased for both typing and scrolling. There is no consistent mixed-text win across renderers.

### Standard browser limits

Three alternating baseline and candidate profiles per renderer with the default numbered JSON fixture. Each used the repository browser benchmark with one round and samples enabled. The table aggregates those samples using the same median as the gate. Values are scaled ms unless labeled. The first reopen follows allocation sampling. The next open has just seen the same text and includes an extra frame through paint. One earlier candidate smoke profile missed the GPU reopen limit at 2.94 ms. The DOM smoke profile passed. Both are excluded from this paired comparison. A baseline DOM run timed out waiting for a frame and was repeated in a fresh browser.

| Metric                           |          GPU before |         GPU after |          DOM before |         DOM after |
| -------------------------------- | ------------------: | ----------------: | ------------------: | ----------------: |
| open 1 MB, first time: document  |   1.188/1.279/1.279 | 1.207/1.572/1.572 |   1.394/1.443/1.443 | 1.496/1.517/1.517 |
| open 1 MB, first time: gpu       |   0.000/0.000/0.000 | 0.000/0.004/0.004 |   0.000/0.000/0.000 | 0.000/0.000/0.000 |
| open 1 MB, first time: view      | 5.919/10.521/10.521 | 5.781/7.073/7.073 |   5.727/5.911/5.911 | 5.820/6.289/6.289 |
| open 1 MB, first time: total     | 7.107/11.799/11.799 | 6.963/8.648/8.648 |   7.121/7.354/7.354 | 7.316/7.806/7.806 |
| Heap with 1 MiB open (MB)        |   1.496/1.496/1.496 | 1.516/1.516/1.516 |   1.450/1.450/1.450 | 1.459/1.459/1.459 |
| type                             |   0.574/1.192/1.192 | 0.474/0.599/0.599 |   0.695/0.705/0.705 | 0.688/0.702/0.702 |
| type, 8 keys a second            |   1.526/1.979/1.979 | 1.286/1.509/1.509 |   1.459/1.633/1.633 | 1.450/1.689/1.689 |
| scroll by a line                 |   0.102/0.113/0.113 | 0.103/0.106/0.106 |   0.086/0.088/0.088 | 0.085/0.095/0.095 |
| scroll frame, median             |   0.020/0.020/0.020 | 0.020/0.025/0.025 |   0.020/0.020/0.020 | 0.020/0.020/0.020 |
| scroll frame, p95                |   0.050/0.060/0.060 | 0.060/0.060/0.060 |   0.060/0.065/0.065 | 0.060/0.065/0.065 |
| scroll frame, max                |   0.125/0.155/0.155 | 0.165/0.175/0.175 |   0.655/0.685/0.685 | 0.690/0.825/0.825 |
| scroll by a line, slowest frames |   0.112/0.126/0.126 | 0.118/0.120/0.120 |   0.702/0.717/0.717 | 0.710/0.765/0.765 |
| jump 3 pages                     |   0.224/0.228/0.228 | 0.209/0.215/0.215 |   0.515/0.524/0.524 | 0.521/0.523/0.523 |
| garbage per typed character KiB  |   3.937/3.969/3.969 | 4.018/4.291/4.291 |   4.046/4.128/4.128 | 3.989/4.105/4.105 |
| garbage per scrolled line KiB    |   0.507/0.522/0.522 | 0.452/0.527/0.527 |   0.472/0.473/0.473 | 0.443/0.554/0.554 |
| open 1 MB, next time             |   3.217/3.810/3.810 | 3.093/3.541/3.541 |   2.870/2.930/2.930 | 2.887/2.918/2.918 |
| open and paint 1 MB, next time   |   1.547/1.684/1.684 | 1.532/2.994/2.994 |   2.890/3.007/3.007 | 2.609/3.003/3.003 |
| open 20 MB, next time            | 8.427/11.443/11.443 | 8.950/9.290/9.290 | 9.529/12.312/12.312 | 9.628/9.813/9.813 |
| type in 20 MB                    |   0.458/0.484/0.484 | 0.420/0.510/0.510 |   0.650/0.701/0.701 | 0.636/0.669/0.669 |
| jump 3 pages in 20 MB            |   0.200/0.212/0.212 | 0.178/0.194/0.194 |   0.592/0.604/0.604 | 0.593/0.636/0.636 |
| Heap after close (MB)            |   0.927/0.932/0.932 | 0.932/0.932/0.932 |   0.854/0.854/0.854 | 0.853/0.853/0.853 |

WebGPU missed one median limit. The first 1 MiB reopen after profiling improved from 3.22 to 3.09 ms against a 2.6 ms budget. DOM met all median limits on both versions. Median 20 MiB opening got slower on both renderers even as the worst sample improved. The standard fixture used slightly more JS heap with 1 MiB open. Typing allocated more on GPU and less on DOM. Scroll allocation fell for both.

The target is 8.33 ms for the entire frame. Cold work can exhaust it before other IDE work, and the 20 MiB fixture remains expensive. Same-build variance, short samples, sampling overhead and CPU frequency changes limit cross-run conclusions. These measurements omit file I/O, network, display latency, physical phone behavior and GPU hardware counters. The browser probes measure task time, not delivered refresh rate.
