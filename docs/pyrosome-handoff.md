# Continuing Pyrosome from draft PR #84

The interactive cutover was `2a4ebf13` on [PR #84](https://github.com/salplabs/salp/pull/84). This local performance pass builds on `aca94e3` after #99 and #102. Keep hosted workflows disabled. Read [AGENTS.md](../AGENTS.md) and the [rendering plan](rendering-plan.md) before editing.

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

## Where the implementation stands

- [Pyrosome](../packages/pyrosome/src/) owns device and context access, shaders, uploads, picking inputs and draw submission for both backends. [Scene](../packages/scene/src/) owns CPU transforms, bounds, ray queries and editor guides. Its math extends Pyrosome spatial primitives. The IDE build rejects Three.js modules.
- [Model Studio](../packages/model-viewer/lib/scene/viewportRenderer.ts) submits editable geometry and guide batches. [Image tracking](../packages/model-viewer/lib/scene/imageCache.ts) coalesces paint rectangles. A stale consumer or replacement device needs a complete upload. [Render controllers](../packages/model-viewer/lib/Animations/renderControllers.ts) write borrowed columns for playback and return owned snapshots for external callers.
- [Particle playback](../packages/particle-renderer/src/) streams world-space instances. [Voxel Studio](../apps/ide/app/features/voxel-studio/engine/) submits packed terrain and guide batches. [Document frames](../apps/ide/app/shared/preview/documentFrames.ts) publish the newest revision per path, including background documents, and share the JSONC parse.
- Coordinate with [PR #99](https://github.com/salplabs/salp/pull/99) before changing source writes. Leave `useModelEditSession.ts`, `modelEditorResource.ts`, `useModelResourceCapture.ts` and `animationEditor.ts` with that work. Preserve `previewSnapshot()`, revision ordering and the shared `@salpland/json-source/tape` contract. Keep temporary drag state in the live model until the editor accepts or cancels it.

## Complex scene measurements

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

## Reproduction and acceptance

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
