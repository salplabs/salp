# How Catena works

Catena keeps card data separate from the list of things to draw.

- **The graph is numbers in arrays.** Nodes, rows, pins and wires are indexes. `box` has four floats per node, and pin `row * 2 + side` belongs to a row, so nothing has to be looked up.
- **Short cards pay for their actual rows.** Up to eight rows fit exactly. Larger ranges grow geometrically. Seven words per slot share one backing store. Checking the ninth incoming link tells us whether a pin is busy.
- **Changes start at subscription.** `graph.watch()` returns an initial order flag and empty slot lists. Read the initial snapshot directly. Label edits invalidate text, pin state updates packed rows, and only node changes invalidate the minimap.
- **The two renderers use the same draw list format.** Card IDs come first, followed by wire endpoints and IDs. Include crossing curves even if both endpoints are outside. Camera movement and card displacement consume the 120-pixel margin. A group move consumes the largest displacement once. Repeated moves of one card accumulate.
- **The GPU keeps card columns.** A move normally updates 16 bytes of geometry and 8 bytes of state. The shader reads wire ends from those columns. A mask of 32 row bands skips empty stretches of pins without changing draw order.
- **Events only write down where the pointer is.** The next frame does the work once.
- **Text is laid out when a card is seen for the first time.** Glyphs are drawn once per size, and a zoom scales the last size until the next one is ready.
- **The DOM reuses its elements.** It builds rows only at zoom levels that display them and retains up to 64 spare cards.
- **Finding a card looks at all of them.** Their boxes are next to each other in memory, so that's faster than keeping an index up to date.

| File           | What it does                                                               |
| -------------- | -------------------------------------------------------------------------- |
| `graph.ts`     | The data, and who wants to know what changed                               |
| `geometry.ts`  | What is at a point or in a rectangle                                       |
| `view.ts`      | Pointers, wheel, camera and selection                                      |
| `scene.ts`     | Everything on the screen besides the graph, and what a surface has to draw |
| `gpu/`, `dom/` | The two surfaces                                                           |
| `minimap.ts`   | The small map in the corner                                                |

## Test and measure a change

```sh
pnpm -C packages/catena test                       # tests, with a limit of 24.9 KiB for the engine
pnpm -C packages/catena bench:browser --rounds=3
pnpm -C packages/catena bench:browser --rounds=3 --dom
```

The benchmark opens a browser without a window. It fails if something is slower than in `bench/limits.json`, or if a closed graph leaves memory behind. Only raise a limit as a decision of its own.

## What changed on the 4,800-card graph

A is the Flow Studio branch at `bc4d23f`. B includes the compact graph and both surfaces.
A and B used the same corrected fixture with 7,680 wires. The old one-card drag
selected every card because `slice(-0)` returns the whole array. Each drag now
starts with a clean selection and checks the number of cards that actually moved.

### Browser work

Fresh headless Chrome processes on one Mac, 1,400 × 1,000 at 2×, in ABBA then BAAB
order per backend. Each cell gives the median and maximum of four runs. Nearest-rank
p95 equals the maximum with this sample size. Each action averaged 20 animation
frames after five warmups. These are unscaled Chrome TaskDuration deltas in ms.
They include script, style and layout on the main thread. They exclude driver,
compositor, display and physical input latency. Open includes construction and the
next animation frame. A warm open reuses the page, device and pipelines. Memory
is the increase in JS heap plus backing storage after forced collection in decimal MB.

| Work                     |           GPU A |           GPU B |           DOM A |           DOM B |
| ------------------------ | --------------: | --------------: | --------------: | --------------: |
| Cold open                | 22.000 / 24.562 | 22.386 / 25.271 | 11.363 / 11.691 | 10.952 / 11.063 |
| Live MB                  |   2.547 / 2.548 |   1.953 / 1.954 |   2.264 / 2.264 |   1.697 / 1.697 |
| After close MB           |   0.295 / 0.295 |   0.302 / 0.302 |   0.161 / 0.161 |   0.159 / 0.159 |
| Warm open                |   6.380 / 8.432 |   5.608 / 5.692 |  7.882 / 10.546 |   7.369 / 7.464 |
| Pan                      |   0.163 / 0.191 |   0.160 / 0.203 |   0.737 / 1.105 |   0.817 / 1.051 |
| Zoom                     |   0.391 / 0.455 |   0.440 / 0.483 |   0.687 / 0.713 |   0.599 / 0.645 |
| Hover                    |   0.265 / 0.332 |   0.260 / 0.284 |   0.439 / 0.520 |   0.356 / 0.368 |
| Select                   |   0.300 / 0.338 |   0.304 / 0.318 |   0.384 / 0.464 |   0.317 / 0.322 |
| Rename                   |   0.256 / 0.292 |   0.218 / 0.468 |   0.242 / 0.251 |   0.198 / 0.201 |
| Connect                  |   0.223 / 0.273 |   0.280 / 1.025 |   0.417 / 0.471 |   0.311 / 0.323 |
| Drag one                 |   0.155 / 0.169 |   0.176 / 0.486 |   0.851 / 0.921 |   0.738 / 0.884 |
| Drag 500                 |   0.158 / 0.193 |   0.215 / 0.412 |   0.822 / 0.975 |   0.727 / 0.844 |
| Drag all non-frame cards |   0.210 / 0.218 |   0.223 / 0.255 |   1.011 / 1.119 |   0.885 / 0.920 |
| Pan after fit            |   0.178 / 0.206 |   0.153 / 0.201 |   4.366 / 4.432 |   2.236 / 2.270 |

An additional all-visible fixture fits all groups and cards into the viewport,
asserts the bounds and includes the minimap. The original tall fixture hit minimum
zoom before the whole graph fit. Keep its limits for continuity. In one 42-frame
pan sample on each build, DOM main-thread time fell from 471 to 15.5 ms and
element count from 63,125 to 9,937. A 720-card run fell from 11.4 to 1.36 ms.
The full DOM stress view still exceeds 8.33 ms. Chromium was especially slow
flattening thousands of sparse transformed cards. Sharing a 3D context at far
zoom helped. Switching to absolute left/top placement did little. Promoting every
card individually would risk thousands of compositor layers. Browser-managed
layer memory was unavailable.

### Render passes

Run `node packages/catena/bench/render.mjs` separately. It requests timestamp
queries where available and reports median, p95 and maximum GPU pass time over
42 frames after eight warmups. It also checks vertices, writeBuffer bytes and
explicit resource destruction. This instrumentation stays out of normal CPU runs.

| Work                           |                     A |                     B |
| ------------------------------ | --------------------: | --------------------: |
| Near pan, GPU ms               | 1.114 / 1.180 / 1.180 | 0.721 / 0.852 / 0.918 |
| Rename, GPU ms                 | 1.114 / 1.180 / 1.180 | 0.786 / 0.852 / 0.852 |
| Pan vertices per frame         |               714,029 |                41,953 |
| Rename buffer bytes per frame  |               157,501 |                   156 |
| Connect buffer bytes per frame |               102,435 |                 1,403 |
| Near buffer bytes              |               693,504 |               542,984 |
| Near texture bytes             |            23,330,816 |            23,109,632 |

B took 3.473 / 3.539 / 3.539 ms for the full overview on the GPU. Timestamps
are quantized. Byte counts are logical descriptors, excluding query infrastructure,
driver caches and swap chains. The full-resolution depth attachment dominates
texture memory. Both tracked resource totals reached zero on close. A shared
device, pipelines and screen pool can survive between graphs.

### Source and layout

The editor-flow speed fixture projects 776,192 characters into 5,105 cards and
3,301 wires. Two fresh Node processes per build ran in ABBA order. Each cell is
the average of the two run medians, the larger p95 and the worst maximum in ms.
The graph action produces a source edit, applies it, then undoes it. It checks
wire counts in both directions. The unit test also checks the entire restored text.

| Operation            |                      A |                      B |
| -------------------- | ---------------------: | ---------------------: |
| Value edit ×200      | 0.0094 / 0.031 / 0.492 | 0.0048 / 0.044 / 0.470 |
| Name edit ×200       |  0.054 / 0.104 / 0.625 |  0.055 / 0.127 / 0.539 |
| Project ×30          |    7.22 / 9.88 / 11.58 |    6.31 / 9.25 / 12.01 |
| Connect and undo ×80 |  0.042 / 0.105 / 0.973 |  0.046 / 0.087 / 1.164 |

Projection and value edits improved at the median. Names and connection edits
show no reliable gain. These tests exercise the editor model without browser paint.

### Size and limits

A standalone Vite library build fell from 83,284 to 80,631 bytes, or 25,737 to
25,386 bytes gzip. Production IDE builds put the shared graph-theme chunk at
69.62 → 66.93 kB (24.48 → 24.35 kB gzip) and flowFeatureContribution at
149.90 → 149.77 kB (49.47 → 49.43 kB gzip). Compressed savings are modest.
The package size test now caps the engine at 24.9 KiB gzip.

The standard 80-frame browser runs scale timings by a fixed CPU workload.
Both final single-browser runs **missed timing limits**. WebGPU missed both
cold opens, the stress warm open and the small overview. DOM missed both cold
opens, several drag and zoom cases, small rename, stress hover and the stress
overview (29.1 ms scaled). No existing threshold was raised. Memory, sampled
allocations and repeated-close limits passed. Stress pan and single drag sampled
0.71 and 1.07 KiB per frame on WebGPU, 1.40 and 1.83 on DOM. Twenty small
reopens left an average 2.72 and 1.42 kB per graph respectively.

A separate ABBA check following the standard 720 then 4,800 sequence found
720-card WebGPU cold opens of 19.48 and 18.03 ms on A, 20.76 and 18.49 on B.
Even consecutive B runs of the 4,800-card case produced scaling factors of
0.58 and 1.90. Their raw warm opens were 18.83 and 18.14 ms, which became
32.43 and 9.55 ms after scaling. This sequence reloads the benchmark page and
collects garbage between opens. It measures a different workload from the fresh
stress-only table. Neither experiment establishes a consistent cold-open gain.
The draw list trades some CPU work during edits and zooms for fewer vertices.
Individual interactions sometimes got slower. No phone, physical input or
non-Chromium browser was measured.

At identical camera positions, WebGPU near and overview screenshots and the near
DOM screenshot matched A pixel for pixel. In the DOM overview 215,811 of
5,112,800 pixels changed, with a mean maximum channel difference of 0.27 out
of 255 across the image. 1,056 pixels differed by more than 32 in any channel.
The far DOM compositing change is worth checking across browsers.
