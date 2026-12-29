# Sharing a frame across the IDE

Pegea, Catena and Pyrosome already use the same WebGPU device. The IDE now schedules their display callbacks together and submits independent passes to its queue as a group. This leaves input handling, model updates and background work with their respective owners. It also keeps the DOM and WebGL fallbacks on the same display clock.

| IDE URL                | Display callbacks   | WebGPU display passes | WebGL terrain                   |
| ---------------------- | ------------------- | --------------------- | ------------------------------- |
| Default                | One per busy window | Batched               | Own context                     |
| `?renderHost=isolated` | Per view            | Immediate             | Own context                     |
| `?renderHost=shared`   | One per busy window | Batched               | Shares with compatible previews |

Reload when switching modes. These switches affect one window. Existing model previews can still pool their WebGL contexts in every mode. Terrain uses antialiasing and only joins antialiased views. The shared canvas is sized for each draw and copied to the output before another view can use it. Changing sizes can add allocation costs. The last user releases the context. A context loss affects every participant.

## Editing while the preview moves

Changing a digit in a JSON document and dragging a graph node now have a joint browser check. It runs both edits on every frame while two antialiased 3D views animate, repaint a texel, move a cube and replace a terrain page. All 60 frames sent four command buffers in one submission. The separate idle check saw no submissions. The 16.67 ms frame interval on this display cannot establish 120 Hz presentation, input latency or battery life.

The model, guides and sprites now use one view-projection calculation. Level cameras can turn around the Y axis without constructing a new basis, and an affine transform that leaves Y independent can invert its horizontal block directly. Tilted views, other up vectors and parented camera aiming keep the general path. Sparse geometry edits write the 24 corners in a small numeric loop.

### Default renderer and particle experiments

The normal renderer still uses CPU ordering. Use the optional analytic renderer only for effects whose motion is known from their seeds and time. A texture containing multiple colors still requires sorting. An explicit final argument of `'mask'` to `createGpuParticles` samples only texture alpha. Within a tint, overlapping samples contribute the same straight RGB, so they can be composited in any order up to rounding. Different tints still draw in order. Passing a null texture skips sampling too. Neither option inspects the image or changes existing documents.

The sorted path keeps exact keys and slot tie-breaking. Its vertex shader evaluates motion from the selected seed again instead of storing a second copy of every center. This trades arithmetic for **802,816 fewer GPU buffer bytes** per independent 50,000-sprite view, from 3,211,624 to 2,408,808 including shared storage. Four tints sharing motion use 602,328 bytes. Masks and flat sprites use 1,600,272. There is no new cache. The existing per-device pipeline map distinguishes the three shader variants.

### Follow-up against `0b288eab`

**CPU ordering remains the default.** The opt-in GPU sort used less compute time but still increased GPU pass time in all six paired comparisons on each texture. The shared joint changes reduced early allocations. Early playback still missed 4,000 bytes per frame, and the sustained estimate rose.

The release comparison alternated which build ran first and reversed case order in three of six pairs. Both builds used the same driver, 12 warm frames and 60 measured frames in fresh Chromium processes. Two 1280 × 720 outputs used 4× MSAA, 50,000 cubes, 50,000 moving sprites and 262,144 terrain quads. Every frame kept 135 draws and one submission. Initial and final hashes matched across builds for every case. The new texture varies all four channels. The original white texture exercises the same full sort.

| Texture and ordering     |  CPU p95 (ms) | GPU pass p95 (ms) | Upload (B/frame) | Sampled with GPU hooks (B/frame) |
| ------------------------ | ------------: | ----------------: | ---------------: | -------------------------------: |
| White, default CPU       | 1.130 → 1.145 |     3.408 → 3.408 |          682,900 |                    9,091 → 6,357 |
| White, optional GPU      | 0.363 → 0.385 |     3.572 → 3.539 |           82,500 |                    7,175 → 5,195 |
| Multicolor, default CPU  | 1.263 → 1.225 |     3.441 → 3.473 |          682,900 |                    8,748 → 5,539 |
| Multicolor, optional GPU | 0.350 → 0.338 |     3.572 → 3.539 |           82,500 |                    8,611 → 5,065 |

These are medians of run statistics. Subtracting each CPU control's GPU p95 from the matching GPU variant **within each process** gave median overheads of 0.164 → 0.131 ms for white and 0.131 → 0.099 ms for multicolor. Both new differences ranged from 0.066 to 0.131 ms. The GPU clock advanced in 65.536 µs steps. Runs were serialized, but separate Rust builds remained active. One baseline process reached 5.702 ms for sorted white and 7.799 ms for CPU-ordered multicolor. New sorted p95s spanned 3.539–3.604 ms. These are pass timings, with no evidence of improved presentation.

#### Where the GPU time went

Each workgroup sorts 256 keys. Each lane now holds four keys across two compare distances, reducing synchronization points from 37 to 21 including the load. Each merge retains the unconsumed key while advancing the other input. The six global merges for 12,500 sprites per effect remain. The moving compute pass p95 fell from 0.197 to 0.131 ms on both fixtures. Median run means fell from 143 to 120 µs for white and 141 to 117 µs for multicolor.

The separate frozen probe repeats production dispatches 32 times inside one timestamp interval to reduce rounding. Each entry is the median of three run medians over 24 rounds in µs per dispatch sequence. Full includes local. These measures cannot be added to the moving frame timings.

| Sprites per effect, four effects |  Local sort |    Full sort |
| -------------------------------- | ----------: | -----------: |
| 257                              |   7.2 → 8.2 |   10.2 → 9.2 |
| 4,097                            |   8.2 → 6.1 |  20.5 → 18.4 |
| 12,500                           | 22.5 → 19.5 |  42.0 → 33.8 |
| 32,768                           | 71.7 → 61.4 | 114.7 → 92.2 |

At 12,500 each, a single isolated compute pass averaged 41.0 → 35.5 µs by median run mean. Replaying a frozen multicolor frame with identical shaders, counts and 80-byte writes took 401 → 434 µs indirect, 415 → 467 µs direct, and 412 → 445 µs direct with seeds rearranged in draw order. These draws got slower across builds despite unchanged draw code. No consistent advantage justified changing the draw path. Replay order rotated and the probe checked exact pixel equality and indirect counts. Preparing identical camera, time and seeds again issued no upload or compute command.

#### Allocation and startup

Three fresh runs per build sampled allocations every 4,096 bytes on average, including collected objects, without GPU interception. The initial draw, fingerprints and 12 warm frames precede playback. The checkpoint near frame 120 is asynchronous. All numbers include driver costs.

| Sorted white, B/frame                                        | Early 120 | Remaining 360 | All 480 |
| ------------------------------------------------------------ | --------: | ------------: | ------: |
| Previous                                                     |     6,575 |         3,266 |   4,024 |
| Updated                                                      |     4,729 |         3,552 |   3,830 |
| Clock, callbacks, promises, timing and row bookkeeping alone |       553 |           560 |     558 |

Full runs ranged from 3,982–4,376 before and 3,820–3,864 after. Early playback ranged from 4,624–5,035 after. Joints read ten numbers directly from their transform column. A hinge writes only changed quaternion components. Early samples attributed to joint matrix updates fell from 991 B/frame to zero observed and Euler updates from 1,060 to 342. Camera inversion still accounted for 444 and box edits for 410. Sustained Euler samples rose from zero observed to 160, box edits from 376 to 433 and inversion from 387 to 399. Sampling and JIT inlining can change the attributed caller. The updated early median included 34 B/frame tagged as bytecode compilation and 34 as idle external work. The control cannot separate all VM and browser costs, so none were subtracted.

A separate cold scene run started sampling on a loaded page before calling the fixture. From renderer construction, median time to ready was 71.6 → 72.2 ms, first submission 76.8 → 77.1 ms, and synchronous verification of both outputs 100.0 → 99.3 ms. This includes readback in the last milestone and does not measure compositor presentation. Sampled allocations through verification were 28.9 → 28.0 MB, including fixture construction and geometry compilation.

In the short instrumented white runs, sorted live JS heap above baseline after GC was 8.35 → 8.35 MB and peak 11.77 → 10.68 MB. Default live heap was 8.93 → 8.93 MB and peak 13.86 → 10.74 MB. Sorted backing storage stayed near 65.48 MB live and 73.20 MB peak, default near 67.99 and 75.41 MB. The multicolor sorted peak rose from 13.72 to 13.74 MB. These measurements exclude GPU buffers, whose sizes stayed unchanged.

| Release distribution   |       Raw bytes |      Gzip bytes |
| ---------------------- | --------------: | --------------: |
| Pyrosome and scene     | 98,312 → 98,383 | 44,014 → 44,047 |
| Pyrosome entries       | 78,445 → 78,509 | 37,884 → 37,907 |
| Optional GPU particles | 11,056 → 11,686 |   4,389 → 4,657 |

The combined distribution has three bytes of headroom under the unchanged 44,050-byte limit. Default WebGL and WebGPU each matched 40 sampled frames including recovery. All five experimental fixtures recovered after device loss.

<details>
<summary>Previous renderer comparison through 0b288eab</summary>

The table reports median run-level p95s and median sampled bytes per frame in fresh Chromium processes. Each of six pairs compared production code at `e3d91acc` with the changes here using the same measurement code. Three pairs ran each version first. Three used the listed order and three reversed it. The mask case only exists in the new version. Every case used 12 warm-up frames and 60 timed frames, 4× MSAA, two 1280 × 720 outputs, 50,000 cubes, 50,000 sprites, 262,144 terrain quads, 135 draws and one submission per frame.

| Ordering and surface | CPU p95 before → after (ms) | GPU pass p95 before → after (ms) | Upload (B/frame) | Sampled allocation before → after (B/frame) |
| -------------------- | --------------------------: | -------------------------------: | ---------------: | ------------------------------------------: |
| CPU interleaved      |               1.123 → 1.060 |                    3.441 → 3.408 |          682,900 |                              10,662 → 8,954 |
| CPU compact          |               1.195 → 1.310 |                    3.441 → 3.441 |          682,900 |                              10,453 → 8,956 |
| GPU sorted           |               0.293 → 0.328 |                    3.572 → 3.539 |           82,500 |                              10,318 → 8,543 |
| GPU layered          |               0.400 → 0.320 |                    3.539 → 3.539 |           82,500 |                              10,593 → 8,746 |
| GPU mask             |                   — → 0.368 |                        — → 3.277 |           82,500 |                                   — → 8,955 |
| GPU flat             |               0.363 → 0.290 |                    3.277 → 3.277 |           82,500 |                              10,728 → 8,881 |

Masks and flat sprites each saved a median 0.131 ms of GPU time against CPU interleaved in the same process, winning all six pairs. The texture is white in this fixture. A separate readback checks overlapping sprites with transparent and half-opaque texels and deliberately different RGB. General GPU sorting **still cost 0.131 ms extra**, losing five pairs and tying once. The layered case lost six. CPU time also rose for compact CPU ordering and full-color GPU sorting. The runs were serialized, but unrelated compiler load was visible during parts of the series. CPU interleaved p95 spanned 1.04–4.385 ms. GPU sorted pass p95 spanned 3.539–4.260 ms. The medians hide missed budgets.

Across 120 moving frames per variant the largest difference from the CPU compact image was 82 pixels of 921,600, with a maximum mean absolute channel difference of 0.00115 on a 0–255 scale. Exact order and indirect counts are checked separately without a tolerance. WebGL and WebGPU matched their isolated controls across 40 sampled frames each, including recovery. All four analytic variants recovered after device loss.

### What the allocation profile measures

The short trace wraps GPU calls. The driver now isolates the unchanged per-bone sine loop from the rest of the frame, reuses timestamp descriptors and indexes a fixed array for query boundaries. These changes affect the measurement itself. The following 480-frame runs do not wrap GPU calls. Each cell is the median of three fresh runs in bytes per frame. The first checkpoint is asynchronous and approximate.

| Path and code                                    | First 120 | Remaining 360 | All 480 |
| ------------------------------------------------ | --------: | ------------: | ------: |
| Sorted, previous driver and renderer at a909e083 |    13,388 |         3,371 |   5,787 |
| Sorted, current driver with e3d91acc renderer    |     9,792 |         3,713 |   5,233 |
| Sorted, both current                             |     6,712 |         3,369 |   4,120 |
| Flat, previous driver and renderer at a909e083   |    13,175 |         3,461 |   5,739 |
| Flat, current driver with e3d91acc renderer      |     8,763 |         3,632 |   4,992 |
| Flat, both current                               |     6,472 |         3,199 |   4,018 |
| Mask, both current                               |     6,982 |         3,277 |   4,235 |

Startup still exceeds 4 KB per frame. Allocation samples include boxed numbers in joint rotation, matrix composition, camera motion and the driver. Sorted live JS heap above baseline after collection changed from 8.55 to 8.51 MB, with observed peaks of 12.07 and 11.62 MB. Backing storage stayed near 65.82 MB live and 73.20 MB peak. For the default interleaved case, live JS changed from 8.97 to 8.92 MB, peak from 13.49 to 11.07 MB, and backing storage stayed near 67.99 MB live and 75.41 MB peak. These counters omit GPU storage and do not establish a retained memory win.

### Editing, WebGL and distribution costs

Two additional 60-frame comparisons, one in each order, exercised live model editing with 50,000 cubes. Both builds produced identical initial and final hashes on each backend. In the studio case the new CPU p95 medians were 0.323 ms on WebGPU and 0.225 ms on WebGL. Sampled bytes per frame fell from 11,206 to 5,679 and 9,021 to 5,949 respectively. The sparse joint case fell from 4,168 to 2,734 and 4,172 to 2,942. These small samples support the allocation finding but give little evidence for a timing improvement.

The opt-in pooled WebGL stress test is still expensive. Across four comparisons the median CPU p95 increased from 1.308 to 2.703 ms and elapsed query p95 from 4.816 to 4.974 ms. CPU p95 varied from 0.99 to 4.195 ms across the two builds. In the last two comparisons, elapsed query p95 was within 0.01 ms across builds. Compiler activity overlapped this series. The copies are still required and pooling remains off by default.

| Distribution                                        | Raw bytes before → after | Gzip bytes before → after |
| --------------------------------------------------- | -----------------------: | ------------------------: |
| Pyrosome and scene, chunks compressed separately    |          98,025 → 98,312 |           43,908 → 44,014 |
| Pyrosome entries without scene                      |          78,306 → 78,445 |           37,836 → 37,884 |
| Optional GPU particles, shared GPU package external |          11,137 → 11,056 |             4,333 → 4,389 |
| Shared frame scheduler                              |            2,354 → 2,354 |             1,071 → 1,071 |

The renderer and scene distribution has 36 bytes of headroom under the 44,050-byte limit. No limits changed.

</details>

## Scheduling and GPU particles

Input work in Pegea and Catena runs before ordinary draws. A caret blink can join the batch without laying out text. If the graph and camera are unchanged, Catena reuses visibility and glyph ranges. Editing a terrain section with the same quad count keeps its GPU address. Bounds, connectivity, material counts and visibility can still invalidate the draw list.

The particle gallery compiles layout and animation changes into a paint mask. Hidden examples stop and the timer targets 30 Hz. Under pressure the scheduler defers background work up to three display callbacks. The next callback gets every outstanding change. This is a fixed 120 Hz budget estimate with a sampled queue fence. It cannot interrupt work already running or predict a browser's actual presentation deadline.

With `?gpuGallery=1`, animated examples share one transparent WebGPU canvas. Visible tiles use viewport and scissor rectangles in one pass. DOM buttons own layout, labels, focus and pointer input. The canvas follows their scrolling container and has a clipped, single-sample color and depth target capped at 2048 pixels per axis. The experiment removes per-tile canvas copies. It changes antialiasing and can cost more attachment memory when the visible rows contain large gaps. Reduced motion, unsupported devices and recovery use the existing individual outputs. This tests direct presentation in the gallery only. The text editor, graph and 3D viewport keep separate canvases.

### Compatibility and checks

The CPU renderer sorts numeric active indices. The arena uses one column for active slots and the free stack. Nine probe cases spanning camera jumps, churn and coherent motion at 16, 1,000 and 5,000 particles matched the reference stream exactly.

The opt-in `@salpland/particle-renderer/gpu` entry accepts fixed XY sprites with velocity, constant acceleration and optional sinusoidal Z motion. Call `createGpuParticles(device, format, sampleCount, textureView, effects)` and pass the result and time in seconds after the two ordinary particle arguments to `ViewportRenderer.render`. Use `view()` for an additional camera, `update(effect, firstSlot, seeds)` for a contiguous edit and `dispose()` on each view. The caller owns the texture and recreates the set after device loss. Scripted effects, collisions, changing appearance and CPU inspection continue through the existing runtime. There is no automatic conversion of arbitrary particle documents.

Pass `null` for the texture of a solid-color effect. Its vertex shader evaluates motion directly and only the 80-byte frame uniform is private to each camera. Identical source-over writes within a layer can be reordered because the pass never writes depth. To draw more tints over the same population, set `overlays` to an ordered array of RGBA tuples. Each draw binds a constant tint with zero vertex stride. Edits to the population affect every layer.

For full-color textures the compute pass evaluates positions, conservatively clips entire quads and sorts each effect by squared camera distance with slot order breaking ties. Local runs of 256 merge into a permutation that the vertex shader reads through a reusable indirect render bundle. An unchanged camera, time and seed revision replay the previous result. No production readback is needed.

The diagnostic reads back exact sort order and indirect counts for 12,500 ascending, descending and equal keys, partial visibility, an empty effect and a sparse edit after the original camera closes. The animated comparison tests all RGBA channels against the compact CPU path. Across 120 consecutive frames per variant, at most 82 of 921,600 pixels changed on white and 94 on multicolor (0.0102%). The largest frame mean absolute difference was 0.00180 on the 0–255 channel scale, rounded up. Single-precision motion and ordering can differ from CPU arithmetic. The diagnostic rejects more than 0.1% changed pixels or a frame mean above 0.05. It does not measure perceived flicker.

## Reproduce

From `packages/pyrosome`, with Chromium and hardware WebGPU available, run the following commands.

```sh
node bench/shared.mjs
BACKENDS=gpu CASES='combined:50000 combinedBurst:50000 combinedGpu:50000 combinedLayers:50000 combinedMask:50000 combinedFlat:50000' FRAMES=60 RAW=1 node bench/browser.mjs --stress --aa --shared --rounds=3
BACKENDS=gpu CASES='combinedFlat:50000 combinedMask:50000 combinedLayers:50000 combinedGpu:50000 combinedBurst:50000 combined:50000' FRAMES=60 RAW=1 node bench/browser.mjs --stress --aa --shared --rounds=3
BACKENDS=gpu CASES='combinedFlat:50000 combinedMask:50000 combinedGpu:50000 combinedLayers:50000' FRAMES=8 node bench/browser.mjs --stress --aa --shared --loss
CASES=combined:50000 FRAMES=40 node bench/browser.mjs --stress --aa
CASES=combined:50000 FRAMES=40 node bench/browser.mjs --stress --aa --shared
node bench/allocations.mjs
```

The first command checks all three engines in isolation and together, exercises 60 live edits, forces WebGL context and WebGPU device loss in the hosted combined fixture, and verifies recovery, draw counts, submissions, full initial and final hashes and sampled pixel fingerprints from both outputs every frame. The next three commands compare particle paths and force resident particle recovery. For the original host timings, alternate the two 40-frame commands. Add `--readback` to both for the separate blocking diagnostic. Run the final command three times for the continuous allocation measurements. To compare renderer versions, keep the current benchmark files and substitute the six changed production modules from `e3d91acc` in the baseline build. Omit the mask case in that build. Alternate fresh browser processes rather than measuring all controls first.

For the follow-up, use the same benchmark files on both builds. Substitute the versions of `skeleton.ts`, particle renderer `gpu.ts`, Pyrosome `spatial.ts` and scene `transform.ts` from `0b288eab` for the control. Alternate the build and case order in fresh processes. Run the frozen and profile probes three times each. The profile probe accepts individual modes `cold`, `playback` and `driver`.

```sh
BACKENDS=gpu CASES='combined:50000 combinedGpu:50000 combinedColor:50000 combinedColorGpu:50000' FRAMES=60 RAW=1 node bench/browser.mjs --stress --aa --shared
BACKENDS=gpu CASES='combinedGpu:50000 combinedColorGpu:50000 combinedLayers:50000 combinedMask:50000 combinedFlat:50000' FRAMES=8 node bench/browser.mjs --stress --aa --shared --loss
node bench/sort.mjs
node bench/profile.mjs
```

Before enabling pooled terrain by default, measure presentation on high-refresh displays and WebKit, especially with differing canvas sizes, scrolling text and active model manipulation. Keep the isolated switch available while checking whether a slow view delays input feedback in another.

<details>
<summary>Earlier measurements and implementation notes through a909e083</summary>

## Initial shared host measurements in Chromium

The three-engine check draws a real text editor, flow graph and Pyrosome entity pass. On one device the browser received **one submission with three command buffers** in place of three individual submissions. Disposing Catena with an invalidation pending left one submission with two buffers. Both runs passed WebGPU validation.

The heavier fixture draws two 1280 × 720 views with 50,000 cubes, 50,000 particles and 262,144 terrain quads. Each frame has 135 draws. Both views use antialiasing in both runs. The table shows the median of three run-level p95s from alternating fresh Chromium processes on a Mac. Each run warmed up for 12 frames and measured 40. The control drives both draws in sequence after a single animation frame. The hosted version requests two callbacks and includes the final queue submission in CPU time.

| Measurement                     |   Control |   Shared |
| ------------------------------- | --------: | -------: |
| WebGPU submissions per frame    |         2 |        1 |
| WebGPU CPU time                 |  5.025 ms | 4.855 ms |
| WebGPU pass timestamps          |  5.702 ms | 5.767 ms |
| WebGL CPU time                  |  1.455 ms | 4.600 ms |
| WebGL elapsed queries           | 13.160 ms | 5.146 ms |
| Frame interval on both backends |  16.67 ms | 16.67 ms |

The WebGL control adds two context timers, which can include waits on each other. The pooled run measures one interval around both draws and copies. The difference cannot establish a presentation speedup. Two additional paired runs forced both outputs through a synchronous canvas readback. WebGL p95 rose from 9.77 and 13.70 ms to 13.51 and 14.50 ms. WebGPU moved from 13.44 and 13.03 ms to 12.91 and 13.24 ms. Readback includes the blocking copies and excludes fingerprinting. Neither test measures the compositor or establishes 120 Hz performance.

Live JS heap above the starting point after collection was 10.77 → 10.79 MB for WebGPU and 10.74 → 10.78 MB for WebGL. These figures exclude graphics memory. There is no demonstrated memory win. The independently compressed Pyrosome and scene distribution grew from 43,907 to 44,000 bytes. Standalone distribution checks exclude the IDE's opt-in scheduler.

### Results on the same Mac

The original resident experiment reduced CPU p95 from 4.508 to 1.638 ms and uploads from 682,900 to 82,500 bytes. GPU pass p95 went up from 5.735 to 6.095 ms. It allocated an estimated 31,184 bytes per frame.

A second pass removed work from three places. A drag on a single unrotated box under an unchanged root can update the existing positions, UVs and bounds directly. Other edits keep the compiler's checks for topology, transforms and face layout. The scheduler reuses its callback slots and the preview parser reuses the edit span. Analytic particle layers can now reuse one simulation, and solid sprites can skip sorting altogether.

The new runs use two antialiased 1280 × 720 views, 50,000 cubes, four draws totaling 50,000 sprites and 262,144 terrain quads. Each of six fresh Chromium processes ran all five variants with 12 warm-up frames and 60 measured frames each. Three ran in the listed order and three in reverse. Each frame kept 135 draws and one submission. The table shows medians across the six runs. GPU time sums timestamped passes including compute. Uploads count queue writes. Allocations use Chrome heap sampling and include the fixture.

| Measurement                        | CPU interleaved | CPU compact | GPU sorted | GPU layered |  GPU flat |
| ---------------------------------- | --------------: | ----------: | ---------: | ----------: | --------: |
| CPU p95                            |        3.440 ms |    2.883 ms |   0.372 ms |    0.392 ms |  0.348 ms |
| GPU pass p95                       |        5.603 ms |    5.374 ms |   5.439 ms |    5.177 ms |  4.981 ms |
| Uploaded bytes per frame           |         682,900 |     682,900 |     82,500 |      82,500 |    82,500 |
| Sampled allocation bytes per frame |          19,066 |      12,783 |     10,115 |      11,547 |    15,166 |
| Live JS heap over baseline         |         8.99 MB |     8.38 MB |    8.58 MB |     8.32 MB |   8.96 MB |
| Backing storage over baseline      |        68.18 MB |    68.39 MB |   66.02 MB |    65.68 MB |  66.07 MB |
| Analytic GPU buffer bytes          |               — |           — |  3,211,624 |     803,032 | 1,600,272 |

Timing varied widely with machine state. The interleaved CPU p95 ranged from 1.11 to 4.64 ms. Compare each GPU variant to its control in the same process before drawing conclusions. Flat sprites reduced GPU p95 in all six pairs by a median 0.524 ms. Layers won three pairs. Independent sorted effects lost four, with a median **increase of 0.295 ms** despite the lower aggregate median. Keep that path opt-in for CPU-bound workloads.

The two specialized cases use properties of the fixture. The four tints follow identical trajectories, so the layered case draws the same 12,500 sorted positions four times. The control texture is uniformly white, so the flat case draws four independent populations using their tint alone. Neither shortcut applies to arbitrary textured effects with independent motion.

All analytic runs met the 2 ms CPU and 100 KB upload targets. The second pass still exceeded the 4 ms GPU and 4 KB allocation targets. The first case in each process pays larger JIT costs. Four successive 240-frame flat traces in one process sampled 11,621, 4,205, 4,956 and 5,642 bytes per frame. The trace still includes number boxing during bone animation, camera and geometry math, the benchmark driver and GPU API instrumentation. Browser heap counters exclude GPU allocations. The three-editor test observed zero submissions on an idle frame. This 60 Hz setup cannot establish 120 Hz presentation.

Pyrosome and scene together measured 44,044 bytes gzip, up 38 bytes from the first resident pass. All existing distribution budgets passed. The optional gallery module is 1.02 kB gzip in the web build. The separate analytic particle entry measured 4,058 bytes gzip with the shared GPU package external. It stays out of the default IDE build.

### Third pass on terrain, sorting and live edits

WebGPU now uses the same strip checks as WebGL. Each group of 16 adjacent opaque faces must have the same section, dimensions, material and constant corner lighting. A sparse edit invalidates the affected prefix. The draw uses the original records there and only the four outer vertices of each verified group after it. This keeps both pieces in one draw. Irregular terrain, crossed faces, cutouts and translucent draws keep their original geometry. A released single-row page can supply one 32 KiB buffer and binding to its replacement if the upload overwrites it completely.

A workgroup uses 128 threads for 256 particle keys and increments the indirect count once per nonempty block. Each merge thread locates the start of eight successive outputs by binary search and merges those eight locally. Tests read back the ordered slots and indirect counts across different effect sizes including 0, 128, 129, 256, 257 and 4,097, a fully clipped population, ties and a sparse edit.

A single-box edit skips duplicate tracking. A batch uses one bit per element and clears only touched words. For a 50,000-element model the tracking array shrank from 200,000 bytes to 6,252 bytes for batches, and zero for single edits. The live bounds vectors update in place. Hinge rotations write their quaternion directly into the joint columns.

Six fresh Chromium processes repeated the two orders from the second pass. The scene, 4× MSAA, 12 warm-up frames, 60 measured frames, 135 draws and single submission stayed fixed. These numbers include the new terrain path in **every** column.

| Measurement                        | CPU interleaved | CPU compact | GPU sorted | GPU layered | GPU flat |
| ---------------------------------- | --------------: | ----------: | ---------: | ----------: | -------: |
| CPU p95                            |        1.173 ms |    1.418 ms |   0.335 ms |    0.368 ms | 0.308 ms |
| GPU pass p95                       |        3.408 ms |    3.441 ms |   3.539 ms |    3.539 ms | 3.277 ms |
| Uploaded bytes per frame           |         682,900 |     682,900 |     82,500 |      82,500 |   82,500 |
| Sampled allocation bytes per frame |          16,876 |      12,300 |     10,524 |      11,751 |   15,098 |

Terrain took 1.05–1.11 ms p95 in this fixture. Independent sorting and shared layers each cost a median 0.131 ms more GPU time than the interleaved control in paired comparisons. Flat sprites saved 0.131 ms. All six pairs agreed on the direction for each path. The default still uses CPU ordering. Use the independent GPU path only when CPU or upload time is the constraint. Less regular worlds may have very few mergeable strips.

The short traces still exceed 4 KB per frame. A separate allocation check runs 480 frames in a fresh browser without wrapping GPU APIs. The camera moves through the same terrain and stays inside its bounds. A heap profile checkpoint near frame 120 separates initial work from the remaining 360 frames. Sampling includes the workload driver and browser allocations. The checkpoint is asynchronous and the split is approximate. This check uses a 4,096-byte sampling interval. The short trace uses 8,192 bytes and intercepts GPU calls, so the two tests cannot isolate the cost of startup.

Across three fresh runs per path, the first 120 frames averaged 13,388 bytes per frame for independent sorting and 13,175 for flat sprites. The remaining 360 averaged 3,371 and 3,461 respectively. The full 480 frames averaged 5,787 and 5,739. Each figure is the median of the three run averages for that segment. Sustained playback met the 4 KB target in these traces. Startup and the full runs still exceeded it.

Pyrosome and scene together measured 43,908 bytes gzip across separate chunks. The standalone build leaves backend preload policy to the host. The optional analytic particle entry rose from 4,058 to 4,333 bytes gzip with the shared GPU package external. No size limits changed.

</details>
