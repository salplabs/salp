# Pyrosome performance handoff

The interactive cutover was `2a4ebf13` on [PR #84](https://github.com/salplabs/salp/pull/84). The original five-PR stack through #106 has merged. Keep hosted workflows disabled. Read [AGENTS.md](../AGENTS.md) and the [rendering plan](rendering-plan.md) before editing.

## Brief

Replace Three.js across every 3D surface in Salp — worlds and structures, Model Studio and entity previews, particles, items, texture sets, galleries, agent captures, Actions previews, website scenes and offline art generation — with **Pyrosome**, a tailor-built Minecraft Bedrock rendering engine (WebGPU first, WebGL2 fallback).

- **Ground-up rewrite, not incremental patches:** Follow the precedent of Pegea ([PR #76](https://github.com/salplabs/salp/pull/76)) and Catena ([PR #82](https://github.com/salplabs/salp/pull/82)). Do not shy away from breaking changes or refactoring connected systems when their foundations limit frame pacing, memory or size.
- **Fast editor-to-preview bridge:** Carry edits from Pegea's view model to any dependent preview, even for background documents, using the shared incremental `@salpland/json-source/tape` path without duplicating Tape or colliding with PR #99.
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
- Coordinate with [PR #99](https://github.com/salplabs/salp/pull/99) before changing source writes. Leave `useModelEditSession.ts`, `modelEditorResource.ts`, `useModelResourceCapture.ts` and `animationEditor.ts` with that work. Preserve `previewSnapshot()`, revision ordering and the shared `@salpland/json-source/tape` contract. Keep temporary drag state in the live model until the editor accepts or cancels it.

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
