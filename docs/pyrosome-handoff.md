# Pyrosome performance handoff

The interactive cutover was `2a4ebf13` on [PR #84](https://github.com/salplabs/salp/pull/84). The original five-PR stack through #106 has merged. Keep hosted workflows disabled. Read [AGENTS.md](../AGENTS.md) and the [rendering plan](rendering-plan.md) before editing.

## Brief

Replace Three.js across every 3D surface in Salp — worlds and structures, Model Studio and entity previews, particles, items, texture sets, galleries, agent captures, Actions previews, website scenes and offline art generation — with **Pyrosome**, a tailor-built Minecraft Bedrock rendering engine (WebGPU first, WebGL2 fallback).

- **Ground-up rewrite, not incremental patches:** Follow the precedent of Pegea ([PR #76](https://github.com/salplabs/salp/pull/76)) and Catena ([PR #82](https://github.com/salplabs/salp/pull/82)). Do not shy away from breaking changes or refactoring connected systems when their foundations limit frame pacing, memory or size.
- **Fast editor-to-preview bridge:** Carry edits from Pegea's view model to any dependent preview, even for background documents, using the shared incremental `@salplabs/json-source/tape` path without duplicating Tape or colliding with PR #99.
- **Hard size budget:** Keep the renderer below **42,000 gzip bytes** and target **32,000** for the independently compressed renderer and scene together while net-shrinking Salp's shipped bundles and installed footprint.
- **Bedrock visual fidelity:** Treat matching Minecraft Bedrock's rendering model and aesthetic as a first-class goal alongside speed, memory and size.

## North star

Every 3D interaction in Salp should feel like native code running smoothly at **120 Hz** (`8.33 ms` frame budget; targets: ≥99% refresh opportunities met, p95 main-thread ≤4 ms, p95 GPU ≤6 ms, p95 input-to-visible ≤16.7 ms) regardless of what reasonable thing the user does — orbiting, dragging, painting, animating, streaming terrain or editing text in another tab.

Write TypeScript with the same discipline as native systems code, obsessing over performance, memory and size at every step:

- **Hot-loop hash tables → flat arrays:** Replace lookups with dense integer indices and pack hot flags/metadata into index bits where measured faster.
- **Object graphs → data-oriented layouts (AoS → SoA):** Split columns by access pattern and reuse borrowed typed buffers instead of allocating per-frame objects or snapshots.
- **Sequential awaits → parallel execution:** Overlap independent loads, decodes and setup work; cancel stale work cleanly.
- **Relentless allocation & footprint reduction:** Eliminate steady-state per-frame and per-edit allocations; minimize CPU heap, typed arrays, GPU residency and shipped bytes.
- **Measure the whole interaction:** Profile before changing layouts, verify pixel/numeric parity and memory after every change, and never claim 120 Hz or Bedrock fidelity without real hardware and reference evidence. Finish cleanly — do not stop early or leave Three.js behind.

## Third pass on #114

Compare merged main (`bbc8e7c`) and the second draft (`5b03da1`) with the third pass (runtime at `f5d27fa`). The sections below retain the original experiments. Only the full workload comparisons below measure gains.

### Why the combined GL tail is high

The stress page draws a 50,000-box animated scene and 50,000 moving sprites into one 1280 × 720 canvas. A separate GL context streams and edits a page and draws 262,144 terrain quads into another canvas. Each frame has two elapsed queries. The reported GPU metric sums the two observations **on that frame**. Queued work from the first context can still run during the second query. A timer includes GPU scheduling and waits. The sum cannot establish how long presentation took.

I ran three fresh 32-frame diagnostic sweeps on the second draft, reversing the middle order. Below are the individual GPU p95s and the two readings for the same frame at the pooled p95 across 96 frames, in ms. Both queries and the CPU animation remain active when a view is omitted. For the tiny raster cases the scissor covers one pixel after the initial frame. These variants intentionally change the image. Only the temporary diagnostic page permits blank frames.

| GL diagnostic | Run 1 / 2 / 3 | Entity query | Terrain query | Same-frame sum |
|---|---:|---:|---:|---:|
| Full | 12.89 / 14.20 / 14.47 | 7.83 | 6.50 | 14.33 |
| Skip all draws, keep transfers | 0.31 / 0.27 / 0.28 | 0.14 | 0.16 | 0.30 |
| Omit terrain view | 2.91 / 2.96 / 2.91 | 2.92 | 0 | 2.92 |
| Omit entity view | 3.09 / 3.10 / 3.10 | 0 | 3.10 | 3.10 |
| Skip terrain draws, still submit clear and transfers | 6.67 / 6.86 / 7.44 | 4.15 | 2.71 | 6.86 |
| Skip model draws, keep particles | 4.03 / 4.09 / 4.76 | 0.80 | 3.29 | 4.09 |
| Skip particle draws, keep uploads | 11.08 / 11.21 / 12.85 | 6.84 | 5.84 | 12.68 |
| Skip sprite submission | 11.85 / 11.82 / 10.06 | 5.85 | 5.96 | 11.82 |
| Skip page churn | 12.56 / 14.48 / 14.44 | 7.11 | 7.33 | 14.44 |
| Scissor terrain | 9.61 / 9.59 / 9.70 | 5.39 | 4.22 | 9.61 |
| Scissor models and sprites | 9.17 / 7.07 / 6.72 | 3.14 | 3.87 | 7.01 |
| Scissor both | 5.12 / 5.06 / 5.14 | 3.81 | 1.31 | 5.12 |

Even a clear and transfers on the terrain context timed at 2.71 ms when the entity context was busy. Removing page replacement had little effect. The scissor changes coverage, overdraw and tiling together, so it cannot isolate depth testing. Omitting all subuploads gave 31.14 / 28.97 / 32.24 ms. That left stale transforms and uninitialized replacement pages, so it was unsuitable for estimating transfer cost.

### What changed

- GL keeps the original packed terrain and adds a second set of six indices per 16 quads in the shared index buffer. On a continuous flat strip the outer corners reproduce the same projected UVs, winding, plane, constant light and material. A proof checks every adjacent record including signed coordinate progression, face, section, dimensions and AO. It covers the forward corner orders on east, down and south faces. Single-range solid draws can use a normal prefix followed by proven strips in the same multi-draw. Other orientations, multiple ranges, crossed faces, unaligned tails, fading and translucent draws keep their original indices. A partial write retires all touched groups and earlier groups. Page replacement resets the proof. A one-row shared template costs an extra 3,072 bytes regardless of page count. In the stress scene a page without edits now submits 768 indices instead of 12,288. After the first quad changes it submits 858. The browser test compares an entire continuous gradient-textured range against split ranges before and after a lighting edit and a hole. Perspective precision at internal edges and heterogeneous real terrain remain important to check on other GPUs.
- Mutable streams allocated by the particle renderer at capacity 2,048 or above can use one fixed-size WebAssembly memory each. The 280-byte SIMD module is included in the shipped JS. Its Rust source and regeneration command are in `packages/pyrosome/bench/pack.rs`. Four unaligned 128-bit comparisons cover every fixed lane while an overlapping store gathers XYZ. The fourth lane is overwritten by the next center or lands in reserved padding. Late differences select the 36-byte or 68-byte layout without revalidating a prefix. A rejected module, unavailable SIMD, small batches and external views take the JS path. Signed zero, infinity, NaNs, late differences, subarrays and changes in active length are tested. Arbitrary rotations and HDR lanes stay full precision. Consumers must respect the typed view's byte offset and length. Wasm-backed buffers cannot be detached for transfer. Direct producers continue to allocate just the compact stream.
- Stable radix passes pack the high key byte with a 24-bit active index. The old key column becomes the ordered index column. Strict distance comparisons repair collisions before gathering particle objects. At capacity above 65,536 the column widens. Beyond 2²⁴ elements or for nonfinite distances the stable object comparator remains available. The same comparator bounds pathological repairs. Small lists below 256 also sort directly. This removes the prior temporal identity table and epoch state. The runtime probe below checks churn and jumps.
- Unconditional literal controller definitions borrow the same passes on later draws into the same columns. Hurt and fire queries still run in order. A different owner or pass visibility write invalidates reuse. Dynamic resource choices, conditions, visibility, color, lighting multipliers and UV animation stay live. Public frame snapshots have separate columns. The internal draw result and its pass arrays must be treated as read-only.
- The production build specializes fixed WebGL and WebGPU enum reads and compacts multiline shader strings after TypeScript lowering. Device constants are checked against the DOM types. Shader expressions remain executable, and preprocessor lines retain line breaks. The IDE, site, Actions, model viewer and renderer use the same build plugin. Development retains the named source. Neither grouping nor backend loading changed.

### Experiments not shipped

- A full lattice index buffer sharing coincident vertices kept every triangle. GL Voxel Studio GPU p95 improved from 2.142 to 1.864 ms, but combined was 12.346 → 12.660 and direct combined 12.548 → 12.694. An eight-quad strip prototype reached 1.648 ms on the 524,288-quad world and 1.123 on Voxel Studio versus 5.937 and 2.110. It lost the entire proof on each edit. The final template halves the extra index cost and retains the unaffected suffix.
- One-pass JS promotion, integer comparison, XOR and unaligned double comparisons did not close the mutable GL gap. Integer promotion with numeric sorting measured 4.750 → 5.575 ms against main at 6×. A separate 1,199-byte Wasm radix implementation took 0.092–0.098 ms versus 0.094–0.099 for the numeric JS sort after warmup on 12,500 moving particles in Node. It needed more scratch space. Larger 9–11-bit histograms yielded overlapping timings around 0.076–0.080 ms in a separate sweep.
- A shared device-independent entity scheduler owned model/image release, binding changes, ground insertion and ordering. The backend chunks shrank by 311 bytes together and the shared chunk grew by exactly 311. It also added indirect calls in the hot loop. The trial stayed out. Replacing individual device constants with imports instead of specializing them increased the distribution by 352 bytes in a build probe.

### Distribution and applications

Ungrouped Pyrosome plus scene gzip is **45,096 → 44,599 → 43,907 bytes**. This misses 32,000 by 11,907. Raw size is 98,032 bytes. The grouped historical output is 39,668 gzip. Renderer-only without build specialization is 37,306 gzip. The three checks remain separate. The independent ceiling is now 44,050. Scene still costs 8,119 bytes. The previous empty-shader diagnostic already exceeded the entire 32,000-byte budget. In the new build, the two world backends, two entity backends, material preview and scene alone account for over half the distribution. A call-site survey of the scene API still found consumers for single-use operations including view offsets, wireframe updates, ray tests and normal transforms. They remain in the distribution.

Release builds use the same generated assets. JS totals include all emitted files, each compressed separately at level 9. The Actions report is a single script with embedded assets and its budget uses Node’s default gzip. The inline SIMD bytes are included in those scripts. No separate shader or kernel download is required.

| Asset | Main raw / gzip | Second draft raw / gzip | Third pass raw / gzip |
|---|---:|---:|---:|
| IDE, 242 JS files | 8,187,800 / 2,711,500 | 8,166,470 / 2,709,849 | 8,162,853 / 2,708,898 |
| IDE, four Wasm files | 71,236,608 / 16,421,097 | 71,236,608 / 16,421,097 | 71,236,608 / 16,421,097 |
| Actions standalone | 1,311,883 / 393,429 | 1,298,495 / 393,328 | 1,297,501 / 393,298 |

The IDE saves 24,947 bytes raw and 2,602 compressed against main, leaving 27,398 of the 30,000 gzip target. Against the second draft the JS saving is 951 gzip. The GL world chunk grew by 107 gzip against that draft. The GL and WebGPU sprite chunks shrank by 244 and 206, the entity chunks by 192 and 131, and WebGPU world by 235. Module placement affects chunk-level differences. Actions saves only 30 gzip against the second draft.

### Full frame comparisons

Each table uses three alternating pairs plus three matched pairs of the reference in fresh headless browsers. The same browser fixture runs in both exports. For the candidate the local copy of the headless build harness also passed the production device plugin to Vite. Runs were serialized under the shared machine lock. Desktop and 6× use 32 timed frames after 12 warmups for particles and combined, and desktop uses 25 for the other groups. Throttling applies to the browser CPU only. All times are milliseconds. Open is the median through the first submitted draw. Other triples are medians across runs of p50 / p95 / max. Noise is the largest absolute difference of the paired control p95s. The guard checks each run, so a median below the threshold can still produce a failure. The harness compares full initial and final pixel hashes on each backend. It does not hash every timed frame.

On desktop against main the original GL combined p95 dropped from 12.904 to 9.687 ms, with 1.252 ms control spread. The direct stream went from 14.265 to 9.977 with 1.082 spread. The corresponding medians rose from 7.896 to 8.469 and 7.848 to 8.512. The 9.687 ms frame was 5.347 entity and 4.340 terrain, with 0.995 CPU. GL still misses 6 ms by 3.687 on that stream. WebGPU combined p95 went from 4.784 to 4.981, inside a 2.556 ms spread. GL mutable particles alone moved from 0.880 to 0.955 CPU and 0.667 to 1.444 GPU with respective spreads of 0.295 and 1.689. Do not infer a standalone desktop GL improvement.

At 6× against main, mutable GL particles improved from 5.730 to 4.950 ms CPU p95 with 0.690 spread. Submission measured 1.270 → 1.300. Mutable WebGPU submission was 5.395 → 2.255. The earlier GL regression did not reproduce with the SIMD gather. Both combined GL variants improved outside control spread on GPU. Controller checks passed. The worst candidate controller p95 across those 12 combined runs was 0.115 ms. Particle sort p95 medians were 3.845 → 2.980 and 3.765 → 2.975 on WebGPU, 4.010 → 2.865 and 3.790 → 3.300 on GL. All four had at least one run over 3 ms, and the complete 6× frames still exceed 4 ms. This leaves real work on sort tails, general mutable validation, scheduling between GL contexts and fragment cost. No timing limit was changed.

The first 50,000-box Studio edit against main measured 8.020 → 2.400 ms on WebGPU and 7.705 → 2.025 on GL. Warm edits were 7.045 → 1.280 and 7.070 → 1.325. The cold WebGPU open was slower by 2.155 ms. The warm opens were faster by 4.880 and 8.495. Live backing fell by about 6.32 MB on each backend. These gains include the compiler and geometry changes from the first two passes.

Against the second draft at 6×, mutable GL CPU p95 moved from 5.280 to 4.730 ms with 0.235 spread. Submission improved from 2.330 to 1.245. WebGPU mutable CPU changed from 6.040 to 5.335 within 1.125 spread, and submission from 3.145 to 1.885. The direct WebGPU case tripped the CPU comparison at 4.495 → 4.975, with 0.195 spread. Motion rose from 1.780 to 2.345, sorting from 2.565 to 2.985 and submission from 1.535 to 1.640 at their own p95s. These are independent tails. Direct GL CPU moved from 3.695 to 3.900 within a 0.405 spread. Combined GL GPU p95 fell from 13.006 to 9.671 and 14.289 to 9.269 with 2.071 and 1.491 spread. No controller failures appeared.

The 524,288-quad GL world dropped from 6.899 to 0.781 GPU p95 against main. Voxel Studio fell from 2.237 to 0.733. CPU time increased in that group. GL Voxel Studio and sparse animation failed the CPU comparison at 0.140 → 0.395 and 0.140 → 0.375. A second three-pair comparison with controls reversed the case order and passed both at 0.340 → 0.345 and 0.230 → 0.245. World and Voxel Studio GPU improvements reproduced at 5.898 → 0.822 and 2.173 → 0.732. WebGPU world exceeded 6 ms in the first group at 6.160 within 1.377 spread and was 5.374 on the repeat. All eight repeat comparisons passed. The tables retain the original groups.

Against the second draft on desktop, combined GL GPU p95 fell from 14.510 to 9.990 with 2.252 spread and from 13.354 to 9.916 with 1.459 spread on the direct stream. CPU timings varied greatly during this series even with the lock. Within-control CPU p95 spreads reached 4.445 ms on direct GL. The second series exceeded 4 ms even on some unthrottled standalone particle workloads. Compare paired runs within each series only. The two sets of candidate times are not interchangeable.

Repeating both standalone WebGPU cases at 6× in reverse order against the second draft gave direct CPU 4.945 → 4.535 within 0.845 spread and mutable 6.135 → 5.035 with 0.665 spread. The direct CPU failure did not repeat. The sort check failed for both, at 2.815 → 3.085 and 2.955 → 3.105. There is no consistent sort improvement over the second draft under throttling.

Studio first edits versus the second draft were 1.795 → 1.765 on WebGPU and 2.355 → 2.855 on GL, within 0.130 and 1.280 control spread. Warm edits were 1.195 → 1.230 and 1.205 → 1.150. Both devices retained the earlier storage and edit budgets.

The second draft comparison also reproduced the uniform GL terrain gains. World GPU p95 was 5.953 → 1.092 ms and Voxel Studio 2.190 → 0.931, versus 0.076 and 0.160 control spread. All 60 paired workload rows across both references matched initial and final hashes. Replaying all raw records with the new producer-storage guard reproduced the same results and failures.

#### Desktop against merged main

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 18.005 / 19.515 | 1.46/1.57/1.685 | 0.895/0.99/1.03 | 0.24 | 0.59/0.655/1.704 | 0.59/0.655/0.655 | 0 | pass |
| gpu burst:50000 | 10.655 / 5.21 | 1.435/1.555/1.565 | 0.83/0.88/0.93 | 0.51 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0.066 | pass |
| gpu combined:50000 | 63.14 / 58.095 | 1.765/2.525/2.59 | 1.255/1.52/1.525 | 0.23 | 4.653/4.784/4.784 | 4.719/4.981/6.554 | 2.556 | pass |
| gpu combinedBurst:50000 | 55.655 / 45.885 | 1.725/1.865/1.875 | 1.06/1.145/1.155 | 0.59 | 4.653/4.981/6.619 | 4.719/4.784/4.85 | 2.949 | pass |
| gl particles:50000 | 14.4 / 14.795 | 0.815/0.88/0.925 | 0.76/0.955/1 | 0.295 | 0.647/0.667/0.982 | 0.643/1.444/1.929 | 1.689 | pass |
| gl burst:50000 | 10.055 / 8.09 | 0.815/0.89/0.895 | 0.68/0.735/0.735 | 0.35 | 0.645/0.677/1.208 | 0.643/0.661/0.67 | 0.266 | pass |
| gl combined:50000 | 72.685 / 68.3 | 1.125/1.21/1.22 | 1.015/1.12/1.14 | 0.09 | 7.896/12.904/14.1 | 8.469/9.687/9.982 | 1.252 | pass |
| gl combinedBurst:50000 | 64.65 / 57.8 | 1.055/1.13/1.14 | 0.96/1.075/1.115 | 0.115 | 7.848/14.265/14.533 | 8.512/9.977/10.004 | 1.082 | pass |

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu studio:50000 | 66.86 / 69.015 | 0.285/0.385/0.385 | 0.315/0.41/0.51 | 0.515 | 2.818/3.342/3.342 | 2.818/2.884/2.884 | 1.376 | pass |
| gpu studioWarm:50000 | 48.17 / 43.29 | 0.295/0.365/0.465 | 0.3/0.365/0.38 | 0.85 | 2.818/2.818/2.884 | 2.818/2.818/2.884 | 0.786 | pass |
| gpu model:50000 | 51.535 / 44.905 | 0.34/0.415/0.445 | 0.335/0.41/0.43 | 0.775 | 1.638/1.638/1.638 | 1.638/1.638/1.638 | 0.262 | pass |
| gl studio:50000 | 64.125 / 64.02 | 0.22/0.29/0.29 | 0.235/0.29/0.295 | 0.4 | 2.454/2.476/2.477 | 2.448/2.478/2.719 | 0.175 | pass |
| gl studioWarm:50000 | 51.34 / 42.845 | 0.22/0.27/0.29 | 0.22/0.3/0.34 | 0.3 | 2.446/2.479/2.75 | 2.457/2.482/2.544 | 0.04 | pass |
| gl model:50000 | 60.34 / 51.045 | 0.25/0.31/0.33 | 0.28/0.325/0.33 | 0.215 | 2.478/2.507/2.517 | 2.483/2.517/2.527 | 0.851 | pass |

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu world:524288 | 9.565 / 10.07 | 0.3/0.385/0.405 | 0.1/0.19/0.21 | 0.26 | 5.308/5.571/6.816 | 5.308/6.16/6.16 | 1.377 | pass |
| gpu voxel:262144 | 5.72 / 3.305 | 0.115/0.31/0.33 | 0.28/0.34/0.355 | 0.08 | 2.228/2.359/2.425 | 2.228/2.294/2.294 | 0.721 | pass |
| gpu sparse:50000 | 58.495 / 57.62 | 0.11/0.175/0.185 | 0.24/0.355/0.42 | 0.335 | 1.638/1.901/1.901 | 1.638/1.769/1.769 | 0.459 | pass |
| gpu worker:50000 | 58.015 / 55.64 | 0.35/0.465/0.485 | 1.275/1.665/1.67 | 1.215 | 1.638/1.966/1.966 | 1.638/1.901/3.998 | 0.262 | pass |
| gl world:524288 | 13.485 / 14.65 | 0.12/0.165/0.18 | 0.11/0.465/0.49 | 0.035 | 5.855/6.899/6.944 | 0.738/0.781/0.785 | 1.199 | pass |
| gl voxel:262144 | 9.005 / 13.74 | 0.095/0.14/0.14 | 0.335/0.395/0.455 | 0.065 | 2.136/2.237/2.474 | 0.703/0.733/0.736 | 0.138 | cpu |
| gl sparse:50000 | 64.325 / 63.57 | 0.095/0.14/0.17 | 0.19/0.375/0.375 | 0.045 | 2.354/3.543/4.021 | 2.337/2.435/2.629 | 0.27 | cpu |
| gl worker:50000 | 57.885 / 55.55 | 0.31/0.43/0.54 | 0.255/0.925/1.05 | 0.245 | 2.485/2.646/2.698 | 2.504/2.565/2.572 | 0.586 | pass |

#### 6× CPU against merged main

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 72.79 / 68.88 | 8.82/9.535/9.705 | 5.27/6.06/6.445 | 1.16 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | blend sort |
| gpu burst:50000 | 52.31 / 30.42 | 8.885/9.355/9.525 | 4.91/5.335/5.645 | 0.805 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | blend sort |
| gpu combined:50000 | 321.935 / 272.9 | 10.72/12.025/12.055 | 6.65/7.55/7.615 | 1.935 | 4.719/4.784/4.85 | 4.653/4.784/4.85 | 1.835 | pass |
| gpu combinedBurst:50000 | 263.095 / 201.235 | 10.455/11.385/11.91 | 6.12/7.035/7.18 | 1.205 | 4.719/4.784/4.915 | 4.719/4.784/4.784 | 1.77 | pass |
| gl particles:50000 | 55.41 / 59.26 | 4.95/5.73/6.145 | 4.255/4.95/4.97 | 0.69 | 0.645/0.666/0.668 | 0.645/0.662/0.663 | 0.007 | blend sort |
| gl burst:50000 | 42.095 / 33.58 | 4.88/5.465/6.05 | 4.26/4.81/4.965 | 0.44 | 0.644/0.665/0.67 | 0.648/0.663/0.67 | 0.081 | blend sort |
| gl combined:50000 | 316.325 / 266.145 | 6.82/7.67/8.025 | 5.93/6.995/7.23 | 1.195 | 8.008/12.189/12.44 | 7.701/9.181/9.624 | 0.186 | pass |
| gl combinedBurst:50000 | 272.77 / 222.39 | 6.495/7.24/7.26 | 5.705/6.56/6.625 | 1.23 | 8.262/12.415/12.802 | 7.739/9.931/9.987 | 1.227 | pass |


#### Desktop against second draft

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 20.935 / 18.565 | 4.175/5.665/5.73 | 3.775/5.035/5.955 | 3.465 | 0.59/0.655/0.655 | 0.655/0.655/0.655 | 0 | pass |
| gpu burst:50000 | 7.91 / 7.895 | 4.82/5.67/5.7 | 4.795/5.7/5.74 | 3.3 | 0.655/0.655/0.655 | 0.655/0.655/0.655 | 0 | pass |
| gpu combined:50000 | 69.585 / 66.225 | 4.355/4.8/5.005 | 1.35/3.57/4.455 | 1.63 | 4.915/5.177/5.243 | 4.784/5.112/5.243 | 0.197 | pass |
| gpu combinedBurst:50000 | 45.245 / 45.07 | 4.35/4.97/5.485 | 3.16/4.975/5.7 | 1.875 | 4.915/5.177/5.177 | 4.915/5.177/5.177 | 0.197 | pass |
| gl particles:50000 | 16.74 / 15.225 | 4.31/6.32/6.405 | 4.56/5.355/5.355 | 0.955 | 0.737/0.765/0.778 | 0.735/0.767/0.77 | 0.011 | pass |
| gl burst:50000 | 13.83 / 12.205 | 4.955/5.105/5.115 | 5.025/5.185/5.28 | 4.445 | 0.729/0.75/0.752 | 0.73/0.751/0.759 | 0.082 | pass |
| gl combined:50000 | 69.285 / 71.535 | 3.375/4.035/4.345 | 3.67/4.12/4.255 | 2.81 | 10.653/14.51/14.613 | 8.866/9.99/10.097 | 2.252 | pass |
| gl combinedBurst:50000 | 51.61 / 58.165 | 3.45/3.83/3.93 | 3.445/3.74/3.785 | 2.58 | 10.829/13.354/14.408 | 8.986/9.916/10.052 | 1.459 | pass |

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu studio:50000 | 54.19 / 53.965 | 1.185/1.505/1.57 | 1.175/1.47/1.495 | 0.12 | 2.884/2.949/2.949 | 2.884/2.949/2.949 | 0 | pass |
| gpu studioWarm:50000 | 52.455 / 52.985 | 1.29/1.73/1.825 | 1.38/1.555/1.735 | 0.42 | 2.884/2.949/2.949 | 2.884/2.949/3.015 | 0 | pass |
| gpu model:50000 | 55.98 / 55.175 | 1.125/1.465/1.575 | 0.92/1.535/1.57 | 0.185 | 1.638/1.704/1.704 | 1.638/1.704/1.704 | 0.066 | pass |
| gl studio:50000 | 54.615 / 52.39 | 1.03/1.25/1.35 | 0.96/1.11/1.18 | 0.155 | 2.562/2.609/2.642 | 2.567/2.616/2.647 | 0.033 | pass |
| gl studioWarm:50000 | 53.1 / 52.51 | 1.13/1.345/1.36 | 0.915/1.31/1.35 | 1.065 | 2.56/2.595/2.595 | 2.548/2.591/2.61 | 0.057 | pass |
| gl model:50000 | 56.58 / 57.09 | 1.405/1.69/1.805 | 1.285/1.47/1.66 | 0.095 | 2.588/2.632/2.642 | 2.592/2.631/2.644 | 0.025 | pass |

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu world:524288 | 8.94 / 10.185 | 0.275/0.345/0.385 | 0.25/0.325/0.34 | 0.075 | 5.308/5.439/5.505 | 5.308/5.439/5.505 | 0.131 | pass |
| gpu voxel:262144 | 7.18 / 6.885 | 0.3/0.42/0.5 | 0.16/0.215/0.295 | 0.195 | 2.228/2.294/2.359 | 2.228/2.228/2.294 | 0.131 | pass |
| gpu sparse:50000 | 67.985 / 74.92 | 0.28/0.455/0.49 | 0.315/0.465/0.495 | 0.19 | 1.638/1.704/1.704 | 1.638/1.704/1.704 | 0.066 | pass |
| gpu worker:50000 | 51.175 / 52.735 | 0.985/1.41/1.535 | 0.28/1.055/1.06 | 0.695 | 1.638/1.704/1.704 | 1.638/1.704/1.704 | 0.065 | pass |
| gl world:524288 | 12.8 / 12.185 | 0.24/0.315/0.375 | 0.285/0.39/0.39 | 0.09 | 5.836/5.953/6.253 | 0.843/1.092/1.107 | 0.076 | pass |
| gl voxel:262144 | 13.76 / 14.49 | 0.205/0.325/0.345 | 0.24/0.33/0.355 | 0.16 | 2.128/2.19/2.194 | 0.737/0.931/0.935 | 0.16 | pass |
| gl sparse:50000 | 67.825 / 68.025 | 0.26/0.37/0.375 | 0.16/0.255/0.28 | 0.285 | 2.349/2.426/2.432 | 2.31/2.389/2.39 | 0.294 | pass |
| gl worker:50000 | 51.84 / 53.505 | 1.18/1.43/1.61 | 1.015/1.415/1.42 | 1.355 | 2.582/2.655/2.661 | 2.558/2.628/2.648 | 0.19 | pass |

#### 6× CPU against second draft

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 68.95 / 65.925 | 5.63/6.04/6.22 | 4.61/5.335/5.82 | 1.125 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gpu burst:50000 | 25.73 / 24.705 | 4.105/4.495/4.955 | 4.28/4.975/5.43 | 0.195 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | cpu, blend sort |
| gpu combined:50000 | 253.18 / 244.83 | 6.51/7.37/7.56 | 5.47/6.145/6.335 | 1.125 | 4.719/4.784/4.85 | 4.719/4.784/4.784 | 0 | pass |
| gpu combinedBurst:50000 | 187.235 / 191.255 | 5.025/5.565/5.825 | 5.065/5.84/5.95 | 0.295 | 4.719/4.784/4.784 | 4.719/4.784/4.85 | 0.065 | pass |
| gl particles:50000 | 57.295 / 49.455 | 4.91/5.28/5.305 | 3.835/4.73/4.745 | 0.235 | 0.643/0.661/0.666 | 0.645/0.665/0.667 | 0.005 | blend sort |
| gl burst:50000 | 30.075 / 30.13 | 3.305/3.695/3.75 | 3.46/3.9/3.975 | 0.405 | 0.644/0.661/0.664 | 0.643/0.665/0.67 | 0.003 | blend sort |
| gl combined:50000 | 250.99 / 255.645 | 5.84/6.37/6.5 | 4.65/5.635/6.05 | 0.58 | 10.399/13.006/14.497 | 7.812/9.671/10.045 | 2.071 | pass |
| gl combinedBurst:50000 | 201.69 / 207.97 | 4.425/5.575/5.8 | 4.425/5.215/5.295 | 0.68 | 9.743/14.289/14.505 | 7.886/9.269/9.599 | 1.491 | pass |

### Memory

Each measurement is JS heap / backing storage above the pre-case sample in decimal MB. Peak uses per-counter maxima sampled during the trace. Live and closed follow forced GC. Closed deltas can include module state or be negative when older objects are collected. Sampling is statistical, and some per-frame allocations belong to the observer and benchmark. The mutable cases add the full page-rounded 4,194,304 bytes of linear memory to peak and live because Chrome's Runtime.getHeapUsage omits Wasm linear memory. Closed only reports CDP counters, which cannot verify reclamation of linear memory. The weak map has no strong root for the producer. The four direct arrays take 600,224 bytes without Wasm. The earlier JS-only compact mutable path needed 4,000,224 bytes across source and center staging. The new path therefore costs 194,080 extra bytes for these batches. General mode can also hold JS scratch. CPU numbers do not include device resources.

Compared with main, standalone GL mutable live backing **increased** from 5.516 to 6.108 MB, while WebGPU fell from 7.315 to 6.110 MB. Direct streams fell to 2.514 MB live on both. Sampled allocations on standalone particle frames rose on both devices, even on the direct path. In the combined scene both producers reduced sampled allocations and live backing. For instance GL direct combined measured 46,685 → 29,225 B/frame and 77.881 → 68.530 MB live backing.

The 50,000-box Studio model keeps 6,449,144 bytes of geometry and pose storage, and the three-pass animated model uses 6,513,928. The device-side particle payload and draw count are unchanged from the second draft. Mutable GL uploads 600,224 bytes and WebGPU 600,480 per frame including transforms. The 128 terrain pages hold 4,194,304 bytes of records. The shared GL indices cost 52,224 bytes for a one-row maximum page. At the IDE’s 64-row maximum the template grows from 3,145,728 to 3,342,336 bytes, an extra 196,608 bytes even for irregular pages. This excludes browser-managed render targets, the atlas and driver copies.

#### Desktop memory against main

| Case | Peak before | Peak after | Live before | Live after | Closed before | Closed after | Allocated B/frame before / after |
|---|---:|---:|---:|---:|---:|---:|---:|
| gpu particles:50000 | 3.487/11.002 | 4.604/9.796 | 1.790/7.315 | 1.778/6.110 | 0.351/0.001 | 0.348/0.002 | 12807 / 13577 |
| gpu burst:50000 | 2.641/11.000 | 2.892/6.200 | 1.476/7.314 | 1.476/2.514 | 0.012/0.000 | 0.017/0.000 | 7942 / 8453 |
| gpu combined:50000 | 16.887/87.353 | 15.752/79.798 | 10.088/79.099 | 10.077/71.543 | 0.249/-0.583 | 0.219/-0.583 | 64254 / 48175 |
| gpu combinedBurst:50000 | 14.364/87.110 | 12.391/75.952 | 9.910/79.682 | 9.936/68.532 | 0.053/0.000 | 0.043/0.000 | 48194 / 30514 |
| gl particles:50000 | 2.331/9.203 | 2.333/9.794 | 1.695/5.516 | 1.688/6.108 | 0.261/0.003 | 0.253/0.000 | 11063 / 12551 |
| gl burst:50000 | 1.904/9.200 | 2.500/2.514 | 1.467/5.514 | 1.481/2.514 | 0.012/0.000 | 0.018/0.000 | 6148 / 9221 |
| gl combined:50000 | 15.383/85.429 | 14.363/79.670 | 10.493/77.882 | 10.506/72.125 | 0.657/0.001 | 0.643/0.000 | 68481 / 43079 |
| gl combinedBurst:50000 | 12.493/77.933 | 14.365/75.994 | 9.904/77.881 | 9.966/68.530 | 0.055/0.000 | 0.055/0.000 | 46685 / 29225 |
| gpu studio:50000 | 16.364/75.522 | 15.817/69.204 | 12.588/71.723 | 12.594/65.405 | 0.841/0.004 | 0.835/0.004 | 58466 / 54796 |
| gpu studioWarm:50000 | 14.982/75.518 | 15.006/69.200 | 11.844/71.719 | 11.841/65.401 | 0.044/0.000 | 0.035/0.000 | 48559 / 49545 |
| gpu model:50000 | 14.598/76.256 | 14.136/69.905 | 9.531/71.695 | 9.535/65.345 | -0.309/-0.584 | -0.324/-0.584 | 68860 / 44971 |
| gl studio:50000 | 15.073/75.453 | 15.047/65.446 | 12.394/71.721 | 12.394/65.400 | 0.659/0.003 | 0.650/0.000 | 60056 / 56097 |
| gl studioWarm:50000 | 14.276/75.450 | 14.270/65.443 | 11.825/71.718 | 11.828/65.400 | 0.039/0.000 | 0.034/0.000 | 56433 / 53492 |
| gl model:50000 | 14.201/76.081 | 17.400/69.807 | 10.017/72.278 | 10.018/65.928 | 0.176/-0.000 | 0.158/0.000 | 58671 / 47898 |
| gpu world:524288 | 0.523/3.776 | 0.520/3.776 | 0.289/0.089 | 0.283/0.089 | 0.254/0.001 | 0.249/0.001 | 6233 / 5575 |
| gpu voxel:262144 | 0.818/7.542 | 0.821/7.542 | 0.155/0.108 | 0.148/0.108 | 0.130/0.000 | 0.123/0.000 | 3934 / 3936 |
| gpu sparse:50000 | 20.063/73.289 | 20.254/70.084 | 16.027/69.601 | 15.973/66.396 | 0.537/0.001 | 0.515/0.001 | 8198 / 9853 |
| gpu worker:50000 | 13.045/76.255 | 11.916/69.905 | 8.256/72.376 | 8.282/66.025 | 0.010/0.097 | 0.022/0.097 | 66553 / 51823 |
| gl world:524288 | 0.494/3.826 | 0.545/3.827 | 0.216/0.090 | 0.225/0.089 | 0.198/0.001 | 0.189/0.000 | 4591 / 5579 |
| gl voxel:262144 | 0.447/7.591 | 0.434/7.594 | 0.179/0.108 | 0.177/0.108 | 0.124/0.000 | 0.134/0.000 | 5577 / 6557 |
| gl sparse:50000 | 22.477/73.282 | 23.201/70.074 | 15.921/69.595 | 15.898/66.387 | 0.466/0.003 | 0.431/0.000 | 8245 / 13444 |
| gl worker:50000 | 12.586/76.157 | 11.983/69.807 | 8.324/72.278 | 8.356/65.928 | 0.085/-0.000 | 0.095/0.000 | 60710 / 49211 |

#### Desktop memory against draft

| Case | Peak before | Peak after | Live before | Live after | Closed before | Closed after | Allocated B/frame before / after |
|---|---:|---:|---:|---:|---:|---:|---:|
| gpu particles:50000 | 2.595/9.602 | 4.791/9.796 | 1.793/5.915 | 1.778/6.110 | 0.354/0.001 | 0.349/0.002 | 10505 / 12042 |
| gpu burst:50000 | 3.106/6.200 | 3.057/6.200 | 1.476/2.514 | 1.479/2.514 | 0.016/0.000 | 0.017/0.000 | 7428 / 8709 |
| gpu combined:50000 | 15.118/79.600 | 15.739/79.798 | 10.481/72.029 | 10.079/71.543 | 0.620/0.097 | 0.218/-0.583 | 65934 / 50494 |
| gpu combinedBurst:50000 | 14.138/75.962 | 11.967/75.947 | 9.908/68.532 | 9.929/68.532 | 0.042/0.000 | 0.044/0.000 | 49882 / 31549 |
| gl particles:50000 | 2.396/9.600 | 2.332/9.794 | 1.705/5.914 | 1.688/6.108 | 0.262/0.000 | 0.253/0.000 | 12297 / 12551 |
| gl burst:50000 | 2.083/6.200 | 1.862/2.514 | 1.478/2.514 | 1.480/2.514 | 0.018/0.000 | 0.018/0.000 | 8965 / 7434 |
| gl combined:50000 | 17.680/79.408 | 14.669/79.674 | 10.500/71.931 | 10.502/72.125 | 0.647/0.000 | 0.642/0.000 | 66589 / 48709 |
| gl combinedBurst:50000 | 14.171/75.960 | 13.866/75.988 | 9.942/68.530 | 9.962/68.530 | 0.053/0.000 | 0.055/0.000 | 48393 / 29237 |
| gpu studio:50000 | 15.822/69.204 | 15.818/69.204 | 12.593/65.405 | 12.588/65.405 | 0.838/0.004 | 0.834/0.004 | 55452 / 59405 |
| gpu studioWarm:50000 | 14.998/69.200 | 14.799/69.200 | 11.836/65.401 | 11.834/65.401 | 0.035/0.000 | 0.035/0.000 | 50210 / 55469 |
| gpu model:50000 | 14.665/69.905 | 14.157/69.905 | 9.547/65.345 | 9.538/65.345 | -0.312/-0.584 | -0.324/-0.584 | 62247 / 43979 |
| gl studio:50000 | 15.054/65.446 | 15.047/65.446 | 12.406/65.400 | 12.394/65.400 | 0.654/0.000 | 0.650/0.000 | 55447 / 58405 |
| gl studioWarm:50000 | 14.079/65.443 | 14.206/65.445 | 11.817/65.400 | 11.817/65.400 | 0.034/0.000 | 0.034/0.000 | 52808 / 52496 |
| gl model:50000 | 17.868/69.790 | 17.892/69.807 | 10.028/65.928 | 10.019/65.928 | 0.170/0.000 | 0.159/0.000 | 56922 / 45274 |
| gpu world:524288 | 0.524/3.776 | 0.525/3.776 | 0.289/0.089 | 0.283/0.089 | 0.253/0.001 | 0.249/0.001 | 6229 / 5246 |
| gpu voxel:262144 | 0.821/7.542 | 0.821/7.542 | 0.148/0.108 | 0.148/0.108 | 0.123/0.000 | 0.123/0.000 | 4591 / 5246 |
| gpu sparse:50000 | 20.263/70.084 | 20.262/70.084 | 15.974/66.396 | 15.973/66.396 | 0.126/-0.679 | 0.515/0.001 | 11476 / 12786 |
| gpu worker:50000 | 12.428/69.905 | 11.922/69.905 | 8.291/66.025 | 7.901/65.345 | 0.033/0.097 | -0.367/-0.584 | 67013 / 51155 |
| gl world:524288 | 0.495/3.824 | 0.534/3.827 | 0.217/0.089 | 0.226/0.089 | 0.186/0.000 | 0.191/0.000 | 3935 / 6232 |
| gl voxel:262144 | 0.436/7.591 | 0.434/7.594 | 0.163/0.108 | 0.176/0.108 | 0.124/0.000 | 0.133/0.000 | 4918 / 4264 |
| gl sparse:50000 | 23.064/70.074 | 23.105/70.074 | 15.902/66.387 | 15.890/66.387 | 0.443/0.000 | 0.431/0.000 | 13442 / 9508 |
| gl worker:50000 | 12.581/69.807 | 12.073/69.807 | 8.366/65.928 | 8.352/65.928 | 0.115/0.000 | 0.095/0.000 | 62905 / 56742 |

### Complete emitter probe

Three fresh process groups alternated order across the three builds. The probe selected each build's production sort, including on main. Counts and SHA-256 digests of the final interleaved records matched for all nine workloads. Each cell reports the median of per-run median / maximum block times in ms per synchronous frame. This includes simulation, sorting and writing, excluding the GPU. Small differences are noisy. At 5,000 the new camera jump and churn medians trail the second draft despite beating main.

| Count and motion | Main | Second draft | Third pass |
|---|---:|---:|---:|
| 16 coherent | 0.0029/0.0039 | 0.0033/0.0054 | 0.0028/0.0038 |
| 16 camera-jump | 0.0027/0.0039 | 0.0028/0.0032 | 0.0028/0.0034 |
| 16 churn | 0.0042/0.0093 | 0.0034/0.0076 | 0.0037/0.0097 |
| 1000 coherent | 0.0734/0.0986 | 0.0703/0.1206 | 0.0706/0.0971 |
| 1000 camera-jump | 0.0867/0.1188 | 0.0822/0.1100 | 0.0662/0.0920 |
| 1000 churn | 0.1026/0.1397 | 0.0834/0.1270 | 0.0841/0.1010 |
| 5000 coherent | 0.3895/0.5266 | 0.3371/0.4655 | 0.3338/0.4741 |
| 5000 camera-jump | 0.3909/0.5411 | 0.3423/0.4652 | 0.3634/0.4663 |
| 5000 churn | 0.4189/0.5381 | 0.3655/0.4967 | 0.3840/0.5278 |

### Verification and limits

Nine affected suites covered 6,960 passing tests and five skips across Pyrosome, the particle renderer, model viewer, scene, model and particle editors, Actions, the site and IDE. The full IDE run had one failure at the old exact index-buffer length assertion. After checking both ends of each template and the exact combined length, all 12 terrain tests passed in a focused rerun. The other IDE files were not run again. All nine type checks passed, as did builds for Pyrosome, model viewer, Actions, site and IDE. Workspace lint and formatting passed. The inline SIMD binary reproduced byte for byte from the checked-in Rust source.

Both backends and forced GL fallback passed the multi-consumer checks with AA off and on, including lagged revisions, paint, undo and writable UV expansion. The two AA settings covered 20 recovery cases across Studio, models, sparse motion and both particle producers. The site hero matched main byte for byte in all 29,583,360 decoded RGBA bytes. No hosted workflows ran.

These headless traces use a 60 Hz surface and the browser's CPU throttle. They establish neither 120 Hz presentation nor end-to-end input-to-visible latency. There was no physical phone, Bedrock ground-truth capture, complete interactive IDE session, power or driver-residency trace. The sampled frame allocations are nonzero. The synthetic terrain has unusually many uniform strips. Irregular real meshes, different browsers and diagonal perspective views need separate coverage.

For reproduction, follow the paired commands below with fresh exports of the two references. Copy the candidate browser entry and browser fixture directory into each reference to run identical workloads. In the candidate benchmark export only, import `deviceLiterals` from `../../pyrosome/deviceLiterals.mjs` in the Pegea Chromium helper and pass `plugins: [deviceLiterals]` in the page build options. The normal helper skips host build plugins. Use `RAW=1`, `FRAMES=32` and both `RATE=1` and `RATE=6` for `CASES="particles:50000 burst:50000 combined:50000 combinedBurst:50000"`. At rate 1 use 25 frames each for `studio:50000 studioWarm:50000 model:50000` and for `world:524288 voxel:262144 sparse:50000 worker:50000`. The producer storage guard also checks the actual view backing sizes on combined workloads.

## Second pass on #114

Compare merged main (`bbc8e7c`), the first draft (`37df38f`) and the follow-up. The earlier section below is historical. The measurements here ran under a shared exclusive benchmark lock. Do not combine them with earlier overlapping measurements from other projects.

### What changed

- The compiler now proves finite f32 positions for complete axis boxes while it knows the extrema. That removes a scan over 7.2 million position and normal components on the first edit of 50,000 cubes. An overflow or unsupported shape still takes the validated path. A sparse cube edit copies its contiguous quad run and records a dirty range for each changed column.
- The arena scans distances in active order. Insertion repair keeps the distance and active index of the last sorted particle. Inserting a particle earlier in the order leaves that tail unchanged. This avoids rereading an adjacent particle for every ordered pair. Tie order, the shift budget and the nonfinite fallback remain. The UV compiler stores one program or folded value per lane and proves flipbook geometry invariance once. The emitter and runtime use native private fields except for the ordering hook used by the manual reference probe. Consumers must use the runtime objects themselves and their public API. Reflecting private state or invoking methods through an unbranded proxy will no longer work.
- Uniform emitters can feed the draw directly. A rotation, size, tint and UV rectangle occupy 14 floats once per batch. Only sorted XYZ follows. The emitter verifies rotation, size and color across active slots when UVs are constant and there are at least 32 particles. Other cases still evaluate the full stream. General colors, rotations, signed sizes, UVs and Molang assignments retain their semantics. Reading the mutable `.data` array materializes 17 floats per particle and keeps the emitter in that layout for the rest of that batch's life. Changing layout can retain both buffers. Camera fitting, Actions and agent captures now read bounds from either layout. One projected rectangle suffices for all centres in a uniform stream.
- Both WebGPU pipeline setup and WGSL interfaces share the resource order, varying locations, vertex entry and fragment signature. GL still compiles its own programs. Box UV projection uses opposite corners because the basis is a signed axis permutation.

### Distribution and shipping builds

Independent default-gzip totals for Pyrosome and scene are 45,096 → 45,034 → **44,599** bytes (100,661 raw on the last build). This misses 32,000 by 12,599. Pyrosome alone is 36,480 bytes. The historical grouped result is 39,926. The independent guard now requires less than 44,625. Scene accounts for 8,119, WebGPU world 3,385, WebGPU entity 3,095, material 3,092, GL world 3,080 and GL entity 2,758. The shared program chunk grew to 2,256. All entry points and fallback chunks count.

The complete Actions script is 1,311,883 → 1,311,305 → 1,298,495 bytes raw and 393,429 → 394,273 → 393,328 bytes with default gzip. The first draft's 844-byte loss is recovered. In the IDE the largest changes against main include +986 gzip bytes in the shared program chunk, −807 in GL world, −482 in a shared source chunk, −376 in block icons and −353 in the geometry worker. All lazy JavaScript counts, without changing production grouping. Each build used the same 72,492-byte release Molang compiler.

The 242 release IDE JS files together use 8,187,800 → 8,181,150 → 8,166,470 bytes raw or 2,711,500 → 2,711,180 → 2,709,849 bytes individually gzipped at level 9. The four WASM files were unchanged at 71,236,608 raw and 16,421,097 gzip bytes. JS saves 1,651 bytes against main and 1,331 against the first draft. This misses the requested 30 kB reduction. The last sort change consumed 68 gzip bytes in the IDE and 40 in Actions.

### Paired full frames

Each comparison ran three alternating pairs plus three baseline/baseline control pairs in fresh browsers. The first 6× main group timed out on a control. The display changed power state during that group and during one warm Studio repeat. Both groups were rerun in full and the affected runs were excluded. A desktop group also restarted after a browser timeout. The same browser harness and generated assets ran on each side. Each case measures 25 frames after warm-up. CPU and GPU cells show the median across runs of each run's median, p95 and maximum in milliseconds. Noise is the largest absolute difference in control p95. Open includes the first submission. The second Studio case reopens in the same page. GPU uses WebGPU pass timestamps or GL elapsed queries. GL adds two context timings for combined, including potential driver waits. Checks include exact initial and final hashes. A pass does not imply the interaction targets.

The original particles and combined cases write mutable 17-float records. Additional burst and combinedBurst cases use the same positions, animation, colors, sorting, texture and draws. These producers know all 14 fixed values up front. On prior versions they write the same values through the old layout. Results for that direct writer exclude the emitter's uniformity proof and Molang simulation. Separate runtime probes below exercise those costs. Both particle representations must stay under the existing upload and sort limits.

### Compared with merged main

Desktop

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu studio:50000 | 60.805 / 59.875 | 0.96/1.35/1.385 | 1.07/1.5/1.65 | 0.35 | 3.277/3.473/3.473 | 2.884/2.949/2.949 | 0.197 | pass |
| gpu studioWarm:50000 | 59.755 / 51.84 | 1.095/1.39/1.425 | 1.02/1.43/1.65 | 0.12 | 3.211/3.408/3.473 | 2.818/2.884/2.949 | 0.131 | pass |
| gpu model:50000 | 64.82 / 55.06 | 1.08/1.62/1.855 | 0.775/1.175/1.285 | 0.29 | 1.835/2.228/2.228 | 1.638/1.638/1.704 | 0.196 | pass |
| gl studio:50000 | 58.445 / 52.155 | 0.675/0.905/0.96 | 0.57/0.805/0.83 | 0.47 | 2.907/3.103/3.107 | 2.536/2.586/2.625 | 0.318 | pass |
| gl studioWarm:50000 | 65.83 / 53.775 | 0.64/0.97/1.14 | 0.55/1.025/1.03 | 0.68 | 2.723/3.012/3.097 | 2.526/2.589/2.619 | 0.619 | pass |
| gl model:50000 | 68.885 / 51.085 | 1.245/1.655/1.7 | 0.97/1.165/1.24 | 0.29 | 3.042/3.203/3.285 | 2.556/2.61/2.625 | 0.148 | pass |

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 16.93 / 20.24 | 3.545/4.19/4.395 | 2.89/3.405/3.46 | 2.37 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gpu burst:50000 | 13.185 / 8.285 | 3.8/4.235/4.24 | 1.995/3.055/3.435 | 2.7 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gpu combined:50000 | 75.3 / 75.2 | 4.525/5.175/5.465 | 3.74/4.345/4.525 | 3.385 | 5.112/5.308/5.439 | 4.915/5.046/5.112 | 0.524 | pass |
| gpu combinedBurst:50000 | 56.595 / 46.98 | 4.53/5.055/5.39 | 2.995/3.395/3.755 | 3.215 | 5.046/5.374/6.357 | 4.915/5.046/5.112 | 1.442 | pass |
| gl particles:50000 | 14.435 / 16.975 | 2.67/3.11/3.185 | 2.445/2.76/2.87 | 0.335 | 0.696/0.919/0.964 | 0.733/0.769/0.778 | 0.053 | pass |
| gl burst:50000 | 12.41 / 12.51 | 2.28/3.71/3.755 | 1.895/2.365/2.435 | 0.715 | 0.68/0.893/0.936 | 0.704/0.749/0.758 | 0.199 | pass |
| gl combined:50000 | 80.605 / 75.125 | 3.035/3.765/3.93 | 3.18/3.725/3.725 | 0.615 | 8.356/13.439/14.195 | 10.555/12.95/13.795 | 1.171 | pass |
| gl combinedBurst:50000 | 67.75 / 55.38 | 1.73/3.66/3.84 | 2.575/2.935/2.955 | 1.375 | 8.352/13.012/13.05 | 10.861/14.027/14.775 | 0.759 | pass |

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu world:524288 | 8.905 / 8.625 | 0.29/0.43/0.45 | 0.295/0.355/0.365 | 0.07 | 5.374/5.505/5.636 | 5.374/5.439/5.702 | 0.066 | pass |
| gpu voxel:262144 | 6.995 / 6.845 | 0.235/0.315/0.34 | 0.255/0.335/0.34 | 0.015 | 2.228/2.294/2.294 | 2.228/2.294/2.294 | 0.065 | pass |
| gpu sparse:50000 | 72.57 / 69.345 | 0.19/0.32/0.36 | 0.205/0.39/0.48 | 0.23 | 1.966/2.163/2.294 | 1.638/1.638/1.704 | 0.459 | pass |
| gpu worker:50000 | 53.87 / 48.395 | 1.445/1.785/1.84 | 1.33/1.72/1.72 | 0.205 | 2.097/2.163/2.228 | 1.638/1.704/1.704 | 0.066 | pass |
| gl world:524288 | 13.63 / 12.6 | 0.405/0.465/0.485 | 0.4/0.5/0.51 | 0.24 | 5.905/5.976/6.007 | 5.859/5.989/5.992 | 0.043 | pass |
| gl voxel:262144 | 15.07 / 13.775 | 0.27/0.325/0.35 | 0.27/0.355/0.425 | 0.055 | 2.191/2.211/2.216 | 2.159/2.176/2.189 | 0.022 | pass |
| gl sparse:50000 | 71.325 / 64.79 | 0.195/0.29/0.31 | 0.205/0.35/0.355 | 0.13 | 2.818/2.909/2.975 | 2.361/2.41/2.737 | 0.056 | pass |
| gl worker:50000 | 57.625 / 53.78 | 1.31/1.68/1.82 | 1.38/1.615/1.66 | 0.335 | 3.029/3.104/3.121 | 2.603/2.636/2.648 | 0.033 | pass |

6× CPU slowdown

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 64.305 / 68.12 | 7.785/8.26/8.82 | 5.5/5.845/6.255 | 1.455 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | blend sort |
| gpu burst:50000 | 47.005 / 25.255 | 7.625/8.05/8.125 | 4.025/4.355/4.67 | 0.505 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gpu combined:50000 | 287.675 / 249.355 | 8.88/9.425/9.995 | 6.505/7.06/7.24 | 1.66 | 4.719/4.784/4.85 | 4.719/4.784/4.85 | 0.066 | controller evaluation |
| gpu combinedBurst:50000 | 239.515 / 193.07 | 8.92/9.945/9.945 | 4.845/5.33/5.535 | 1.23 | 4.719/4.85/4.85 | 4.719/4.784/4.784 | 0.131 | pass |
| gl particles:50000 | 48.235 / 57.23 | 4.09/4.445/4.645 | 4.635/5.235/5.345 | 0.65 | 0.645/0.658/0.663 | 0.645/0.661/0.666 | 0.008 | cpu |
| gl burst:50000 | 39.16 / 30.78 | 3.82/4.385/4.505 | 3.155/3.68/3.845 | 0.26 | 0.647/0.661/0.665 | 0.645/0.66/0.667 | 0.004 | pass |
| gl combined:50000 | 272.355 / 253.18 | 4.99/5.72/5.85 | 5.84/6.27/6.5 | 0.415 | 8.16/12.484/12.826 | 10.582/14.463/14.51 | 1.151 | gpu |
| gl combinedBurst:50000 | 253.555 / 203.13 | 4.92/5.605/5.925 | 4.05/4.655/4.87 | 1.12 | 9.604/12.901/13.017 | 10.079/12.154/12.99 | 1.003 | pass |

### Compared with the first draft

Desktop

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu studio:50000 | 58.74 / 56.9 | 1.085/1.47/1.515 | 1.285/1.7/1.765 | 0.11 | 2.884/2.949/2.949 | 2.884/2.949/3.015 | 0 | pass |
| gpu studioWarm:50000 | 55.885 / 53.14 | 1.045/1.33/1.405 | 1.535/1.82/1.935 | 0.37 | 2.818/2.884/2.949 | 2.884/2.949/3.015 | 0.066 | cpu |
| gpu model:50000 | 43.185 / 55.18 | 1.36/2.065/2.065 | 1.03/2.18/2.285 | 0.345 | 1.638/1.704/1.769 | 1.638/1.704/1.704 | 0.066 | pass |
| gl studio:50000 | 59.255 / 53.155 | 1.08/1.29/1.36 | 1.03/1.435/1.545 | 0.485 | 2.554/2.598/2.599 | 2.559/2.619/2.622 | 0.056 | pass |
| gl studioWarm:50000 | 53.82 / 51.045 | 1.06/1.37/1.405 | 1.21/1.475/1.62 | 0.3 | 2.563/2.598/2.604 | 2.554/2.622/2.625 | 0.032 | pass |
| gl model:50000 | 57.7 / 56.775 | 1.255/1.485/1.535 | 1.17/1.625/1.715 | 0.31 | 2.563/2.606/2.613 | 2.569/2.616/2.628 | 0.046 | pass |

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 19.775 / 20.36 | 2.93/4.665/5.145 | 3.295/4.58/5.645 | 1.73 | 0.59/0.655/0.655 | 0.655/0.655/0.655 | 0 | pass |
| gpu burst:50000 | 12.17 / 7.5 | 4.18/5.535/6.34 | 3.59/5.425/5.54 | 4.055 | 0.655/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gpu combined:50000 | 67.2 / 55.56 | 4.575/5.07/5.295 | 4.59/5.24/5.25 | 2.335 | 4.85/5.046/5.112 | 4.915/5.112/5.243 | 0.066 | pass |
| gpu combinedBurst:50000 | 53.815 / 46.285 | 4.52/5.055/5.185 | 4.345/4.685/4.8 | 3.61 | 4.915/5.112/5.177 | 4.915/5.046/5.177 | 0.328 | pass |
| gl particles:50000 | 15.82 / 15.815 | 3.28/6.39/6.685 | 4.175/5.955/6.395 | 5.365 | 0.734/0.763/0.786 | 0.729/0.759/0.767 | 0.091 | pass |
| gl burst:50000 | 17.33 / 11.625 | 4.86/6.215/7.01 | 4.74/5.045/5.09 | 1.605 | 0.729/0.768/0.775 | 0.732/0.75/0.76 | 0.026 | pass |
| gl combined:50000 | 69.22 / 70.69 | 3.72/4.105/4.13 | 3.805/4.235/4.405 | 2.21 | 11.101/12.925/14.702 | 10.91/12.653/14.625 | 1.62 | pass |
| gl combinedBurst:50000 | 61.83 / 52.985 | 3.77/4.335/4.415 | 1.525/4.035/4.07 | 3.09 | 11.122/13.236/14.544 | 10.849/14.022/14.843 | 2.534 | pass |

6× CPU slowdown

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 70.42 / 69.115 | 6.07/6.98/7.085 | 5.495/5.91/6.04 | 0.78 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gpu burst:50000 | 45.56 / 25.62 | 6.225/7.065/7.095 | 4.08/4.58/5.305 | 0.47 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | blend sort |
| gpu combined:50000 | 274.755 / 249.095 | 7.095/7.615/7.655 | 6.605/6.99/7.25 | 0.32 | 4.719/4.784/4.784 | 4.719/4.784/4.784 | 0 | pass |
| gpu combinedBurst:50000 | 224.57 / 189.665 | 7.04/7.725/7.84 | 4.86/5.51/5.525 | 1 | 4.719/4.784/4.784 | 4.719/4.784/4.784 | 0 | pass |
| gl particles:50000 | 57.785 / 56.45 | 5.555/5.87/5.955 | 4.775/5.12/5.34 | 0.63 | 0.644/0.658/0.659 | 0.643/0.658/0.663 | 0.004 | blend sort |
| gl burst:50000 | 45.52 / 29.37 | 5.465/5.79/6.1 | 3.465/3.83/3.865 | 0.425 | 0.646/0.662/0.663 | 0.644/0.658/0.664 | 0.003 | blend sort |
| gl combined:50000 | 273.035 / 250.835 | 6.43/7.225/8.245 | 5.765/6.71/6.72 | 0.81 | 10.426/12.231/12.938 | 10.432/13.041/14.533 | 2.371 | pass |
| gl combinedBurst:50000 | 239.2 / 204.765 | 6.46/7.065/7.285 | 4.185/4.66/4.7 | 0.805 | 10.522/14.448/14.506 | 10.307/13.009/14.465 | 1.633 | pass |

### Editor and particle costs

On the first Studio edit, the medians on main and the follow-up were 7.345 → 1.835 ms for WebGPU and 7.090 → 1.985 ms for GL. The largest control spreads were 2.010 and 0.195 ms. Warm edits were 6.895 → 1.190 and 7.220 → 1.175. The three-pass model's first edits were 11.450 → 1.835 and 10.265 → 1.750 ms. These are CPU edit timings within the initial frame. They exclude presentation and do not establish end-to-end input latency. We now check the initial Studio edit against 4 ms and live direct burst backing storage against 3 MB, in addition to the prior storage, upload and sort checks.

Before retaining the sorted tail, on a throttled browser the mutable GL stream's particle submission p95 rose from 1.350 to 2.425 ms. The direct burst instead went from 1.185 to 0.030. The direct GL complete-frame changes against main were within the measured control spread. On WebGPU particle submission went from 4.760 to 3.140 for mutable and 4.975 to 1.625 for direct. With 6× slowdown the mutable/direct sort p95 was 3.420/3.295 on WebGPU and 3.165/3.155 on GL. All four estimates exceeded the 3 ms limit. These are individual phase percentiles, which need not add to a frame percentile.

For the actual emitter, run `bench/renderOrder.probe.test.mjs` with `SALP_PARTICLE_PROBE_MODE=candidate` and a unique `SALP_PARTICLE_PROBE_OUTPUT` in each tree. This selects each checkout's production sort. The probe's baseline mode injects an older comparison sort instead. Three fresh pairs alternated main and follow-up. Every final interleaved record digest and count matched. Values below are medians across runs of median and maximum milliseconds per synchronous frame, sampled in 15 blocks of 10 or 40 frames. There is no GPU submission in this probe.

| Particles | Motion | Main median / max | Follow-up median / max |
|---:|---|---:|---:|
| 16 | coherent | 0.0028/0.0035 | 0.0028/0.0034 |
| 16 | camera-jump | 0.0026/0.0029 | 0.0027/0.003 |
| 16 | churn | 0.0027/0.0061 | 0.0028/0.006 |
| 1000 | coherent | 0.0641/0.0717 | 0.057/0.097 |
| 1000 | camera-jump | 0.0751/0.0788 | 0.0671/0.0709 |
| 1000 | churn | 0.0819/0.0924 | 0.074/0.0877 |
| 5000 | coherent | 0.3389/0.3443 | 0.2838/0.2863 |
| 5000 | camera-jump | 0.3478/0.3528 | 0.2957/0.2979 |
| 5000 | churn | 0.3497/0.3754 | 0.3012/0.3258 |

A focused comparison after retaining the exact tail ran 30 frames per case against main, three pairs with matching controls, at 6× CPU slowdown. The four sort p95 medians were 2.840 and 2.875 ms on WebGPU, 2.970 and 2.890 ms on GL. The individual sort checks all passed in this run. The separate 25-frame groups above include the combined scenes too. The mutable GL CPU failure persists despite the sort improvement.

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu particles:50000 | 64.355 / 68.275 | 7.745/8.44/8.71 | 5.42/5.935/6 | 0.98 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gpu burst:50000 | 47.505 / 25.81 | 7.71/8.19/8.29 | 3.99/4.395/4.515 | 0.63 | 0.59/0.655/0.655 | 0.59/0.655/0.655 | 0 | pass |
| gl particles:50000 | 51.43 / 55.49 | 3.875/4.395/4.575 | 4.515/5.195/5.72 | 0.195 | 0.644/0.66/0.666 | 0.644/0.656/0.664 | 0.006 | cpu |
| gl burst:50000 | 39.92 / 28.44 | 4.07/4.415/4.445 | 3.14/3.565/3.645 | 0.49 | 0.643/0.666/0.666 | 0.642/0.659/0.667 | 0.009 | pass |

Across the 25-frame runs the sort guard was less consistent. Against the first draft, median sort p95 for mutable/direct was 3.440/3.505 → 2.865/3.090 ms on WebGPU and 3.480/3.555 → 3.040/3.075 on GL. The guard checks every run. Only mutable WebGPU stayed below 3 ms throughout. At 6× the GL direct producer improved full-frame CPU p95 from 5.790 to 3.830 ms against the draft, and from 7.065 to 4.660 combined. For the untracked mutable stream, GL improved over the draft but still paid for validation versus main.


Against main the final 25-frame throttled sort p95 medians were 3.085 → 2.990 and 3.295 → 2.950 for WebGPU mutable and direct. On GL they were 3.435 → 2.900 and 3.610 → 2.520. WebGPU mutable saw an individual run exceed the budget. The GL mutable submission p95 rose from 1.390 to 2.435 ms. Direct submission instead went from 1.030 to 1.005. Direct GL particle CPU improved beyond the control spread (4.385 → 3.680 ms with 0.260 ms noise), while combined CPU was within the control spread. The mutable GL CPU particle and combined GPU comparisons failed. One WebGPU combined run exceeded the 0.5 ms controller guard with 0.520 ms. No thresholds were raised.

### Combined GL follow-up

Before the last sort change, with the original stream the desktop GL combined GPU p95 rose from 13.628 to 14.592 ms with 0.509 ms control spread. The GL-only repeat below used 36 frames per case and three new pairs against main. Combined again moved in the wrong direction, by 1.379 ms against 0.802 ms control spread. The comparison guard requires every pair to regress and did not trip. The direct stream's difference changed sign in the repeat. Neither case reached 6 ms. In the first desktop comparison the separate entity and terrain p95 values for the original stream were 7.340 → 7.102 and 7.670 → 7.496 ms. Those percentiles occur on different frames. Elapsed queries span the two contexts and can include waiting for commands. No timer was moved to exclude this work.

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gl combined:50000 | 69.85 / 63.93 | 3.165/3.77/3.795 | 3.435/3.88/3.965 | 0.29 | 8.585/13.138/13.195 | 10.837/14.517/15.037 | 0.802 | pass |
| gl combinedBurst:50000 | 56.86 / 47.295 | 3.24/3.77/3.95 | 3.44/3.95/4.29 | 0.215 | 8.853/13.495/13.785 | 10.588/13.146/14.607 | 1.05 | pass |
| gl particles:50000 | 12.195 / 15.24 | 4.76/5.265/5.88 | 5.195/6.305/6.5 | 0.595 | 0.898/0.966/0.984 | 0.731/0.746/0.752 | 0.054 | pass |
| gl burst:50000 | 15.01 / 11.71 | 5.125/5.99/6.1 | 4.765/5.655/5.675 | 0.74 | 0.897/0.96/0.966 | 0.734/0.765/0.775 | 0.018 | pass |


With the final sort change the 25-frame desktop comparison recorded 13.439 → 12.950 ms on GL for mutable and 13.012 → 14.027 ms for direct. WebGPU recorded 5.308 → 5.046 and 5.374 → 5.046. The mixed signs and control spreads do not establish an overall combined GPU improvement. The original GL workload still needs more than twice the GPU target. Standalone 524,288-quad streaming recorded 5.989 ms GL and 5.439 ms WebGPU p95. The model alone recorded 2.610 and 1.638 ms. These are separate workloads with different view counts, not a decomposition of the combined frame.

### Warm Studio repeat against the first draft

The first comparison with the draft failed the warm WebGPU CPU guard (1.330 → 1.820 ms, 0.370 ms control spread). A fresh 36-frame, three-pair WebGPU comparison did not reproduce it. This is noisy and does not establish a steady-state CPU gain. The initial edit in the first draft comparison went from 5.000 to 1.835 ms on WebGPU and 6.065 to 2.930 ms on GL. Warm first edits went from 4.515 to 1.185 ms on both.

| Case | Open before / after | CPU before | CPU after | Noise | GPU before | GPU after | Noise | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| gpu studio:50000 | 57.91 / 57.015 | 1.21/1.53/1.55 | 1.175/1.535/1.57 | 0.105 | 2.884/2.949/2.949 | 2.884/2.949/2.949 | 0.066 | pass |
| gpu studioWarm:50000 | 55.015 / 51.765 | 1.24/1.75/1.765 | 1.185/1.405/1.63 | 1.275 | 2.884/2.949/2.949 | 2.884/2.949/2.949 | 0.131 | pass |
| gpu model:50000 | 57.92 / 44.635 | 0.89/1.215/1.3 | 0.77/1.29/1.36 | 0.735 | 1.638/1.704/1.769 | 1.638/1.704/1.769 | 0 | pass |

### Memory during desktop comparisons with main

Each pair is JS heap / backing storage above the pre-case reading in decimal MB. Peak is the largest sample for each counter, live and closed follow forced GC. Negative deltas can occur when the browser releases earlier allocations. Allocation samples are bytes per frame including the harness. They are estimates. Neither JS heap nor backing storage measures driver memory. The 50,000-cube Studio test counts 6,449,144 bytes of geometry and pose storage against 48,049,000 on main. The three-pass model uses 6,513,928. The 32-way bounds index adds 77,520 bytes instead of 3,195,728. For four 12,500-particle batches the compact stream writes 600,480 bytes on WebGPU and 600,224 on GL, previously 1,800,384 and 3,400,000.

| Case | Peak before | Peak after | Live before | Live after | Closed before | Closed after | Alloc before | Alloc after |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| gpu studio:50000 | 15.846/75.522 | 15.84/69.204 | 12.588/71.723 | 12.592/65.405 | 0.841/0.004 | 0.837/0.004 | 57825 | 55757 |
| gpu studioWarm:50000 | 15.02/75.518 | 14.897/69.2 | 11.838/71.719 | 11.834/65.401 | 0.043/0.0 | 0.035/0.0 | 49541 | 50851 |
| gpu model:50000 | 14.966/76.256 | 14.652/69.905 | 9.531/71.695 | 9.547/65.345 | -0.309/-0.584 | -0.313/-0.584 | 62443 | 63299 |
| gl studio:50000 | 15.069/75.453 | 15.049/65.446 | 12.394/71.721 | 12.396/65.4 | 0.659/0.003 | 0.654/0.0 | 62016 | 55779 |
| gl studioWarm:50000 | 14.385/75.45 | 14.309/65.445 | 11.819/71.718 | 11.819/65.4 | 0.039/0.0 | 0.034/0.0 | 49876 | 50533 |
| gl model:50000 | 14.136/76.08 | 17.768/69.794 | 10.017/72.278 | 10.029/65.928 | 0.176/-0.0 | 0.17/0.0 | 58732 | 62394 |
| gpu particles:50000 | 2.876/11.002 | 3.312/9.602 | 1.787/7.315 | 1.79/5.915 | 0.331/0.001 | 0.334/0.001 | 13115 | 13444 |
| gpu burst:50000 | 2.848/11.0 | 3.107/6.2 | 1.482/7.314 | 1.479/2.514 | 0.033/0.0 | 0.037/0.0 | 9510 | 8197 |
| gpu combined:50000 | 16.723/87.344 | 14.946/79.593 | 10.459/79.779 | 10.468/72.029 | 0.626/0.097 | 0.23/-0.583 | 68060 | 70385 |
| gpu combinedBurst:50000 | 14.215/87.103 | 13.188/75.948 | 9.909/79.682 | 9.899/68.532 | 0.053/0.0 | 0.039/0.0 | 51524 | 52481 |
| gl particles:50000 | 4.632/9.203 | 2.3/9.6 | 1.693/5.516 | 1.703/5.914 | 0.244/0.003 | 0.244/0.0 | 10821 | 9509 |
| gl burst:50000 | 2.166/9.2 | 2.039/2.514 | 1.472/5.513 | 1.477/2.514 | 0.032/0.0 | 0.035/0.0 | 7870 | 10166 |
| gl combined:50000 | 17.438/85.352 | 15.476/79.451 | 10.468/77.882 | 10.501/71.931 | 0.652/0.001 | 0.646/0.0 | 71644 | 70727 |
| gl combinedBurst:50000 | 14.254/85.302 | 14.401/75.982 | 9.898/77.88 | 9.924/68.53 | 0.041/0.0 | 0.051/0.0 | 46378 | 57085 |
| gpu world:524288 | 0.522/3.776 | 0.528/3.776 | 0.289/0.089 | 0.288/0.089 | 0.253/0.001 | 0.252/0.001 | 6561 | 6245 |
| gpu voxel:262144 | 0.818/7.542 | 0.821/7.542 | 0.155/0.108 | 0.148/0.108 | 0.13/0.0 | 0.123/0.0 | 5903 | 5575 |
| gpu sparse:50000 | 20.07/73.289 | 20.26/70.084 | 15.608/68.921 | 15.586/65.716 | 0.152/-0.679 | 0.126/-0.679 | 8529 | 10167 |
| gpu worker:50000 | 13.067/76.255 | 12.419/69.905 | 8.268/72.376 | 8.282/66.025 | 0.012/0.097 | 0.033/0.097 | 72934 | 68046 |
| gl world:524288 | 0.497/3.826 | 0.496/3.824 | 0.215/0.09 | 0.216/0.089 | 0.187/0.001 | 0.187/0.0 | 5574 | 5574 |
| gl voxel:262144 | 0.447/7.591 | 0.435/7.591 | 0.175/0.108 | 0.164/0.108 | 0.131/0.0 | 0.124/0.0 | 5247 | 5246 |
| gl sparse:50000 | 22.51/73.282 | 23.129/70.074 | 15.923/69.595 | 15.901/66.387 | 0.468/0.003 | 0.443/0.0 | 7542 | 9508 |
| gl worker:50000 | 12.595/76.157 | 12.477/69.807 | 8.328/72.278 | 8.368/65.928 | 0.084/-0.0 | 0.115/0.0 | 72282 | 70289 |

### Experiments not shipped

- Moving GL page data from indexed texture fetches to instance attributes increased voxel GPU p95 from 2.181 to 2.737 ms against 0.033 ms noise. World went from 5.995 to 6.556 ms. This was a three-pair comparison with the first draft.
- Replacing shader array lookups with selects and bypassing multi-draw for a single range gave model GPU p95 2.626 → 2.624 ms, world 5.961 → 5.971 and combined 12.581 → 11.810 with 0.999 ms combined noise. Three Voxel Studio checks require the multi-draw contract. The trial was removed. Discarding GL depth at the end of the frame did not show a consistent benefit before the trial stopped on an ephemeral-port error. No result from that incomplete comparison is used.
- In an exploratory Node loop with 12,500 moving particles, linked distance buckets cost roughly 0.24–0.31 ms versus 0.11 ms for the existing radix sort. One large histogram cost 0.13–0.14 ms. Fusing repair into the scatter cost 0.133–0.139 ms against 0.111 for the active-order scan. Packing a key into the top byte of the index would have capped the index range. Copying constant attributes into locals before scanning the mutable stream still lost the 6× GL particle comparison (5.315 → 6.100 ms). None replaced the full comparator or relaxed a guard.

### Reproduce

Use the paired command below with matching copies of `bench/browser.mjs` and `bench/browser/*` in each archive. Set `RAW=1 FRAMES=25`. Run each group separately on both devices.

- `CASES='studio:50000 studioWarm:50000 model:50000'`
- `CASES='particles:50000 burst:50000 combined:50000 combinedBurst:50000'`, once normally and once with `RATE=6`
- `CASES='world:524288 voxel:262144 sparse:50000 worker:50000'`

### Validation and gaps

All nine affected owners passed type checks and tests (6,954 passed, five skipped). That covers Pyrosome, scene, model viewer, particle renderer, both editors, Actions, the site and IDE. The IDE suite includes the Voxel Studio multi-draw checks. The manual particle probe ran separately. Release builds succeeded for Pyrosome, model viewer, site, Actions and IDE, reusing the generated release WASM. Workspace lint and formatting passed. No hosted workflows ran.

Headless Chrome passed both devices and forced fallback with AA off and on. No-AA consumer hashes agreed and forced fallback matched GL with both settings. Native AA is checked per device because coverage differs. Twenty recovery checks covered Studio, model, sparse, mutable particle and direct burst cases, on each device with both AA settings. The 3,840 × 1,926 site hero matched main byte for byte after RGBA decoding. The tests exercise skipped revisions, painting and undo. This was not a full interactive IDE session, Bedrock ground-truth comparison or physical phone test. The browser reported a 16.67 ms frame interval. It does not measure input-to-visible latency or prove 120 Hz. Nonzero allocation samples and the throttled performance failures remain open.

The last sort change was followed by the particle renderer suite and type check, 149 IDE particle tests, the production runtime probe, eight repeated AA and loss checks for the two particle paths and the affected release builds. The earlier full IDE suite, site hero and model checks preceded that final sort-only change.

## After the merge of #106

This pass starts at `bbc8e7c`. The largest gain is in device memory. For the 50,000-cube Studio model, mapped or static geometry and pose storage fell from 48,049,000 to 6,449,144 bytes on both devices. A draw needs 128 bytes per eligible cube, a shared 144-byte triangle template per mesh and the pose and visibility columns. Studio uploads 48,356 bytes on an edit frame, down from 48,996. The three-pass fixture uses 6,513,928 bytes on WebGPU and 6,513,922 on GL including the two extra meshes. These are requested payload sizes. Driver copies, textures for paint, targets and pipelines are outside that counter.

- The compiler proves that a mesh uses complete axis-aligned boxes. It emits both UV conventions through one face loop and measures only referenced corners. Sparse edits retain source order through compilation. A 32-way tree reads the compiler's element bounds directly, taking 77,520 bytes of additional storage for 50,000 elements instead of 3,195,728.
- For at least 32 ordered boxes with one full material range, the device selects each position from opposite bind corners, each normal from the face number and UVs from normalized face endpoints. No half floats or procedural UV rounding. The editable CPU positions, face table, indices and texel UVs still exist. Picking reads individual normalized components. Asking for the writable normalized column, splitting materials or losing the box proof expands the column and changes the cached mesh. Undo stays on the expanded path until reconstruction. The vertex shader does more work and WebGPU compiles nine more model variants.
- A billboard batch with the same rotation, UVs, extent and tint sends three floats per instance and fourteen constants. With variable extent or color it sends nine floats and eight constants. A different rotation or UV, or fewer than 32 sprites, uses all seventeen. The emitter still owns a 68-byte record. Four changing blended batches at 50,000 particles write 600,480 bytes on WebGPU and 600,224 on GL, previously 1,800,384 and 3,400,000. GL pays for a staging column and equality checks. WebGPU uses a second vertex binding with zero stride. Exact stable distance ordering remains in place.
- GL now reads integer atlas entries, keeps the packed origin flags and evaluates fade time only for fading fragments. Both backends share shader arithmetic for terrain, ground, entities, sprites and material previews. The small WGSL converter handles scalar and vector declarations only. Binding order is explicit. GL shares the partial-row upload code between streaming and skeleton edits. Context listeners and the distinction between owned and shared canvases remain explicit.

### Bytes

The renderer alone went from 36,966 to 36,915 gzip bytes. With scene it went from 105,801 to 102,135 raw and 45,096 to 45,034 independently compressed. The test now requires less than 45,050. The 32,000 goal is still 13,034 bytes away. The historical grouped result went from 40,320 to 40,325. The largest current independent chunks are scene (8,119), WebGPU world (3,477), material (3,224), WebGPU entity (3,167), GL world (3,081) and GL entity (2,757). GL world saved 648 bytes. Shared program code grew 695 bytes and entity uniforms grew 283. Run the size test for the full breakdown.

### Paired full-frame measurements

On this Mac, a clean archive of main and the candidate used identical browser harness files and assets. Each group alternated order over three pairs, with three more main/main pairs in matching order. Each arm started a fresh headless Chrome. Studio was first, then a second Studio open in the same page, then model. Open includes construction, worker and first submission. It excludes readback. The model animates the bones and edits geometry and paint while moving the camera. Particles include motion, sorting, packing and drawing, excluding general Molang simulation. Combined adds the model, a separate 262,144-quad view and a background revision. GL sums elapsed queries on two contexts, which can include waits. WebGPU sums timestamped render passes. Both compare full initial and final frame hashes.

Times are milliseconds. Triples show median, p95 and maximum within a run, then the median of each statistic over three runs. Noise is the largest absolute p95 difference between paired controls. A pass refers to the repository comparison and structural guards. It does not imply 4 ms CPU or 6 ms GPU. Studio used 30 frames, world and voxel 32, particles and combined 36, remaining desktop fixtures 24. Each had 12 warmup frames.

| Backend and scene    | Open main | Open new |          CPU main |           CPU new | Noise |            GPU main |             GPU new | Noise | Guard |
| -------------------- | --------: | -------: | ----------------: | ----------------: | ----: | ------------------: | ------------------: | ----: | ----- |
| gpu studio:50000     |    70.125 |    65.15 |   1.405/2.1/2.185 |   1.11/1.93/2.125 | 0.185 |   3.277/6.488/6.947 |    2.687/6.16/6.291 |  1.31 | pass  |
| gpu studioWarm:50000 |    64.495 |    61.74 |    1.68/2.36/2.43 |  1.635/2.18/2.285 |  0.13 |   3.146/6.095/6.881 |    3.277/6.619/6.75 | 0.132 | pass  |
| gpu model:50000      |     68.68 |   64.715 |   0.57/1.84/1.955 | 0.465/1.595/1.805 |  0.87 |   2.294/4.456/5.112 |   1.638/3.211/3.801 |  1.77 | pass  |
| gl studio:50000      |    80.535 |    71.28 |   0.82/1.64/1.645 |   1.075/1.5/1.555 | 0.855 |   3.379/5.909/6.598 |    3.201/4.904/6.75 | 1.418 | pass  |
| gl studioWarm:50000  |    71.365 |   62.335 | 1.115/1.745/1.745 |  1.025/1.52/1.645 |  0.79 |    3.75/6.106/6.196 |    3.049/5.972/6.32 | 1.065 | pass  |
| gl model:50000       |    79.855 |       66 | 1.035/2.095/2.235 |   1.515/2.105/2.2 |  0.28 |    3.67/6.614/7.653 |    3.035/5.881/6.36 | 1.426 | pass  |
| gpu sparse:50000     |     48.36 |   49.435 | 0.085/0.135/0.145 | 0.255/0.395/0.435 |  0.19 |   1.573/1.638/1.638 |   1.638/1.638/1.638 | 0.459 | pass  |
| gpu worker:50000     |      47.3 |    55.31 |   0.28/0.38/0.395 | 1.145/1.495/1.545 | 0.915 |   1.638/1.638/1.638 |   1.638/1.704/1.704 | 0.459 | cpu   |
| gpu model:10000      |    14.855 |   22.975 |  0.175/0.245/0.26 |   0.505/0.74/0.77 | 0.435 |   0.393/0.393/0.393 |   0.393/0.459/0.459 | 0.393 | pass  |
| gpu particles:10000  |      3.74 |    4.215 |    0.33/0.54/0.54 |   0.28/0.45/0.495 |  0.98 |   0.131/0.197/0.197 |   0.131/0.197/0.197 |     0 | pass  |
| gl sparse:50000      |     49.86 |   49.295 |   0.205/0.27/0.33 |    0.19/0.29/0.29 |  0.05 |   2.752/2.892/2.916 |   2.359/2.385/2.398 | 0.025 | pass  |
| gl worker:50000      |     53.06 |   55.495 |  1.27/1.525/1.535 |  1.235/1.645/1.69 |  0.11 |   3.017/3.089/3.203 |   2.584/2.624/2.661 | 0.076 | pass  |
| gl model:10000       |    27.135 |   27.585 |   0.55/0.75/0.755 |   0.53/0.63/0.645 | 0.565 |   1.232/1.324/1.328 |   0.883/0.903/0.907 | 0.471 | pass  |
| gl particles:10000   |     9.605 |     9.19 | 0.205/1.205/1.335 |   0.255/0.8/1.395 |  1.12 |   0.192/0.265/0.281 |   0.191/0.254/0.262 | 0.084 | pass  |
| gpu world:524288     |     8.795 |    8.535 |  0.26/0.385/0.415 |  0.095/0.35/0.415 |  0.11 |   5.374/5.505/5.636 |   5.308/5.505/5.505 | 0.197 | pass  |
| gpu voxel:262144     |      7.25 |     6.83 |  0.235/0.335/0.35 |  0.225/0.315/0.34 |  0.12 |   2.228/2.359/2.359 |   2.228/2.359/2.359 | 0.065 | pass  |
| gl world:524288      |      12.9 |   12.275 |   0.37/0.46/0.465 |  0.385/0.465/0.48 | 0.035 |   5.893/5.984/5.998 |   5.892/5.985/6.001 | 0.046 | pass  |
| gl voxel:262144      |    13.985 |   12.615 |   0.26/0.355/0.36 |   0.27/0.35/0.435 |  0.07 |   2.195/2.214/2.236 |   2.163/2.186/2.198 | 0.008 | pass  |
| gpu particles:50000  |    16.785 |    19.75 |   4.38/5.86/5.925 |  3.595/5.115/5.76 | 4.245 |   0.655/0.655/0.655 |   0.655/0.655/0.655 |     0 | pass  |
| gpu combined:50000   |    65.685 |   65.105 |   4.58/5.135/5.24 |  4.535/5.175/5.18 | 0.415 |   5.112/5.374/5.374 |   4.915/5.112/5.177 | 0.197 | pass  |
| gl particles:50000   |    13.185 |    15.63 | 4.835/5.445/6.145 |    4.8/6.355/7.01 |  3.54 |   0.893/0.925/0.957 |   0.733/0.759/0.769 | 0.014 | pass  |
| gl combined:50000    |     73.16 |   68.495 |   3.375/3.78/3.84 |  3.695/4.225/4.25 | 2.365 | 8.695/13.296/13.911 | 10.764/13.341/14.63 | 0.803 | pass  |

At 6× CDP CPU slowdown with 20 measured frames, the same hardware still executes GPU work. This is a CPU stress test. It cannot predict a phone's GPU or display latency.

| Backend and scene   | Open main | Open new |          CPU main |           CPU new | Noise |            GPU main |             GPU new | Noise | Guard          |
| ------------------- | --------: | -------: | ----------------: | ----------------: | ----: | ------------------: | ------------------: | ----: | -------------- |
| gpu studio:50000    |    212.36 |   185.48 |    0.27/1.06/1.65 |   0.16/0.805/1.27 |  0.64 |   2.818/2.818/2.818 |   2.818/2.884/2.884 |     0 | pass           |
| gpu particles:50000 |     43.75 |   43.805 |   7.93/8.515/8.56 |   5.99/6.355/6.41 | 0.815 |    0.59/0.655/0.655 |    0.59/0.655/0.655 | 0.065 | blend sort     |
| gpu combined:50000  |   253.085 |  235.095 |   8.83/9.355/9.53 |   7.13/7.47/7.705 | 1.715 |   4.719/4.784/4.784 |    4.719/4.784/4.85 |     0 | pass           |
| gl studio:50000     |   180.115 |  159.915 | 0.135/0.755/0.885 |   0.155/0.775/1.5 |  0.75 |   2.443/2.462/2.472 |   2.438/2.457/2.468 | 0.007 | pass           |
| gl particles:50000  |     43.35 |   49.165 |   3.895/4.44/5.22 | 5.235/5.645/5.785 | 0.425 |    0.65/0.661/0.674 |   0.646/0.664/0.667 | 0.013 | cpu,blend sort |
| gl combined:50000   |    256.11 |  241.495 |   4.93/5.99/6.115 |    6.25/6.73/6.97 | 0.605 | 9.219/12.495/12.501 | 9.658/13.073/14.641 | 0.948 | cpu            |

### Memory while editing

Each pair is JS heap / backing storage in decimal MB above the pre-open GC baseline. Peak uses independent high-water marks sampled from the end of warmup and every 50 ms during the trace. Live forces GC after sampling with the scene still open. Closed forces GC again after disposal. Negative deltas include collection from previous fixtures. The 8 KiB allocation sampler includes harness and application work. These are main-realm estimates, excluding worker heap, GPU resources and transients entirely inside startup. There is still allocation during steady editing.

| Backend and scene    |     Peak main |      Peak new |     Live main |      Live new |   Closed main |    Closed new | Sampled B/frame main |   New |
| -------------------- | ------------: | ------------: | ------------: | ------------: | ------------: | ------------: | -------------------: | ----: |
| gpu studio:50000     | 16.676/75.529 |  16.015/69.21 | 12.594/71.723 | 12.594/65.405 |   0.855/0.004 |   0.848/0.004 |                58023 | 49761 |
| gpu studioWarm:50000 | 15.179/75.525 | 15.136/69.206 | 11.837/71.719 | 11.844/65.401 |     0.029/0.0 |     0.027/0.0 |                45948 | 45388 |
| gpu model:50000      | 15.108/76.262 | 15.196/69.912 |  9.533/71.695 |  9.549/65.345 | -0.308/-0.584 | -0.313/-0.584 |                65434 | 58057 |
| gl studio:50000      |  15.215/75.46 | 15.247/65.452 | 12.394/71.721 |   12.401/65.4 |    0.67/0.003 |     0.665/0.0 |                53581 | 49759 |
| gl studioWarm:50000  | 14.513/75.457 |  14.395/65.45 | 11.824/71.718 |   11.831/65.4 |     0.026/0.0 |     0.026/0.0 |                44304 | 44292 |
| gl model:50000       | 14.435/76.087 | 17.947/69.794 | 10.016/72.278 | 10.027/65.928 |    0.177/-0.0 |     0.167/0.0 |                57285 | 52150 |
| gpu sparse:50000     | 23.141/73.289 | 23.437/70.084 | 16.119/69.602 | 16.124/66.396 |   0.693/0.001 |   0.691/0.001 |                11633 |  9922 |
| gpu worker:50000     | 12.352/76.254 |  12.23/69.904 |  8.423/72.376 |   8.43/66.025 |    0.15/0.097 |   0.149/0.097 |                69185 | 64410 |
| gpu model:10000      |   3.831/18.88 |   3.943/17.42 |   1.876/15.16 |  1.891/13.707 |      0.07/0.0 |     0.065/0.0 |                49573 | 42608 |
| gpu particles:10000  |     2.14/5.16 |   1.093/1.194 |   0.015/0.793 |   0.402/1.194 |  -0.338/-0.68 |     0.049/0.0 |                 4783 |  6491 |
| gl sparse:50000      | 22.494/73.282 | 22.752/70.074 | 16.027/69.595 | 16.019/66.387 |   0.562/0.003 |     0.551/0.0 |                11272 | 12979 |
| gl worker:50000      | 12.382/76.156 | 12.275/69.806 |  8.455/72.278 |  8.463/65.928 |    0.227/-0.0 |     0.231/0.0 |                71210 | 63417 |
| gl model:10000       |  3.736/18.887 |   3.558/17.43 |  1.867/15.159 |  1.886/13.706 |     0.064/0.0 |     0.062/0.0 |                47468 | 48774 |
| gl particles:10000   |     1.045/4.8 |    1.095/4.88 |   0.392/1.113 |   0.405/1.194 |     0.049/0.0 |     0.052/0.0 |                 4443 |  4440 |
| gpu world:524288     |   0.558/3.776 |   0.563/3.776 |   0.289/0.089 |   0.289/0.089 |   0.263/0.001 |   0.263/0.001 |                 6455 |  6662 |
| gpu voxel:262144     |   0.857/7.542 |   0.861/7.542 |   0.159/0.108 |   0.151/0.108 |     0.121/0.0 |     0.113/0.0 |                 5124 |  4355 |
| gl world:524288      |   0.591/3.826 |   0.593/3.824 |     0.28/0.09 |   0.282/0.089 |   0.262/0.001 |      0.26/0.0 |                 4662 |  4377 |
| gl voxel:262144      |   0.412/3.795 |   0.401/3.795 |   0.179/0.108 |   0.166/0.108 |     0.121/0.0 |     0.113/0.0 |                 5891 |  3842 |
| gpu particles:50000  |   3.32/11.002 |   3.757/9.602 |   1.787/7.315 |   1.788/5.915 |   0.348/0.001 |   0.349/0.001 |                12068 | 12751 |
| gpu combined:50000   | 15.225/87.355 | 18.124/79.608 | 10.469/79.779 | 10.479/72.029 |   0.631/0.097 |   0.622/0.097 |                64201 | 61559 |
| gl particles:50000   |   2.368/5.516 |     2.435/9.6 |   1.692/5.516 |   1.701/5.914 |   0.259/0.003 |     0.257/0.0 |                10475 | 11386 |
| gl combined:50000    | 17.413/85.369 |  14.03/79.427 | 10.475/77.882 | 10.512/71.931 |   0.655/0.001 |     0.645/0.0 |                58963 | 57859 |

### Interpretation and remaining costs

Cold Studio's first edit, including bounds admission, went from 8.100 to 5.440 ms on WebGPU and 8.055 to 6.210 on GL. Warm first edits went from 6.830 to 4.960 and 6.750 to 5.015. These first edits still miss 4 ms. Sparse writes stayed at 784 and 720 bytes. Replacing a terrain page and updating a cell cost 33,072 bytes on both. The 524,288-quad fixture needs 8,388,608 bytes of page payload alone plus origins, atlas, material tables, targets and a shared 49,152-byte GL index buffer. GL and WebGPU terrain GPU p95 stayed within the main/main spread. At 1280 × 720 the 4× world color and depth targets alone nominally take about 29.5 MB at four bytes per sample, excluding resolve, compression and implementation-specific storage.

Both desktop particle runs and both combined scenes exceeded 4 ms CPU p95. The control spread for standalone particle CPU p95 reached 4.245 ms, so the timings do not establish an overall CPU gain. GL submission for particles rose from 0.515 to 1.470 ms while GL GPU time fell from 0.925 to 0.759. The combined GL GPU p95 change of 0.045 ms was smaller than the 0.803 ms control variation. Its entity and terrain p95 were 7.245 and 7.497 ms. These are separate percentiles. On WebGPU those passes took 2.359 and 2.818 ms. GL's previous direct upload avoided staging and the extra equality checks, at the cost of 2.8 MB more traffic each frame. General simulation still needs separate measurement. The warmed display interval was usually 16.67 ms on the 60 Hz headless surface. Physical 120 Hz, end-to-end input latency and zero allocation are unproven.

A trial combining a single histogram with high-divisor GL attributes failed the paired checks. WebGPU particle CPU p95 went from 2.140 to 2.625 ms and GL particle GPU p95 from 0.694 to 0.925. Kept two stable radix passes and constant GL attributes. A separate GL opaque texture proof measured 2.505 to 3.017 ms model GPU p95 and 12.469 to 13.060 combined. Dropped it. One GL combined arm timed out in Chrome. The incomplete group was excluded and the entire paired group repeated.

The WebGPU worker CPU guard failed in the first group (0.380 to 1.495 ms). Main/main p95 varied by up to 0.915 ms and the individual main samples ranged from 0.240 to 1.215. Repeating the complete four-fixture WebGPU group with fresh controls passed all four checks. Worker CPU p95 was 0.400 to 0.395 ms with 0.195 ms control variation. The original measurements remain in the table.

The consumer checks include coalesced paint, skipped edits, mirrored draws, undo, changing coverage and forced expansion in two views. GL and WebGPU agreed without AA. Forced WebGPU failure matched GL with and without AA. Native AA is checked per backend. Sixteen device or context loss cases restored the initial frame. The headless site art generator matched main in all RGBA channels at 3840 × 1926. Full concurrent IDE interaction, real phone input, physical display latency, Bedrock reference images and exhaustive recovery on gallery, item and world surfaces still need validation.

Release IDE JavaScript across all chunks fell from 8,187,800 to 8,181,150 bytes, or 2,711,500 to 2,711,180 at gzip level 9. Node default gzip gave 2,715,782 to 2,715,466. The four WASM assets were unchanged at 71,236,608 raw and 16,421,097 gzip level 9, including the 72,492-byte release compiler. The 30,000-byte JS saving remains open. The standalone demo was rebuilt with the current renderer. The bundled comparison scripts including adapters compressed to 153,948 bytes for Three.js and 40,862 for Pyrosome.

All nine affected type checks and test suites passed, including 5,512 IDE tests. Five tests were skipped across the IDE, model viewer and particle renderer. Production builds passed for the renderer, model viewer, IDE, site and Actions. The IDE used the existing generated workspace and world WASM and the release Molang compiler.

A follow-up trial shared one staging column per surface and replaced GL buffer storage with each stream. Under the shared measurement lock at 6× slowdown, GL particle CPU p95 went from 4.390 to 6.075 ms, outside 0.600 ms control variation. The trial also grew the ungrouped distribution from 45,034 to 45,063 bytes. Dropped both changes. A desktop run during other projects' measurements was excluded. The final heavy and CPU-throttled groups were serialized with other local browser benchmarks.

Under 6× throttling the GL particle and combined CPU guards failed. Particle CPU p95 rose from 4.440 to 5.645 ms and submission from 1.320 to 2.085. Combined CPU went from 5.990 to 6.730 against a 0.605 ms control spread. On WebGPU particle CPU fell from 8.515 to 6.355 ms and combined from 9.355 to 7.470. The particle sort guard failed at 3.340 and 3.225 ms respectively on WebGPU and GL. A previous desktop GL combined comparison also failed CPU and GPU guards at 1.145 to 1.580 and 12.897 to 14.419 ms. It did not repeat in the serialized desktop run above. Treat the GL staging cost as a real tradeoff and the combined GPU result as unresolved.

The complete Actions script went from 1,311,883 to 1,311,305 raw bytes but grew from 393,429 to 394,273 gzip bytes. Both builds used release Molang. Workspace lint and format checks passed.

To reproduce, archive main with built dependencies and the same generated compiler assets, copy the candidate's browser harness and browser directory into its bench folder, then run each group with the same settings. Only the phone group changes RATE. Keep builds separate from timing.

```sh
paired() {
  RAW=1 RATE="${3:-1}" CASES="$1" FRAMES="$2" nice pnpm -C packages/pyrosome bench:browser --stress --guard --baseline="$OLD"
}
paired 'studio:50000 studioWarm:50000 model:50000' 30
paired 'sparse:50000 worker:50000 model:10000 particles:10000' 24
paired 'world:524288 voxel:262144' 32
paired 'particles:50000 combined:50000' 36
paired 'studio:50000 particles:50000 combined:50000' 20 6
```

## Implementation before this pass

- [Pyrosome](../packages/pyrosome/src/) owns device and context access, shaders, uploads, picking inputs and draw submission for both backends. [Scene](../packages/scene/src/) owns CPU transforms, bounds, ray queries and editor guides. Its math extends Pyrosome spatial primitives. The IDE build rejects Three.js modules.
- [Model Studio](../packages/model-viewer/lib/scene/viewportRenderer.ts) submits editable geometry and guide batches. [Image tracking](../packages/model-viewer/lib/scene/imageCache.ts) coalesces paint rectangles. A stale consumer or replacement device needs a complete upload. [Render controllers](../packages/model-viewer/lib/Animations/renderControllers.ts) write borrowed columns for playback and return owned snapshots for external callers.
- [Particle playback](../packages/particle-renderer/src/) streams world-space instances. [Voxel Studio](../apps/ide/app/features/voxel-studio/engine/) submits packed terrain and guide batches. [Document frames](../apps/ide/app/shared/preview/documentFrames.ts) publish the newest revision per path, including background documents, and share the JSONC parse.
- Coordinate with [PR #99](https://github.com/salplabs/salp/pull/99) before changing source writes. Leave `useModelEditSession.ts`, `modelEditorResource.ts`, `useModelResourceCapture.ts` and `animationEditor.ts` with that work. Preserve `previewSnapshot()`, revision ordering and the shared `@salplabs/json-source/tape` contract. Keep temporary drag state in the live model until the editor accepts or cancels it.

## Earlier complex scene measurements

### What the applications draw

- **Model Studio.** [Model](../packages/model-viewer/lib/Model.ts) creates one editable instance and separate optional render-controller passes. Layers can have different geometry, skins and materials. The model viewer, [Actions](../packages/actions/page/models.ts), [site](../apps/site/src/scenes/modelStage.ts), item displays, scenarios and entity captures draw individual subjects. Equipment and variant previews do not supply a run of identical rig, texture and material bindings. Separate gallery cells can share a surface without sharing a pose.
- **Voxel Studio.** [The voxel renderer](../apps/ide/app/features/voxel-studio/engine/voxelRenderer.ts) bakes block models and instances a packed shape at many cell positions. World, structure and server previews use terrain or block shapes. Block icons draw separate tiles. Keep shape instancing. None of these callers supplied a scene of repeated editable entities.
- **Particle previews.** Emitters use the billboard stream directly. WebGPU can pack shared UV and orientation batches into nine floats per particle plus eight constants per batch. A mismatch at either end skips staging allocation. A full check still catches differences inside the batch. WebGL2 uploads all 17 floats directly. Arbitrary rotation and flipbook UVs remain full precision.

Only synthetic fixtures supplied the entity geometry pool or long compatible runs of single-joint rigs. Removing the pool, detachment, rig pages, repeated-box templates and per-instance entity shader data saved 442 gzip bytes from the independent distribution and 2,377 across release IDE JS chunks in isolation. Third-party callers must construct independent rigs. The scene package also dropped unused interleaved buffer classes and test-only convenience methods. The tests use fixtures and the existing multi-object ray API.

### Workloads and method

[The browser harness](../packages/pyrosome/bench/browser/stress.js) uses production components with generated inputs. It does not launch the entire IDE.

- `studio` opens one 50,000-cube model through the real worker and decodes the guide overbite skin. It varies box dimensions, UVs and mirrors, animates 1,000 bones, moves the camera, drags one box and paints one pixel each frame. `studioWarm` immediately repeats the open on the same page. Open includes source generation through first submission, not presentation. The first open can include worker and pipeline startup. The dispatch probe times postMessage after packing.
- `model` adds two five-bone overlays and evaluates three controllers with a generated cutout skin. `worker` uses that scene with asynchronous compilation. `sparse` changes one of 6,250 bones. Dirty poses propagate to descendants and lagging consumers get a complete refresh.
- `voxel` moves past 262,144 terrain quads and 1,024 instances of the guide chest packed by Voxel Studio. A no-model frame must differ. `world` streams 524,288 quads without models. Each frame replaces one 2,048-quad page and edits a cell after meshing.
- `particles` moves, sorts and rewrites 50,000 centres across four blended emitters. It excludes general Molang simulation. `combined` runs the three-pass model, 50,000 particles, a second view with 262,144 quads and a changing Tape revision. GPU time sums both contexts. GL queries can include scheduling waits between views.
- `crowd` and `mobs` are optional synthetic stress cases. The former creates 3,125 independent one-joint rigs. The latter repeats three guide assets 500 times each. No application renders this arrangement.

On Apple M6, headless Chrome under `nice`, each view is 1280 × 720, DPR 1, model AA off and terrain AA on. Compare 46df807 with 2e6a55b using identical fixtures, 12 warm frames and three fresh-browser pairs. Randomize the starting order, reverse each round and run a matched pair of old builds in the same order before or after each trial. Cells show the median of run medians, median of p95s and largest maximum, in milliseconds. Control is the largest absolute difference between paired old-build p95s. A difference within this variation does not establish a speed change.

The main runs measured 36 frames each, 24 at 10,000 and 16 for synthetic crowds. One-minute load averages at launch ranged from 1.40 to 3.27. No display transitions occurred during these comparisons. All opening and closing hashes matched.

| Workload             |        CPU before |         CPU after | Control |          GPU before |           GPU after | Control |
| -------------------- | ----------------: | ----------------: | ------: | ------------------: | ------------------: | ------: |
| gpu studio:50000     |  1.465/1.71/1.915 |  0.595/1.305/1.61 |   1.095 |   3.277/3.408/3.539 |   2.818/3.473/4.522 |   0.262 |
| gpu studioWarm:50000 |   0.39/1.46/4.235 |  1.285/1.58/1.745 |   0.175 |   2.884/3.408/3.539 |   3.342/3.473/3.473 |   0.065 |
| gpu model:50000      |    0.37/1.71/1.94 |   0.475/1.48/1.76 |   1.355 |   1.704/2.163/2.163 |   1.769/2.163/2.294 |   0.459 |
| gl studio:50000      |    0.54/1.47/1.52 | 1.075/1.355/1.415 |   0.355 |   2.836/3.102/3.164 |   2.989/3.076/3.185 |   0.034 |
| gl studioWarm:50000  | 0.775/1.575/2.065 |   0.245/1.26/1.63 |    0.42 |   2.977/3.083/3.143 |   2.597/3.079/3.556 |   0.106 |
| gl model:50000       | 0.985/1.655/1.795 |    1.1/1.565/1.76 |   0.455 |    2.983/3.13/3.239 |   2.991/3.124/3.151 |   0.077 |
| gpu particles:50000  |  3.85/4.915/6.095 | 3.515/5.775/5.995 |    1.27 |   0.655/0.655/0.655 |   0.655/0.655/0.655 |       0 |
| gpu voxel:262144     | 0.225/0.295/0.425 |  0.22/0.355/0.505 |   0.045 |   2.228/2.294/2.425 |   2.228/2.294/2.359 |   0.065 |
| gpu combined:50000   |  2.78/4.795/5.225 |   3.145/4.93/5.51 |    0.22 |    4.85/5.374/7.143 |   4.915/5.308/5.439 |   1.311 |
| gl particles:50000   |    4.45/5.47/6.21 |  4.57/6.175/6.315 |    3.23 |    0.894/0.96/0.979 |   0.895/0.945/0.967 |   0.026 |
| gl voxel:262144      |   0.255/0.35/0.57 |    0.26/0.345/0.4 |    0.05 |    2.196/2.218/2.28 |   2.197/2.222/2.231 |   0.016 |
| gl combined:50000    |    3.3/4.04/4.555 | 3.315/3.845/4.275 |    0.41 | 8.776/14.028/15.062 | 8.966/13.447/16.228 |   0.928 |
| gpu sparse:50000     |  0.235/0.385/0.47 | 0.105/0.155/0.385 |    0.12 |   2.032/2.097/2.228 |   1.638/1.704/2.163 |   0.066 |
| gpu worker:50000     |     1.455/2/2.305 | 1.205/1.565/1.655 |     0.4 |   2.097/2.163/2.228 |   2.032/2.163/2.228 |   0.065 |
| gpu world:524288     |  0.255/0.405/0.44 |  0.15/0.375/0.435 |   0.025 |   5.308/5.505/5.571 |   5.308/5.505/6.554 |   0.066 |
| gl sparse:50000      |    0.18/0.28/0.39 |   0.08/0.31/0.355 |   0.065 |   2.811/2.888/3.022 |    2.41/2.925/3.249 |   0.081 |
| gl worker:50000      | 1.305/1.675/2.285 |   0.295/0.42/1.66 |   0.505 |   3.026/3.115/3.187 |     2.49/2.92/3.101 |   0.053 |
| gl world:524288      |  0.405/0.505/0.57 |  0.395/0.48/0.545 |    0.07 |   5.851/5.955/5.998 |    5.865/5.96/6.009 |   0.022 |
| gpu model:10000      |  0.23/0.835/0.915 |  0.145/0.27/0.915 |    0.58 |   0.393/0.786/0.852 |   0.393/0.393/0.852 |   0.393 |
| gpu particles:10000  |  1.97/2.105/2.155 |     1.3/2.02/2.19 |   0.325 |   0.197/0.197/0.262 |   0.197/0.197/0.262 |   0.066 |
| gl model:10000       |  0.635/0.76/0.875 |   0.52/0.65/0.785 |    0.49 |   1.268/1.331/1.645 |   1.218/1.349/1.429 |    0.53 |
| gl particles:10000   |  0.39/1.155/1.345 | 0.345/0.805/1.295 |   0.925 |   0.246/0.273/0.314 |   0.196/0.282/0.346 |   0.084 |

The following triples are **before / after / control**. Before and after are medians. Control is the largest old/old difference for that metric. MB are decimal. A negative change after close can include earlier allocations collected during this run.

| Workload             |             Open ms |               Peak MB | Sampled bytes/frame | After close minus base MB |
| -------------------- | ------------------: | --------------------: | ------------------: | ------------------------: |
| gpu studio:50000     |   90.09/61.495/3.84 |  113.899/95.138/0.237 |   112296/50354/3873 |         0.891/0.858/0.003 |
| gpu studioWarm:50000 | 93.435/60.13/15.155 |  113.661/95.002/1.858 |  110227/49663/51922 |         0.028/0.024/0.002 |
| gpu model:50000      | 83.095/69.67/19.535 |  110.608/96.327/0.236 |  117401/55753/50504 |            -0.88/-0.872/0 |
| gl studio:50000      |  89.715/67.765/2.78 |  114.431/95.603/0.205 |   105039/51771/6613 |         0.706/0.673/0.002 |
| gl studioWarm:50000  | 93.825/64.015/17.85 |  113.795/95.461/2.457 |  115929/47404/48954 |         0.028/0.026/0.002 |
| gl model:50000       |    90.115/62.8/9.18 |   111.202/96.071/1.72 |  115469/57125/59301 |             0.174/0.176/0 |
| gpu particles:50000  |   17.71/16.415/0.98 |    17.82/16.961/0.733 |    11841/11841/2225 |             0.356/0.349/0 |
| gpu voxel:262144     |         9.67/9/0.62 |   12.276/12.251/0.005 |      4784/3417/2279 |             0.177/0.177/0 |
| gpu combined:50000   |    82.13/75.835/2.1 | 121.217/106.534/0.203 |    69239/63409/6016 |       -0.476/-0.493/1.063 |
| gl particles:50000   | 13.505/13.315/0.875 |     16.397/16.34/1.08 |    11889/12795/6604 |              0.27/0.262/0 |
| gl voxel:262144      |  16.065/15.98/7.425 |   13.228/13.156/1.459 |      5464/4329/2052 |          0.182/0.18/0.002 |
| gl combined:50000    |  88.555/82.635/8.88 | 118.172/105.917/1.027 |    65060/61843/6764 |           0.515/0.5/3.408 |
| gpu sparse:50000     |  55.38/48.465/4.275 |   111.009/99.946/0.21 |    12526/10254/4271 |         0.714/0.707/0.002 |
| gpu worker:50000     | 68.425/47.615/11.36 |  108.637/93.543/1.929 |  115243/58750/60512 |         0.233/0.231/0.001 |
| gpu world:524288     |   11.335/11.18/3.49 |       8.73/8.63/0.001 |      4329/4327/3188 |           -1.002/-1.001/0 |
| gl sparse:50000      |   60.98/50.92/0.405 | 111.985/100.765/0.197 |    11840/10018/3601 |         0.573/0.574/0.001 |
| gl worker:50000      |   71.865/51.25/2.93 |  107.796/94.182/1.943 |   63666/61651/51768 |         0.226/0.217/0.001 |
| gl world:524288      |  14.965/10.015/2.04 |      9.76/9.607/0.013 |      5239/3188/2731 |             0.062/0.058/0 |
| gpu model:10000      |     31.47/28.65/3.9 |    29.77/27.037/0.234 |   55793/54058/14103 |          0.869/0.84/0.001 |
| gpu particles:10000  |     6.325/5.01/1.48 |    10.96/11.168/0.367 |      5808/4440/1707 |              0.068/0.07/0 |
| gl model:10000       |   31.07/28.435/3.27 |   33.056/28.904/1.163 |    56557/51631/4173 |         0.719/0.697/0.002 |
| gl particles:10000   |    9.06/10.255/1.02 |    12.37/12.274/0.118 |      7859/5465/5809 |             0.077/0.077/0 |

The clearest improvements are opening the editor and reducing peak memory. The first worker post for mirrored cubes changed from 9.545 to 0.160 ms on WebGPU and 9.485 to 0.145 ms on GL. Old/old differences reached 0.630 and 2.220 ms. This excludes packing. First drag still takes about 7–8 ms to validate columns and build the bounds index. Frame CPU p95 changes for studio and model at 50,000 cubes remain inside control variation.

The model, worker, sparse and voxel fixtures met 4 ms CPU and 6 ms GPU at p95 in these median runs. The 10,000-particle case met both. At 50,000, particles missed 4 ms on both devices. WebGPU submission alone took 2.330 ms p95. GL spent 1.715 ms moving particles, 2.945 sorting and 0.935 packing. These phase percentiles are separate. One GL run reached 3.020 ms sort p95 and failed the 3 ms guard. A trial repairing only equal radix keys changed WebGPU sort p95 from 1.045 to 1.020 ms against 0.975 ms control variation and GL from 2.135 to 2.585 against 0.285 ms. The trial was dropped.

The combined workload missed CPU on WebGPU and GPU on GL. WebGPU entity and terrain p95 were 2.556 and 2.818 ms. GL gave 7.229 and 6.940 ms. GL total GPU p95 changed by 0.581 ms, below the 0.928 ms control spread. The GL world now sends the same 272-byte frame once through a uniform buffer for all three programs. It saves code and uniform calls. This run establishes no overall speedup. Isolate cross-context scheduling from device time before changing coverage or reducing terrain detail.

### Optional synthetic stress

| Workload        |        CPU before |            CPU after | Control |        GPU before |         GPU after | Control |
| --------------- | ----------------: | -------------------: | ------: | ----------------: | ----------------: | ------: |
| gpu crowd:50000 |      3.13/6.505/7 |    4.695/5.525/5.935 |    0.92 | 1.704/1.901/1.966 | 1.835/1.901/1.901 |   0.065 |
| gpu mobs:1500   |  3.685/4.54/4.615 |       3.64/4.28/5.84 |   0.925 | 1.245/1.311/1.376 | 1.245/1.311/1.376 |   0.065 |
| gl crowd:50000  | 4.605/6.515/6.765 | 21.385/25.665/26.285 |   4.535 | 2.561/2.602/5.702 |  4.654/5.072/5.13 |   0.279 |
| gl mobs:1500    |   3.465/3.92/3.95 |     3.49/4.145/6.345 |   1.305 | 2.233/2.701/2.707 |   2.21/2.68/3.117 |   0.186 |

| Workload        |              Open ms |                Peak MB | Sampled bytes/frame | After close minus base MB |
| --------------- | -------------------: | ---------------------: | ------------------: | ------------------------: |
| gpu crowd:50000 |    89.32/229.11/2.04 |  134.138/125.459/0.438 |   19474/15883/11278 |             0.782/0.754/0 |
| gpu mobs:1500   |   132.25/125.56/12.2 | 121.937/127.372/21.659 |   45238/44976/10804 |         0.183/0.179/0.002 |
| gl crowd:50000  |    87.5/136.395/6.55 |  134.657/119.658/7.709 |    19579/19466/3591 |             0.719/0.703/0 |
| gl mobs:1500    | 102.265/96.925/37.98 |   102.351/92.488/1.034 |    18000/13404/7161 |         0.094/0.069/0.001 |

Removing unused batching brings the 50,000-cube crowd from 25 to 3,125 draws. On GL, submission alone went from 2.815 to 24.425 ms p95 with an old/old spread of 1.55 ms. This is a real regression in the synthetic case and the paired guard fails. Initial measured geometry, pose and visibility storage rises from 977,144 to 48,162,500 bytes on WebGPU and 977,125 to 48,153,125 on GL. Neither backend meets 2 ms CPU p95 or the earlier half-memory target of about 90 MB. Both builds run the same independent 1,500-model fixture without an opt-in pool, so it draws 1,500 times on both.

### Memory and remaining limits

For 300,000 ordered quad faces in one material, borrowing compiler indices avoids 7,200,000 bytes. Deriving triangle and face numbers avoids another 2,400,000 + 1,200,000 bytes. Removing refresh stamps saves 1,200,000 more. The first material split allocates the ordering tables and rewrites draw order without modifying compiler indices. UV edits and ray hits follow that order. Replacing a cutout skin with another skips rebinding when geometry is unchanged. Painting across the mid-alpha boundary can still require classifying every element. Mirrored boxes use one flag byte each in the transferred counts buffer. Bones with custom faces or transforms still use structured cloning.

Unique six-face cubes still cost 960 GPU bytes before poses and visibility. Twenty-four vertices at 34 bytes plus 36 four-byte indices exceed the 256-byte target. The CPU compiler also retains editable attributes for picking, painting and geometry changes. An exact compact representation would need to preserve arbitrary UVs, winding, normals and local edits on both devices. A 36-byte WebGPU particle record meets the 40-byte goal only for batches with common UVs and rotation. Full records cost 68 bytes, including on GL. CPU source streams remain full size.

WebGPU uses render-pass timestamps and GL uses disjoint queries per context. Upload counts cover explicit stream writes and exclude initial mapped buffers. CDP samples allocations at 8 KiB intervals and polls heap use every 50 ms during playback. Reported peak is the sum of separate high-water marks for JS and backing storage, excluding worker heap and GPU residency. Closed values follow forced GC. Neither zero allocation nor 120 Hz presentation is established. This 60 Hz headless surface cannot measure input-to-visible latency.

### Distribution and IDE release accounting

The [independent size test](../packages/pyrosome/bench/size.test.mjs) measures 105,710 raw and 45,011 gzip bytes, down from 45,694 gzip at 46df807. The new guard requires less than 45,100. Renderer alone takes 36,836 and the grouped distribution takes 40,236. Both retain their 42,000-byte guards.

| Independent chunks and gzip bytes                                             | Callers                                            |
| ----------------------------------------------------------------------------- | -------------------------------------------------- |
| scene 8,175 · spatial 1,558 · orbit 1,435                                     | Editable nodes, bounds, ray queries and navigation |
| entity 505 · entityUniforms 887 · pose 333 · entityGl 2,713 · entityGpu 3,133 | Skinning, visibility, materials and poses          |
| world 1,123 · blockUv 755 · worldGl 3,729 · worldGpu 3,645                    | Terrain, instanced blocks, UVs and lighting        |
| billboards 1,236 · gl 1,399 · gpu 1,757                                       | Sprite records, blend states and uploads           |
| image 368 · material 3,390 · tiles 2,285                                      | Image revisions, material previews and atlas views |
| ground 1,368 · primitive 1,793                                                | Floor, outlines and guides                         |
| device 1,120 · program 1,278 · fallback 140 · preload-helper 886              | Device, program setup, recovery and lazy imports   |

The 32,000-byte target is 13,011 bytes away. Even subtracting every world chunk including block UVs (9,252) and all tiles (2,285) leaves 33,474 bytes and removes production features. A separate shader experiment measured 45,014 bytes, 44,465 after whitespace removal and 35,163 with detected shader literals replaced by empty strings. The last build cannot draw. This bounds savings from these deletions alone. It does not rule out a smaller implementation.

With release WASM, 244 IDE JS files changed from 8,244,177 raw and 2,726,477 gzip at 46df807 to 8,237,236 raw and 2,724,331 gzip. Add the separate 72,492-byte Molang compiler at 27,807 gzip for 2,752,138 total, 2,146 below 46df807, 89,806 below #103 and 93,218 below c1e68ab. Compression uses gzip level 9 per file. The earlier savings include changes to chunk splitting. The largest changes in this round are viewportRenderer −1,672, entityGl −224, entityGpu −217, worldGl −191, compileAsync +89, src +57 and compile.worker +27 gzip bytes. Names exclude emitted hashes.

An exploratory four-word WebGPU terrain load added five gzip bytes and yielded 5.833 → 5.833 ms terrain and 3.408 → 3.473 ms voxel GPU p95. It was dropped. A quaternion setter experiment crossed a display change and was discarded. Earlier GL strip and explicit flush experiments yielded combined p95 12.668 → 13.19 and median 9.104 → 10.199 ms respectively. These trials lacked matched controls and establish no speed change.

## Earlier reproduction and acceptance

Run the browser checks from the repository root. The default suite checks full asymmetric cube frames with mirroring, clipping, adjacent paint, skipped geometry revisions, undo and a deliberately rejected GPU pipeline. With AA disabled it compares backend hashes. With AA enabled, coverage differs by backend, so compare fresh and incremental views on each backend and compare forced fallback with WebGL2. The loss switch checks first-frame hashes again after device destruction or context restoration for model and particle cases. The background document tests cover coalescing, lazy parsing, invalid drafts, repair, dispatch reentrancy and stale revisions.

```sh
nice pnpm -C packages/pyrosome bench:browser --rounds=1
nice pnpm -C packages/pyrosome bench:browser --stress --guard
CASES='studio:50000 studioWarm:50000 model:50000' FRAMES=36 RAW=1 nice pnpm -C packages/pyrosome bench:browser --stress --guard --baseline="$OLD"
CASES='particles:50000 voxel:262144 combined:50000' FRAMES=36 RAW=1 nice pnpm -C packages/pyrosome bench:browser --stress --guard --baseline="$OLD"
CASES='crowd:50000 mobs:1500' FRAMES=16 nice pnpm -C packages/pyrosome bench:browser --stress --guard --baseline="$OLD"
CASES='studio:10000 model:10000 sparse:50000 particles:10000' FRAMES=8 nice pnpm -C packages/pyrosome bench:browser --stress --aa --loss
```

Set `OLD` to an independent checkout of the previous revision with the same dependencies, release WASM and an identical copy of the current benchmark directory. Run paired checks without concurrent builds. On macOS check `pmset -g log` for display transitions and repeat affected trials. `BACKENDS='gpu gl'` selects backend order. `RAW=1` includes each frame, time range and comparison arm. Arms 0 and 1 are old and current. Arms 2 and 3 both use the old build.

A separate 32-frame standalone run failed GL worker dispatch at 4.230 ms including packing. The three paired GL runs measured 1.555, 1.520 and 1.550 ms. Keep the 4 ms limit. The standalone guard checks timer availability, mirrored box transfer, sparse uploads and CPU, worker dispatch, controller time, sort time and particle allocations and uploads. The paired guard also checks both frame hashes and flags a CPU or GPU p95 increase in all three pairs when the median increase exceeds 0.2 ms, 10% and the largest paired control difference. Absolute frame goals remain open. Measure 120 Hz presentation, real phone input, Bedrock reference images, transform handles, gallery recovery and a full concurrent IDE edit separately.

The local consumer suite matched full-frame hashes with AA off, and forced fallback matched GL with AA on and off. Recovery preserved the initial frame in all 16 model, sparse and particle checks. The site hero matched all channels at 3840 × 1926. The offline demo compares Three.js at 0b25fae against 2e6a55b. Its minified adapters plus renderer scripts compress to 153,948 and 39,972 bytes respectively. Its synthetic cats are independent rigs and its river valley is a model. It does not exercise world streaming. Chrome desktop screenshots across four scenes differ from Three.js by up to 1.721 levels per RGB channel on average in the sampled region. A 390-pixel layout check used emulated mobile dimensions and GL fallback.

## Focused commands

Run the checks for changed owners and consumers following the repository validation rules. In a new worktree install with `pnpm install --frozen-lockfile`. Use the Solid 2 skill and repository frontend guidance before editing Solid code. Run release Actions builds after test commands that replace Molang WASM.

```sh
pnpm -C packages/pyrosome size
pnpm -C packages/scene test src/scene.test.ts
pnpm -C packages/model-viewer test lib/
pnpm -C packages/particle-renderer test src/
pnpm -C apps/ide test features/model/ features/particle/ features/voxel-studio/ features/world/ features/structure/ shared/preview/ agentPreviewRenderer.test.ts
pnpm -C packages/actions test
pnpm -C packages/model-viewer exec vp test bench --run --reporter=verbose -t 'render controller bone projection'
pnpm -C packages/pyrosome bench:browser
pnpm -C apps/ide exec vp build --outDir "$(mktemp -d)"
pnpm -C packages/actions build
pnpm -C apps/site build
```

Also run `pnpm -C <owner> typecheck` for affected owners, `pnpm exec vp check <paths>` and `git diff --check`. Record any new measurements with the commit and fixture settings.
