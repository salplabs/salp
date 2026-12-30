# How Catena works

Catena keeps card data separate from the list of things to draw.

- **The graph is numbers in arrays.** Nodes, rows, pins and wires are indexes. `box` has four floats per node, and pin `row * 2 + side` belongs to a row, so nothing has to be looked up.
- **Short cards pay for their actual rows.** Up to eight rows fit exactly. Larger ranges grow geometrically. Each family of columns grows in one allocation. Rows need five words per slot. Checking the ninth incoming link tells us whether a pin is busy.
- **Changes start at subscription.** `graph.watch()` returns an initial order flag and empty slot lists. Read the initial snapshot directly. Label edits invalidate text, pin state updates packed rows, and only node changes invalidate the minimap.
- **The two renderers use the same draw list format.** Card IDs come first, followed by wire endpoints and IDs. Include crossing curves even if both endpoints are outside. To find them, look at the piece of the curve between the upper and the lower edge of the view: most long wires pass far beside it. Camera movement and card displacement consume the 120-pixel margin. A group move consumes the largest displacement once. Repeated moves of one card accumulate.
- **The GPU keeps card columns.** A move normally updates 16 bytes of geometry and 8 bytes of state. The shader reads wire ends from those columns. One bit for every 32 rows says which pins to draw, so a card far away from the others does not have everything between them drawn.
- **Events only write down where the pointer is.** The next frame does the work once.
- **The graph has no texts.** Its owner answers `label(row)` and `detail(row)`, and is only asked for cards on the screen. `graph.rewrite(node)` says that the texts of a card are others now.
- **Text is laid out when a card is seen for the first time.** Glyphs are drawn once per size, and a zoom scales the last size until the next one is ready.
- **The DOM only has elements for cards that can be read.** They are used again for other cards and stay until the graph closes, because freeing many at once takes longer than a frame. Below a scale of 0.42, where rows are hidden, there are none: the canvas below draws the cards, with one path per color, because thousands of single rectangles cost several times as much. It uses the current path of the canvas: Chrome needs up to 17 ms to free `Path2D` objects of this size. Selected cards are drawn last. Two other cards that overlap from far away can show the wrong header on top.
- **Elements arrive in slices.** At most about 40 rows get theirs in one frame, those in the view first. Until then, the canvas draws the card. Frames are always on the canvas. When the camera rests, their names and those of far cards are put inside of the canvas element, where screen readers find them.
- **Moving the camera moves one layer.** Both canvases and all elements are in it, with 120 CSS pixels of slack on each side. It is drawn again when the view leaves it, above 1.25× or at rest.
- **The GPU gets ready before there is a graph.** `prepareGraph(font, usesGpu)` belongs where the code of an editor loads. It compiles the programs and draws the letters, 32 per frame. A graph that opens afterwards starts on the GPU at once, and the DOM does nothing. All graphs share the letters of a font. Without it, the DOM draws until the GPU is ready.
- **Hit testing reuses the draw list.** Nodes, pins and wires outside its guaranteed bounds or awaiting a geometry edit use a full scan. A connection edit records the lowest dirty wire ID. Only the suffix starting there needs rebuilding.

| File           | What it does                                                               |
| -------------- | -------------------------------------------------------------------------- |
| `graph.ts`     | The data, and who wants to know what changed                               |
| `geometry.ts`  | What is at a point or in a rectangle                                       |
| `view.ts`      | Pointers, wheel, camera and selection                                      |
| `scene.ts`     | Everything on the screen besides the graph, and what a surface has to draw |
| `shapes.ts`    | Rectangles and curves for a canvas, sorted by how they are painted         |
| `gpu/`, `dom/` | The two surfaces                                                           |
| `minimap.ts`   | The small map in the corner                                                |

## Test and measure a change

```sh
pnpm -C packages/catena test                       # tests, with a limit of 25 KiB for the engine
pnpm -C packages/catena bench:browser --rounds=3
pnpm -C packages/catena bench:browser --rounds=3 --dom
node packages/catena/bench/frames.mjs [--dom]      # every single frame, from a trace
```

The benchmark opens a browser without a window. It fails if something is slower than in `bench/limits.json`, or if a closed graph leaves memory behind. Only raise a limit as a decision of its own.

## Every frame on the 4,800-card graph

A 120 Hz screen leaves 8.33 ms per frame. `bench/frames.mjs` traces Chrome and
adds up the CPU time of the main thread in each frame, so an average can't hide
a slow one. The graph has 4,800 cards and 7,680 wires. "Before" is commit
`3f2cc302^`. Each cell is median / p95 / worst in ms, with the number of frames
over 8.33 ms in brackets.

DOM, four browsers per version, machine load around 35:

| Step             | Before                      | After                   |
| ---------------- | --------------------------- | ----------------------- |
| Cold open        | 2.14 / 11.22 / 11.22 (6)    | 2.32 / 6.21 / 7.33 (0)  |
| Pan              | 0.64 / 1.38 / 3.65 (0)      | 0.54 / 1.36 / 3.10 (0)  |
| Zoom             | 0.65 / 1.48 / 2.55 (0)      | 0.46 / 1.51 / 2.73 (0)  |
| Drag one card    | 0.27 / 1.19 / 1.72 (0)      | 0.28 / 1.27 / 1.59 (0)  |
| Enter overview   | 2.16 / 96.60 / 106.19 (4)   | 2.67 / 5.16 / 5.16 (0)  |
| Pan in overview  | 4.34 / 13.29 / 26.90 (68)   | 0.45 / 1.71 / 3.96 (0)  |
| Zoom in overview | 2.13 / 10.10 / 22.07 (33)   | 0.52 / 1.60 / 2.75 (0)  |
| Drag in overview | 13.35 / 18.90 / 23.43 (290) | 2.53 / 3.82 / 13.59 (4) |
| Leave overview   | 0.09 / 64.28 / 64.98 (4)    | 1.64 / 8.01 / 10.43 (1) |

WebGPU, two runs of two browsers per version, load 25 to 28. Ranges span the runs:

| Step           | Before               | After                           |
| -------------- | -------------------- | ------------------------------- |
| Cold open      | worst 10.76 to 11.87 | worst 6.54 to 7.40              |
| Pan            | 0.38 / 0.60 / 1.29   | 0.30–0.41 / 0.50–0.62 / 1.0–1.3 |
| Zoom           | 0.39 / 3.13 / 4.91   | 0.33–0.43 / 3.0 / 5.4–5.7       |
| Drag one card  | 0.43 / 0.62 / 1.04   | 0.33–0.46 / 0.5–0.7 / 1.0       |
| Enter overview | worst 5.01 to 6.74   | worst 4.17 to 6.78              |

These opens call `prepareGraph` first, whose own worst frame was 7.06 ms with
WebGPU and 4.63 ms with the DOM. Without it, the worst cold frame was 11.76 and
9.30 ms.

### Without path objects

After that pass, dragging in the DOM overview and leaving it still had late
frames. Traces showed why: Chrome was freeing `Path2D` objects
(`CppGC.SweepInLowPriorityTask`), about ten per frame with thousands of shapes
each, in single tasks of 12 to 17 ms. Shapes are now kept in one array of
numbers and drawn with the current path of the canvas, and card elements are
kept until the graph closes. "Before" is commit `2413ae59`. Both versions
alternated, three runs of three browsers each, at a machine load of 39 to 135 for the DOM
and 155 to 184 for WebGPU.
Each cell is the worst frame of each run in ms, with all frames over 8.33 ms in
brackets.

| Step             | DOM before               | DOM after          | WebGPU before      | WebGPU after       |
| ---------------- | ------------------------ | ------------------ | ------------------ | ------------------ |
| Cold open        | 7.17 / 6.40 / 6.41       | 7.23 / 6.87 / 8.06 | 5.51 / 7.16 / 5.88 | 8.04 / 7.74 / 6.02 |
| Warm open        | 3.42 / 2.48 / 3.32       | 2.58 / 2.46 / 3.28 | 2.33 / 2.00 / 2.04 | 2.45 / 2.05 / 2.94 |
| Pan              | 2.82 / 3.82 / 2.93       | 3.67 / 4.39 / 3.30 | 0.99 / 0.93 / 1.29 | 1.56 / 1.23 / 1.45 |
| Zoom             | 2.98 / 2.53 / 3.76       | 4.57 / 3.24 / 3.47 | 4.20 / 5.84 / 5.60 | 6.74 / 6.02 / 5.05 |
| Drag one card    | 1.69 / 1.52 / 2.07       | 1.77 / 2.88 / 1.63 | 0.76 / 0.76 / 1.09 | 0.90 / 0.84 / 0.81 |
| Drag all cards   | 3.92 / 1.86 / 3.42       | 2.53 / 3.40 / 2.38 | 0.91 / 1.09 / 1.02 | 0.93 / 1.09 / 1.19 |
| Enter overview   | 3.79 / 4.10 / 5.09       | 5.37 / 5.25 / 4.97 | 4.16 / 4.73 / 4.65 | 3.99 / 4.06 / 3.41 |
| Pan in overview  | 4.09 / 4.16 / 4.85       | 4.02 / 5.84 / 4.43 | 3.19 / 3.68 / 2.50 | 1.73 / 1.68 / 2.14 |
| Zoom in overview | 2.60 / 1.72 / 3.04       | 2.61 / 2.50 / 2.33 | 2.18 / 1.98 / 1.36 | 1.48 / 1.90 / 2.69 |
| Drag in overview | 10.04 / 6.35 / 10.70 (4) | 5.33 / 5.51 / 4.97 | 1.81 / 2.43 / 2.18 | 4.55 / 1.77 / 1.30 |
| Leave overview   | 10.11 / 7.44 / 12.79 (2) | 5.26 / 3.94 / 4.43 | 0.99 / 1.17 / 1.08 | 0.79 / 0.81 / 0.86 |

No frame of the new version was late, out of about 7,000 per renderer. That
leaves little room in a cold open, whose worst frame took 8.06 ms with the DOM
and 8.04 ms with WebGPU, and entering the DOM overview took about 1 ms longer than before. Neither came back in two
more alternating runs per renderer at a load around 50: cold opens took 6.95 and 5.72 ms at worst
with the DOM (8.57 and 6.63 before) and 6.12 and 4.53 with WebGPU (4.84 and 5.01 before), and
entering the DOM overview 5.79 and 4.87 (5.62 and 5.81 before). WebGPU enters it faster because `prepareGraph` now also draws the
letters in the size of the overview. Safari wasn't measured.

The arrays and kept elements cost 0.05 to 0.06 MB per graph (1.47 MB with WebGPU,
1.37 MB with the DOM). A drag in the DOM makes 2.4 to 2.5 KB of garbage per frame
instead of 1.8 to 2.0. Under a load above 160, `bench/browser.mjs`
was over 6 and 7 of its DOM limits, and over 4 and 7 with the old code. With
WebGPU it was over 2, and 3 with the old code. That has to be repeated on a quiet
machine.

The sections below describe the earlier passes, which measured averages.

## What changed on the 4,800-card graph

A is Flow Studio at `bc4d23f`, B the first pass at `3dc79cd` and C the second pass.
All three used the same corrected fixture with 7,680 wires. Each drag clears selection
and checks its real count. The previous one-card case selected everyone via `slice(-0)`.
The original tall fit reaches minimum zoom with cards still outside. The separate
overview regroups the same cards, verifies that they all fit and adds the minimap.

### Browser work

Fresh headless Chrome processes on one Mac at 1,400 × 1,000 and 2× density,
in ABC, CBA, BCA order per backend. The one-minute system load ranged from
1.76 to 5.51 at launch. Timing runs were serialized with other projects. Each
cell gives the median / maximum across three runs. Nearest-rank p95 equals
the maximum at this sample size. Each action averages 20 animation frames
after five warmups, or 12 after three for the overview. Open includes
construction and the next animation frame. A warm open reuses the page,
device and pipelines. Entry includes moving cards, fitting and creating the map.

Times are unscaled Chrome TaskDuration deltas in ms, including script, style
and layout. They exclude driver, compositor, presentation and physical input
latency. Memory is the increase in JS heap plus backing storage after forced
collection in decimal MB. Browser layers and native paths are outside this metric.

#### WebGPU

| Work                     |               A |               B |               C |
| ------------------------ | --------------: | --------------: | --------------: |
| Cold open                | 21.460 / 23.901 | 21.429 / 22.416 | 21.740 / 22.279 |
| Live MB                  |   2.547 / 2.547 |   1.953 / 1.953 |   1.833 / 1.833 |
| After close MB           |   0.295 / 0.295 |   0.302 / 0.302 |   0.303 / 0.303 |
| Warm open                |   7.786 / 8.175 |   7.736 / 8.927 |  8.159 / 12.241 |
| Pan                      |   0.384 / 0.622 |   0.359 / 0.476 |   0.339 / 0.529 |
| Zoom                     |   1.422 / 1.476 |   1.030 / 1.647 |   1.285 / 1.752 |
| Hover                    |   1.019 / 1.025 |   0.899 / 0.983 |   0.661 / 0.669 |
| Select                   |   0.552 / 0.662 |   0.571 / 0.695 |   0.365 / 0.580 |
| Rename                   |   0.494 / 0.550 |   0.424 / 0.491 |   0.240 / 0.367 |
| Connect                  |   0.514 / 0.869 |   0.882 / 1.251 |   0.404 / 0.575 |
| Drag one                 |   0.346 / 0.454 |   0.336 / 0.686 |   0.258 / 0.327 |
| Drag 500                 |   0.264 / 0.413 |   0.408 / 0.592 |   0.275 / 0.456 |
| Drag all non-frame cards |   0.197 / 0.593 |   0.634 / 0.736 |   0.390 / 0.677 |
| Pan after fit            |   0.391 / 0.419 |   0.377 / 0.460 |   0.274 / 0.549 |
| Overview entry           |  9.038 / 10.474 |   6.295 / 8.433 |   5.596 / 7.744 |
| Overview pan             |   0.733 / 0.773 |   0.607 / 1.014 |   0.542 / 1.025 |
| Overview MB              |   3.055 / 3.070 |   2.499 / 2.500 |   2.385 / 2.385 |

#### DOM

| Work                     |                 A |               B |               C |
| ------------------------ | ----------------: | --------------: | --------------: |
| Cold open                |   11.309 / 11.885 | 11.060 / 11.721 | 11.705 / 12.220 |
| Live MB                  |     2.264 / 2.265 |   1.697 / 1.697 |   1.575 / 1.575 |
| After close MB           |     0.161 / 0.161 |   0.159 / 0.159 |   0.163 / 0.163 |
| Warm open                |     7.666 / 7.948 |   8.223 / 8.553 |   7.618 / 8.200 |
| Pan                      |     0.906 / 1.148 |   0.763 / 0.806 |   0.780 / 0.901 |
| Zoom                     |     0.682 / 0.771 |   0.552 / 0.640 |   0.537 / 0.553 |
| Hover                    |     0.467 / 0.469 |   0.351 / 0.374 |   0.335 / 0.348 |
| Select                   |     0.362 / 0.378 |   0.343 / 0.369 |   0.294 / 0.369 |
| Rename                   |     0.253 / 0.303 |   0.195 / 0.213 |   0.145 / 0.214 |
| Connect                  |     0.352 / 0.392 |   0.319 / 0.321 |   0.380 / 0.387 |
| Drag one                 |     0.476 / 1.067 |   0.614 / 0.932 |   0.758 / 0.970 |
| Drag 500                 |     0.323 / 1.170 |   0.626 / 0.949 |   0.509 / 0.775 |
| Drag all non-frame cards |     0.999 / 1.322 |   0.748 / 1.034 |   0.687 / 0.743 |
| Pan after fit            |     4.379 / 4.829 |   1.761 / 2.922 |   1.359 / 1.759 |
| Overview entry           | 567.633 / 568.135 | 87.093 / 91.142 | 89.077 / 89.635 |
| Overview pan             | 483.324 / 483.396 | 14.554 / 14.991 |   4.281 / 4.481 |
| Overview MB              |     5.370 / 5.506 |   2.664 / 2.893 |   2.794 / 2.799 |

The DOM overview has 9,938 elements, down from 63,125 on A. Native scroll
and an unbounded flat layer were slower in exploratory runs. In a separate
42-step test with a DevTools round trip per frame, small pans on B took
16.68 / 19.76 / 20.59 ms (median / p95 / max), versus 3.78 / 4.52 / 6.44 on C.
Moving 7 × 5 pixels each step crossed the cached margin. B took
12.52 / 19.20 / 21.80 ms and C took 2.77 / 6.83 / 10.18. Two C frames
exceeded 8.33 ms. Overview entry, peak movement and DOM overview memory
remain concerns. DOM single drag and connect and WebGPU warm opens and
zoom regressed against B in this sample.

One instrumented cold WebGPU open built the graph by 4.38 ms and finished the
first DOM draw by 7.30 ms. GPU drawing started at 32.80 and finished at 35.58.
Warm drawing finished at 8.97 ms. DOM alone completed the cold and warm draw
calls at 6.74 and 5.84 ms. These are elapsed times from construction, excluding
subsequent paint. Keeping the fallback responsive during device and pipeline
startup costs work. The three-way comparison shows no clear cold-open gain.

### Render passes

Run `node packages/catena/bench/render.mjs` separately. It requests timestamps
where available and reports median, p95 and maximum GPU time across 42 frames
after eight warmups. It also checks vertices, writeBuffer bytes and explicit
destruction. A and B timings come from the first pass. Another run before the final allocation change measured 0.786 ms for pan and 3.342 ms for the overview, so small differences are within run-to-run variation.

| Work                           |                     A |                     B |                     C |
| ------------------------------ | --------------------: | --------------------: | --------------------: |
| Near pan, GPU ms               | 1.114 / 1.180 / 1.180 | 0.721 / 0.852 / 0.918 | 0.655 / 0.721 / 0.721 |
| Rename, GPU ms                 | 1.114 / 1.180 / 1.180 | 0.786 / 0.852 / 0.852 | 0.655 / 0.721 / 0.721 |
| Pan vertices per frame         |               714,029 |                41,953 |                41,953 |
| Rename buffer bytes per frame  |               157,501 |                   156 |                   156 |
| Connect buffer bytes per frame |               102,435 |                 1,403 |                   847 |
| Near buffer bytes              |               693,504 |               542,984 |               458,120 |
| Near texture bytes             |            23,330,816 |            23,109,632 |            23,109,632 |

Full overview GPU time was 3.473 / 3.539 / 3.539 ms on B and 3.211 / 3.277 / 3.277 ms
on C with 617,336 buffer bytes. Timestamps are quantized. Byte totals are
logical descriptors, excluding query infrastructure, driver caches and swap
chains. Chrome accepted transient usage for the 23,068,672-byte depth attachment,
which the pass clears and discards. Actual physical residency is unknown.
Tracked buffers and textures returned to zero on close. A shared device,
pipelines and screen pool can survive between graphs.

### Source and layout

The editor-flow speed fixture projects 776,192 characters into 5,105 cards and
3,301 wires. Two fresh Node processes per build ran in ABCCBA order. Each
cell is the mean of run medians / larger p95 / worst maximum in ms. The graph
action writes a connection to source, applies the change, then undoes it.
The unit test checks restored text. These measurements exclude browser paint.

| Operation            |                        A |                        B |                        C |
| -------------------- | -----------------------: | -----------------------: | -----------------------: |
| Value edit ×200      | 0.0050 / 0.0320 / 0.3763 | 0.0032 / 0.0177 / 0.3465 | 0.0031 / 0.0167 / 0.3266 |
| Name edit ×200       | 0.0453 / 0.1230 / 0.5182 | 0.0450 / 0.0747 / 0.5030 | 0.0443 / 0.0717 / 0.5003 |
| Project ×30          |    5.890 / 7.741 / 9.960 |    5.162 / 6.463 / 8.295 |    5.220 / 6.454 / 8.347 |
| Connect and undo ×80 | 0.0376 / 0.0625 / 0.8630 | 0.0363 / 0.0585 / 0.8603 | 0.0363 / 0.0598 / 0.8635 |

### Size and limits

Raw / gzip bytes, measured with Node gzipSync. The library used the package
size test configuration in each revision's package directory, including its
TypeScript config. This corrects an earlier comparison with different build
roots. IDE chunks are from production builds. Gzip savings remain small.

| Output                  |                A |                B |                C |
| ----------------------- | ---------------: | ---------------: | ---------------: |
| Standalone              |  82,743 / 25,584 |  80,561 / 25,376 |  79,606 / 25,328 |
| graph-theme             |  69,620 / 24,128 |  66,939 / 24,002 |  65,887 / 23,973 |
| flowFeatureContribution | 149,907 / 48,963 | 149,771 / 48,922 | 149,771 / 48,921 |

The standard browser gates normalize 80 frames against a fixed CPU workload.
These figures can vary substantially. In an earlier same-build check on B,
two 4,800-card warm opens took 18.83 and 18.14 ms raw. The scaling factors
were 0.58 and 1.90, yielding 32.43 and 9.55 ms. This sequence runs 720 cards
first, reloads the benchmark page and collects garbage between opens.

The three-way candidate preceded a CSS origin correction, reuse of the hit list
for pins and nodes, shared grid spacing and final pipeline cleanup. A separate
BCCB control with these changes measured two C DOM overview means of 3.13
and 3.11 ms against 14.88 and 18.14 on B. C single drags took 0.213 and
0.207 ms against 0.278 and 0.273 on B. GPU variation was larger. Consecutive
C cold opens were 17.99 and 24.27 ms, and overview means were 0.168 and
0.653 ms. Use these pairs to judge noise. The first comparison built all
three fixtures with Vite defaults. The later C control also loaded the package
TypeScript config.

In two single-browser runs C passed the WebGPU gates and all DOM timing gates.
DOM stress pan allocation exceeded the 2 KiB limit at 2.30 and 3.42 KiB per
frame. The second sample measured 1.32 KiB per DOM drag and 1.98 / 1.34 KiB
per GPU pan / drag. Twenty small reopens left 1.50 and 2.69 kB per graph on
DOM and GPU respectively. These are sampled allocations and post-GC deltas,
with the animation harness included.

A final allocation pass skipped stationary bound writes, reused the solid
line dash and replaced the logarithmic grid step with at most four doublings
in the supported zoom range. In a separate 160-frame profile with a 256-byte
sampling interval, visible-list updates fell from 373 to 265 sampled bytes per
pan and grid spacing from 85 to 38. Reusing the whole pattern matrix and dash
pair cost more code and still missed the allocation gate, so those changes
were dropped.

**The final normalized DOM run still missed four gates.** Cold opens took
18.45 and 16.19 ms against limits of 9 and 13, stress zoom took 0.81 ms
against 0.5 and pan allocated 2.70 KiB against 2. Stress drag allocated
1.43 KiB, repeated closes retained 1.49 kB per graph and overview pan took
5.80 ms against the tightened 7.5 ms limit. No limits were raised.

At identical camera positions, WebGPU near and overview and near DOM screenshots
matched A pixel for pixel. In the DOM overview 946,785 of 5,112,800 pixels
changed. The mean maximum channel difference was 1.09 out of 255 across the
image, with 4,741 pixels above 32. This is larger than B (0.27 and 1,056).
Redrawing canvas paths at rest did not change it. Removing layer promotion at
rest raised settling work from 2.8–3.7 ms to 7.7–13.6 ms without improving
the mean error. No phone, physical input or non-Chromium browser was measured.

### Third pass on DOM and visible geometry

The second pass is the control here (`293beeb`). Fractional visibility bounds
were read repeatedly for every candidate wire. Chrome's sampling profiler
attributed 1,815 bytes per stress pan to that loop. Reading each bound once
and checking the second pin only on a failed edge cut the whole sample from
3.00 to 1.07 KiB per frame. A reference test checks crossing wires, fractional
edges and scale changes. One shared column now grows with visible cards and
wires instead of reserving one slot per graph node even when zoomed in.

The DOM card itself holds its last painted state. CSS lays out rows without
one inline position per property. A single grid tile survives zoom steps.
When no pins, marquee or loose wire need the foreground, the renderer sets
the canvas width to zero. At 2× and 5,112,800 physical pixels this removes
20,451,200 bytes of logical RGBA storage. Actual browser allocation and
release are platform dependent and excluded from JS heap measurements.
The browser benchmark checks both release and restoration on zooming in.

Cold startup is still expensive. One Chrome trace on the control spent
3.43 ms in layout for the first 720-card open. Subsequent layouts were
around half a millisecond. Cloning row templates, using left and top for
card placement and dropping containment did not consistently improve the
full sequence. The absolute-position prototype still missed both cold gates
and stress zoom. No work was moved out of the open interval.

#### Fresh browser controls

Each renderer ran the control, candidate, candidate and control in separate
headless Chrome processes under the shared timing lock. The 4,800-card
fixture, camera and actions match the second pass comparison. Times are raw
main-thread work in ms, averaging 20 steps after five warmups or 12 after
three for overview pan. Each cell gives the median of two runs followed by
the larger run (nearest-rank p95 and max). They measure run-to-run spread,
not individual frame tails. Memory includes backing stores after collection
in decimal MB. The small sample and changing system load limit conclusions
about speed. One-minute load samples ranged from 2.08 to 5.79 during the
checks. DOM overview entry improved but still missed a frame by a wide
margin. DOM pan and zoom regressed. WebGPU cold open and single drag
were slower. The two candidate GPU overview entries spanned 2.43 to
11.07 ms, too variable to claim a reliable win.

| Work           |     DOM control |   DOM candidate |     GPU control |   GPU candidate |
| -------------- | --------------: | --------------: | --------------: | --------------: |
| Cold open      | 11.688 / 11.859 | 11.246 / 11.437 | 21.434 / 22.148 | 22.269 / 23.435 |
| Warm open      |  8.735 / 10.224 |   8.930 / 9.144 | 10.623 / 12.257 |   7.614 / 8.044 |
| Live MB        |   1.575 / 1.575 |   1.553 / 1.553 |   1.827 / 1.827 |   1.813 / 1.815 |
| After close MB |   0.163 / 0.163 |   0.161 / 0.161 |   0.301 / 0.301 |   0.300 / 0.300 |
| Pan            |   0.464 / 0.537 |   0.597 / 0.605 |   0.372 / 0.402 |   0.333 / 0.375 |
| Zoom           |   0.468 / 0.478 |   0.522 / 0.529 |   1.563 / 1.623 |   1.170 / 1.528 |
| Hover          |   0.209 / 0.215 |   0.199 / 0.210 |   0.577 / 0.745 |   0.461 / 0.481 |
| Select         |   0.244 / 0.245 |   0.255 / 0.256 |   0.362 / 0.367 |   0.344 / 0.350 |
| Rename         |   0.131 / 0.147 |   0.142 / 0.145 |   0.261 / 0.284 |   0.268 / 0.268 |
| Connect        |   0.319 / 0.325 |   0.333 / 0.345 |   0.700 / 0.721 |   0.705 / 0.711 |
| Drag one       |   0.710 / 0.731 |   0.706 / 0.721 |   0.328 / 0.341 |   0.369 / 0.408 |
| Drag 500       |   0.635 / 0.657 |   0.680 / 0.708 |   0.333 / 0.406 |   0.280 / 0.430 |
| Drag all       |   1.143 / 1.170 |   0.591 / 0.876 |   0.660 / 0.697 |   0.382 / 0.614 |
| Pan after fit  |   0.997 / 1.633 |   0.449 / 0.450 |   0.325 / 0.327 |   0.215 / 0.315 |
| Overview entry | 74.301 / 75.064 | 56.463 / 57.445 |   9.487 / 9.534 |  6.753 / 11.073 |
| Overview pan   |   4.289 / 4.297 |   4.277 / 4.377 |   0.600 / 0.683 |   0.529 / 0.530 |
| Overview MB    |   2.792 / 2.792 |   2.734 / 2.734 |   2.381 / 2.381 |   2.334 / 2.335 |

#### Gates and rendering

In two independent full DOM runs, stress pan allocated 1.11 and 1.10 KiB
against 2, and repeated closes retained 1.42 and 1.39 kB per graph. Only
the first run passed all timing gates. Normalized 720-card cold opens were
7.16 and 31.44 ms against 9. Stress cold opens were 5.21 and 17.03 against
13, stress zoom 0.15 and 0.57 against 0.50 and overview 2.13 and 8.86
against 7.50. The repeat also missed both all-visible zoom gates, stress
hover, connect and single drag. The allocation improvement reproduced.
The cold and zoom problems remain open. No limits were relaxed.

The first normalized WebGPU run missed only the 720-card cold open at
73.58 ms against 19. A control browser timed out during drag warmup and a
candidate during the 80-step hover test. Both processes closed and neither
partial run contributed timings. The alternating comparison completed on
retry. The full WebGPU retry passed all gates, with normalized cold opens
of 9.98 and 11.14 ms. The cause of the two timeouts is unknown.

Separately, the editor-flow speed tests measured an 8.1 ms open, 0.004 ms
value edit, 0.256 ms name edit and 0.039 ms connection and undo. The large
source had 776,192 characters, 5,105 cards and 3,301 wires. These tests run
without the asynchronous IDE catalog and exclude drawing.

Across 42 WebGPU passes, near pan took 0.655 / 0.721 / 0.721 ms and overview
3.211 / 3.277 / 5.833 ms (timestamp median / p95 / max, excluding presentation).
Tracked buffers used 438,008 and 571,128 bytes respectively. The new limits
are 450,000 and 600,000. The depth attachment still requested 23,068,672
transient bytes. Rename and connect averaged 156 and 847 uploaded bytes.
All tracked resources were released on close. Screenshot comparisons with
A reproduced the second pass results exactly, including the distant DOM
difference described above.

The standalone build is 79,558 / 25,341 bytes raw / gzip. The production
graph-theme chunk is 65,831 / 23,995 and flowFeatureContribution is
150,869 / 49,272. Relative to the second pass these add 13, 22 and 351
gzip bytes respectively. The last includes the Flow projection correction.

Flow now uses the event slot catalog to project scalar selections in addition
to object triggers. Each occurrence keeps its own source entry, including
repeated targets in arrays. A four-rider fixture produced the same four
highlighted paths in DOM and WebGPU, with one wire to `blightbound:standard`
and three to `blightbound:leave`. An unrelated event stayed unchanged.
The fixture used the actual Flow document and benchmark colors. Scalar links
depend on the schema catalog arriving. Tests cover late arrival, distinct
owners, redirect, rename, disconnect, adding a rider, undo and redo.
