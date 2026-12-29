# Continuing Pyrosome from draft PR #84

The interactive cutover was `2a4ebf13` on [PR #84](https://github.com/salplabs/salp/pull/84). This local performance pass builds on `aca94e3` after #99 and #102. Keep hosted workflows disabled. Read [AGENTS.md](../AGENTS.md) and the [rendering plan](rendering-plan.md) before editing.

## Brief

Replace Three.js across every 3D surface in Salp — worlds and structures, Model Studio and entity previews, particles, items, texture sets, galleries, agent captures, Actions previews, website scenes and offline art generation — with **Pyrosome**, a tailor-built Minecraft Bedrock rendering engine (WebGPU first, WebGL2 fallback).

- **Ground-up rewrite, not incremental patches:** Follow the precedent of Pegea ([PR #76](https://github.com/salplabs/salp/pull/76)) and Catena ([PR #82](https://github.com/salplabs/salp/pull/82)). Do not shy away from breaking changes or refactoring connected systems when their foundations limit frame pacing, memory or size.
- **Fast editor-to-preview bridge:** Carry edits from Pegea's view model to any dependent preview, even for background documents, using the shared incremental `@salpland/json-source/tape` path without duplicating Tape or colliding with PR #99.
- **Hard size budget:** Match Pegea's **42,000-byte gzip** ceiling for the renderer stack (both WebGPU and WebGL2 included) while net-shrinking Salp's shipped bundles and installed footprint.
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

### Repeated geometry, particle streams and compiler delivery

The same headless Chrome stress harness ran against `c1e68ab` and this revision, in alternating order with the second round reversed. Each run warmed up for 12 frames and measured 45 at 1280 × 720, DPR 1, without model AA. Each cell gives the median of three medians, the median of three p95s and the largest maximum in milliseconds. One-minute load averages ranged from 6.49 to 11.53. Both frame hashes matched the baseline in every pair. The headless surface runs at 60 Hz.

| Backend | Fixture         |           CPU before |             CPU after |              GPU before |             GPU after |
| ------- | --------------- | -------------------: | --------------------: | ----------------------: | --------------------: |
| WebGPU  | combined:50000  |  2.005 / 2.84 / 5.57 |   1.9 / 2.455 / 3.155 |   6.095 / 6.291 / 7.602 | 4.719 / 4.784 / 7.209 |
| WebGPU  | crowd:50000     |  3.25 / 3.97 / 4.905 |   2.73 / 3.745 / 7.66 |   2.359 / 2.359 / 2.556 | 1.704 / 1.704 / 1.966 |
| WebGPU  | particles:50000 |  1.715 / 2.17 / 5.55 |   1.64 / 2.245 / 5.21 |    0.59 / 0.655 / 0.655 |  0.59 / 0.655 / 0.655 |
| WebGL2  | combined:50000  |  1.87 / 2.14 / 4.535 |   1.51 / 2.18 / 4.475 | 7.704 / 12.711 / 14.416 | 7.53 / 12.268 / 14.87 |
| WebGL2  | crowd:50000     | 2.83 / 3.415 / 5.415 |    2.89 / 4.27 / 7.82 |    2.416 / 2.67 / 3.017 | 2.416 / 2.448 / 2.705 |
| WebGL2  | particles:50000 | 0.91 / 1.305 / 2.815 | 1.185 / 1.785 / 5.505 |   0.646 / 0.662 / 0.996 | 0.654 / 0.683 / 0.908 |

- The crowd uses 25 pages for 3,125 independent poses. Identical translated boxes cost 16 bytes each plus one 960-byte template per page, or 16.48 bytes per cube here, excluding poses and visibility. Nonmatching shapes can still cost 960 bytes each. The private compiler reuses scratch columns up to 256 boxes. Reading the public columns or attributes restores ordinary mutable arrays. Edited and borrowed meshes retain their CPU data.
- Peak sampled JS heap plus backing storage fell from 183,727,553 to 80,437,497 bytes on WebGPU and from 180,022,174 to 81,819,543 on WebGL2. After close and GC the totals were 4,301,116 and 6,634,342. Sampled allocations per frame increased from 19,860 to 32,249 bytes on WebGPU. The 2 ms crowd CPU goal remains open. WebGPU hierarchy and submission p95 were 1.145 and 2.37 ms, WebGL2 1.425 and 2.24. A larger page cut draws to three but raised WebGPU CPU p95 from 3.08 to 3.885 ms in a separate trial.
- With at least 32 sprites sharing orientation and UVs, each upload has nine floats per sprite plus eight constants per batch. At 50,000 this reduced total WebGPU uploads from 3,400,256 to 1,800,384 bytes and WebGL2 from 3,400,000 to 1,800,000. The original 68-byte CPU record remains. Packing costs another 1.8 MB of staging and increased WebGL2 submission p95 from 0.125 to 0.57 ms. Varying orientation or UVs keeps the full stream.
- WebGPU draws terrain in four-vertex strips and skips discard when every uploaded base texel passes the alpha cutoff. Combined entity and terrain p95 were 2.032 and 2.753 ms. The two WebGL2 context queries gave 6.073 and 6.237 ms. Their sum includes scheduling waits, so it cannot establish a hardware limit. The combined target is below 6 ms.
- The [size test](../packages/pyrosome/bench/size.test.mjs) measures the ungrouped distribution, down from 46,712 to 46,630 gzip bytes. Its new limit is below 46,632. The 32,000-byte goal remains open. The old grouped test remains an additional guard only. Release IDE JS went from 2,845,356 to 2,727,561 gzip bytes across all chunks. Including 27,807 for the separate compiler gives 2,755,368, or 86,576 below #103. The JS chunk count changed from 198 to 244. The saving includes changes in splitting.
- The IDE waits for the compiler module on first import. Hosts without that alias instantiate the embedded release bytes synchronously. Six fresh local IDE loads returned 4.25 for the first expression, `math.sqrt(16)+.25F`. Median import through evaluation fell from 20.1 to 10.1 ms. This excludes navigation, server latency and preview rendering.

The release compiler has a 28 KiB gzip guard. A separate size probe of the ungrouped entries measured 46,631 bytes with the original shader strings, 46,031 with whitespace removed and 36,507 with the detected shader literals replaced by empty strings. The last build cannot draw. Reaching 32,000 needs changes outside shader text too.

A second paired sweep used 20 measured frames per run. Both frame hashes matched in all three pairs on each backend. WebGPU GPU p95 for 10,000 animated cubes fell from 1.18 to 0.852 ms, for 50,000 from 3.015 to 2.163 ms and for one moving joint in 50,000 cubes from 2.753 to 2.097 ms. Terrain alone at 524,288 quads went from 5.439 to 5.571 ms on WebGPU and 5.998 to 5.973 ms on WebGL2. The 50,000-cube model CPU p95 went from 2.01 to 2.15 ms on WebGPU and 1.915 to 1.825 on WebGL2.

The separate 45-frame guard run failed. Crowd CPU p95 reached 6.97 / 6.265 ms and particle CPU 5.91 / 5.855 ms on WebGPU / WebGL2. Combined WebGPU CPU p95 was 4.91 ms and WebGL2 GPU p95 was 12.228 ms. With 6× CPU throttling over 12 frames the crowd, particles and combined cases took 14.165, 8.335 and 9.53 ms CPU p95 on WebGPU and 10.11, 6.4 and 7.325 ms on WebGL2. Throttling cannot reproduce a phone GPU.

### Earlier comparison ending at c1e68ab

On Apple M6, macOS 27.0.1, Node 26.12.1, headless Chrome under `nice`, one 1280 × 720 canvas per view, DPR 1. Models use single sampling here. Terrain keeps its four-sample target. The same benchmark ran on the engine before this work (`aca94e3`) and on `c1e68ab`, alternating and swapping the order over three rounds of 60 frames each, after 12 warm frames. Each cell is the median of the rounds, as median / p95 in milliseconds. Results vary with load and core scheduling. The 16.67 ms headless frame interval cannot establish 120 Hz presentation or input-to-photon latency.

| Backend | Fixture         |    CPU before |   CPU after |   GPU before |    GPU after |
| ------- | --------------- | ------------: | ----------: | -----------: | -----------: |
| gpu     | model:50000     |   0.53 / 1.56 | 0.26 / 0.36 |  2.56 / 3.02 |  2.42 / 2.42 |
| gpu     | sparse:50000    |   0.73 / 3.71 | 0.07 / 0.14 |  2.29 / 2.75 |  2.16 / 2.23 |
| gpu     | crowd:50000     |   6.58 / 6.88 | 3.27 / 4.25 |  2.62 / 2.75 |  2.29 / 2.36 |
| gpu     | particles:50000 |   5.89 / 7.12 | 1.53 / 1.56 |  0.59 / 0.66 |  0.59 / 0.66 |
| gpu     | combined:50000  |   5.89 / 6.46 | 1.81 / 1.92 |  6.23 / 7.01 |  6.03 / 6.09 |
| gl      | model:50000     |   1.19 / 1.49 | 0.27 / 0.37 |  3.00 / 3.11 |  2.48 / 2.50 |
| gl      | sparse:50000    |   2.05 / 4.34 | 0.06 / 0.09 |  2.73 / 2.89 |  2.24 / 2.28 |
| gl      | crowd:50000     | 23.39 / 27.18 | 3.40 / 4.37 |  4.83 / 5.16 |  2.41 / 2.43 |
| gl      | particles:50000 |   5.21 / 6.34 | 0.80 / 0.82 |  0.65 / 0.66 |  0.65 / 0.66 |
| gl      | combined:50000  |   5.62 / 6.01 | 1.10 / 1.17 | 7.90 / 12.51 | 8.15 / 12.87 |

Terrain alone (`world:524288`, four rounds of 120 frames) kept its WebGPU time, 5.11 / 5.31 ms before and after. WebGL2 fell from 6.25 / 6.57 to 5.58 / 5.83 ms. The current model and combined traces also evaluate three render controllers. Compare engines only with the same version of the benchmark: numbers from earlier harnesses do not match these.

- Each model has 50 cubes per bone and two extra five-bone layers. The camera moves while bones rotate, one cube moves and one texel changes. The worker variant transfers ordinary box columns, keeps custom geometry intact and uses the same compiler. In paired 50,000-cube opens, dispatch fell from 13.9–16.3 to 1.8–2.5 ms. Total opening through first submission still took 63–67 ms including fixture generation, worker round trip, model construction, first drag and uploads. The first call per browser can include pipeline compilation.
- The sparse case changes one of 6,250 bones. WebGPU uploads fell from 328,416 to 784 bytes per frame. A changed ancestor invalidates descendants. Attachments and topology replacement revert to a full traversal. Coalesced range uploads require a consumer whose last revision is covered by the range union.
- The crowd uses one separately animated rig per 16 cubes with shared material and root transform. Compatible contiguous opaque runs occupy pages of up to 128 meshes. 3,125 draws become 25 at the cost of a second copy of the vertex and index columns. WebGPU p95 still includes 3.35 ms of hierarchy work and 3.13 ms of collection and submission. A parent identity shortcut and a local identity shortcut gave inconsistent results and were dropped.
- Four blended emitters have independent stable far-to-near sorts. The fixture moves each particle and rewrites its centre. It does not evaluate arbitrary Molang particle scripts. At 50,000 particles WebGPU p95 motion, ordering, packing and submission were 1.08, 1.86, 0.59 and 2.04 ms respectively. The 17-float stream costs 3.4 MB per frame. Splitting writes into smaller blocks gave no consistent improvement. The stable radix seed preserves full precision through exact tie and collision repair. Sampled allocations fell from 3.96 MB to about 8 kB per frame.
- The world moves across packed terrain, replaces a 2,048-quad page and edits one record per frame. This measures rendering and streaming after meshing. At 1,048,576 quads the indexed WebGPU path took 5.18 / 8.26 / 8.39 ms on the GPU. Culling and merging require the mesher's visibility, lighting and UV information. Dropping small faces or changing resolution would change coverage. The combined fixture uses 262,144 terrain quads in a second view, the animated model, blended particles and a changing Tape revision. GPU time sums both views. A real IDE compositor and operating-system input are outside this fixture.
- Frames include the rAF harness and allocation sampling. In the 50,000-cube WebGPU crowd, sampled peak JS heap / backing storage was 46.81 / 133.65 MB, dropping to 2.02 / 1.09 MB after close and GC, from 2.01 / 1.09 MB before open. These are sampled high-water marks during playback, excluding GPU residency and worker heap. Allocation is still measurable, particularly in cube patch compilation, controller results and matrix updates. The frame budgets remain open.

### Earlier limits and variability

The targets are p95 CPU ≤4 ms and p95 GPU ≤6 ms. The crowd misses the CPU target narrowly (4.25 ms on WebGPU, 4.37 ms on WebGL2). The combined scene misses the GPU target narrowly on WebGPU (6.1 ms) and clearly on WebGL2 (12.9 ms). On a busy computer the crowd and the particles take longer: earlier 40-frame runs recorded a CPU p95 of 7.29 and 5.58 ms.

- At 150,000 cubes the GPU p95 was 5.57 ms on WebGPU and 5.66 ms on WebGL2. At 200,000 it reached 7.08 and 7.15 ms. At 200,000 particles CPU p95 was 6.72 and 4.44 ms, with 13.6 MB uploaded each frame.
- Two further combined runs measured 6.03 / 6.10 / 6.16 ms WebGPU work. The entity and particle pass took 2.88 / 2.95 / 2.95 ms, terrain 3.15 / 3.21 / 3.21 ms in the first. The same 262,144 terrain quads alone took 2.69 / 2.75 / 2.75 ms. WebGL2 elapsed queries measured 7.92 / 12.76 / 14.65 ms summed across two contexts, with 6.96 ms entity p95 and 7.54 ms terrain p95. Terrain alone took 2.99 / 3.10 / 3.10 ms. Separate GL context timings can include scheduling waits, so the sum does not establish exclusive GPU occupancy.
- The [size tests](../packages/pyrosome/bench/size.test.mjs) enforce both the renderer-only and complete distribution limits. The complete distribution takes 41,325 bytes gzip because its build groups the files. Without grouping it takes 46,712 bytes, compared with 46,522 before. The IDE bundles the sources itself and grows by 3,412 bytes gzip with this branch, mostly rig batches and joint tracking.

## Reproduction and acceptance

Run the browser checks from the repository root. The default suite checks full asymmetric cube frames with mirroring, clipping, adjacent paint, skipped geometry revisions, undo and a deliberately rejected GPU pipeline. With AA disabled it compares backend hashes. With AA enabled, coverage differs by backend, so compare fresh and incremental views on each backend and compare forced fallback with WebGL2. The loss switch checks first-frame hashes again after device destruction or context restoration for model and particle cases. The background document tests cover coalescing, lazy parsing, invalid drafts, repair, dispatch reentrancy and stale revisions.

```sh
nice pnpm -C packages/pyrosome bench:browser --rounds=1
CASES='particles:10000 particles:50000 crowd:20000 crowd:35000 crowd:50000 model:10000 model:50000 sparse:50000 world:524288 combined:50000 worker:10000 worker:50000' nice pnpm -C packages/pyrosome bench:browser --stress --guard
RATE=6 FRAMES=20 nice pnpm -C packages/pyrosome bench:browser --stress
CASES='model:10000 sparse:50000 particles:10000' FRAMES=8 nice pnpm -C packages/pyrosome bench:browser --stress --aa --loss
```

`BACKENDS='gpu gl'` selects the backend order. `RAW=1` includes the individual rows. The stress guard also checks the 2 ms crowd CPU target, 90.5 MB crowd memory ceiling, 2 MB particle stream ceiling and strict combined GPU target at 50,000. It fails on missing GPU timing, CPU p95 above 4 ms, GPU p95 above 6 ms and structural regressions in uploads, sorting, dispatch and draw counts. It currently reports misses. WebGPU uses pass timestamps and WebGL2 uses disjoint timer queries per context. Unsupported timers give no GPU result. Upload counters track explicit stream writes, excluding initial mapped buffers. CDP samples allocations at 8 KiB intervals. The harness polls heap use every 50 ms during the trace.

Remaining acceptance work includes real 120 Hz input and presentation, a phone, controlled Bedrock reference captures, moving transform handles, all gallery and embedded view loss paths and a combined production IDE trace. Check pending-close races and stale asynchronous publication in each consumer. Keep the 42,000-byte size guard and both backends. The site hero now uses WebGL2 and scene primitives. All channels of the 3840 × 1926 image matched the former generator in the local comparison.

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
