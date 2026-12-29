# Sharing a frame across the IDE

Pegea, Catena and Pyrosome already use the same WebGPU device. The IDE now schedules their display callbacks together and submits independent passes to its queue as a group. This leaves input handling, model updates and background work with their respective owners. It also keeps the DOM and WebGL fallbacks on the same display clock.

| IDE URL                | Display callbacks   | WebGPU display passes | WebGL terrain                   |
| ---------------------- | ------------------- | --------------------- | ------------------------------- |
| Default                | One per busy window | Batched               | Own context                     |
| `?renderHost=isolated` | Per view            | Immediate             | Own context                     |
| `?renderHost=shared`   | One per busy window | Batched               | Shares with compatible previews |

Reload when switching modes. These switches affect one window. Existing model previews can still pool their WebGL contexts in every mode. Terrain uses antialiasing and only joins antialiased views. The shared canvas is sized for each draw and copied to the output before another view can use it. Changing sizes can add allocation costs. The last user releases the context. A context loss affects every participant.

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

## Scheduling and GPU particles

Input work in Pegea and Catena runs before ordinary draws. A caret blink can join the batch without laying out text. If the graph and camera are unchanged, Catena reuses visibility and glyph ranges. Editing a terrain section with the same quad count keeps its GPU address. Bounds, connectivity, material counts and visibility can still invalidate the draw list.

The particle gallery compiles layout and animation changes into a paint mask. Hidden examples stop and the timer targets 30 Hz. Under pressure the scheduler defers background work up to three display callbacks. The next callback gets every outstanding change. This is a fixed 120 Hz budget estimate with a sampled queue fence. It cannot interrupt work already running or predict a browser's actual presentation deadline.

With `?gpuGallery=1`, animated examples share one transparent WebGPU canvas. Visible tiles use viewport and scissor rectangles in one pass. DOM buttons own layout, labels, focus and pointer input. The canvas follows their scrolling container and has a clipped, single-sample color and depth target capped at 2048 pixels per axis. The experiment removes per-tile canvas copies. It changes antialiasing and can cost more attachment memory when the visible rows contain large gaps. Reduced motion, unsupported devices and recovery use the existing individual outputs. This tests direct presentation in the gallery only. The text editor, graph and 3D viewport keep separate canvases.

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

All analytic runs met the 2 ms CPU and 100 KB upload targets. **The 4 ms GPU and 4 KB allocation goals remain open.** The first case in each process pays larger JIT costs. Four successive 240-frame flat traces in one process sampled 11,621, 4,205, 4,956 and 5,642 bytes per frame. The trace still includes number boxing during bone animation, camera and geometry math, the benchmark driver and GPU API instrumentation. Browser heap counters exclude GPU allocations. The three-editor test observed zero submissions on an idle frame. This 60 Hz setup cannot establish 120 Hz presentation.

Pyrosome and scene together measured 44,044 bytes gzip, up 38 bytes from the first resident pass. All existing distribution budgets passed. The optional gallery module is 1.02 kB gzip in the web build. The separate analytic particle entry measured 4,058 bytes gzip with the shared GPU package external. It stays out of the default IDE build.

### Compatibility and checks

The CPU renderer sorts numeric active indices. The arena uses one column for active slots and the free stack. Nine probe cases spanning camera jumps, churn and coherent motion at 16, 1,000 and 5,000 particles matched the reference stream exactly.

The opt-in `@salpland/particle-renderer/gpu` entry accepts fixed XY sprites with velocity, constant acceleration and optional sinusoidal Z motion. Call `createGpuParticles(device, format, sampleCount, textureView, effects)` and pass the result and time in seconds after the two ordinary particle arguments to `ViewportRenderer.render`. Use `view()` for an additional camera, `update(effect, firstSlot, seeds)` for a contiguous edit and `dispose()` on each view. The caller owns the texture and recreates the set after device loss. Scripted effects, collisions, changing appearance and CPU inspection continue through the existing runtime. There is no automatic conversion of arbitrary particle documents.

Pass `null` for the texture of a solid-color effect. Its vertex shader evaluates motion directly and only the 80-byte frame uniform is private to each camera. Identical source-over writes within a layer can be reordered because the pass never writes depth. To draw more tints over the same population, set `overlays` to an ordered array of RGBA tuples. Each draw binds a constant tint with zero vertex stride. Edits to the population affect every layer.

For textured effects the compute pass evaluates positions, conservatively clips entire quads and sorts each effect by squared camera distance with slot order breaking ties. Local runs of 256 merge into a permutation that the vertex shader reads through a reusable indirect render bundle. An unchanged camera, time and seed revision replay the previous result. No production readback is needed.

The diagnostic reads back exact sort order and indirect counts for ties, partial visibility, an empty effect and a sparse edit after the original camera closes. The animated comparison tests all RGBA channels against the compact CPU path. Across 120 consecutive frames per variant, at most 112 of 921,600 pixels changed for sorted and layered draws (0.0122%) and 82 for flat draws (0.0089%). The largest frame mean absolute difference was 0.00239 on the 0–255 channel scale, rounded up. Single-precision motion and ordering can differ from CPU arithmetic. The diagnostic rejects more than 0.1% changed pixels or a frame mean above 0.05. It does not measure perceived flicker.

## Reproduce

From `packages/pyrosome`, with Chromium and hardware WebGPU available, run the following commands.

```sh
node bench/shared.mjs
BACKENDS=gpu CASES='combined:50000 combinedBurst:50000 combinedGpu:50000 combinedLayers:50000 combinedFlat:50000' FRAMES=60 RAW=1 node bench/browser.mjs --stress --aa --shared --rounds=3
BACKENDS=gpu CASES='combinedFlat:50000 combinedLayers:50000 combinedGpu:50000 combinedBurst:50000 combined:50000' FRAMES=60 RAW=1 node bench/browser.mjs --stress --aa --shared --rounds=3
BACKENDS=gpu CASES='combinedFlat:50000 combinedGpu:50000 combinedLayers:50000' FRAMES=8 node bench/browser.mjs --stress --aa --shared --loss
CASES=combined:50000 FRAMES=40 node bench/browser.mjs --stress --aa
CASES=combined:50000 FRAMES=40 node bench/browser.mjs --stress --aa --shared
```

The first command checks all three engines, forces WebGL context and WebGPU device loss in the hosted combined fixture, and verifies recovery, draw counts, submissions, full initial and final hashes and sampled pixel fingerprints from both outputs every frame. The next three commands compare particle paths and force resident particle recovery. For the original host timings, alternate the last two commands. Add `--readback` to both for the separate blocking diagnostic.

Before enabling pooled terrain by default, measure presentation on high-refresh displays and WebKit, especially with differing canvas sizes, scrolling text and active model manipulation. Keep the isolated switch available while checking whether a slow view delays input feedback in another.
