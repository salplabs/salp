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

On Apple M6, macOS 27.0.1, Node 26.12.1, headless Chrome under `nice`, one 1280 × 720 canvas per view, DPR 1. Models use single sampling here. Terrain keeps its four-sample target. One run per backend after 12 warm frames, 40 measured frames at normal speed and 20 under CDP 6× CPU throttling. The columns give median / p95 / maximum in milliseconds. Throttling schedules pauses and can miss short spans. It cannot predict phone GPU performance. Results vary with load and core scheduling. The 16.67 ms headless frame interval cannot establish 120 Hz presentation or input-to-photon latency.

| Backend | Fixture         |           Earlier CPU |        Current CPU |          Current GPU |              6× CPU |
| ------- | --------------- | --------------------: | -----------------: | -------------------: | ------------------: |
| gpu     | particles:10000 |    0.79 / 0.83 / 0.90 | 1.90 / 1.98 / 2.00 |   0.20 / 0.20 / 0.20 |  1.52 / 1.81 / 2.12 |
| gpu     | particles:50000 |    5.90 / 6.13 / 6.17 | 4.72 / 5.58 / 5.80 |   0.59 / 0.66 / 0.66 |  8.03 / 9.29 / 9.73 |
| gpu     | crowd:20000     |                     — | 3.35 / 4.42 / 5.02 |   1.64 / 1.77 / 1.83 |                   — |
| gpu     | crowd:35000     |                     — | 5.08 / 6.53 / 6.99 |   2.23 / 2.36 / 2.42 |                   — |
| gpu     | crowd:50000     |    5.93 / 6.54 / 6.89 | 4.89 / 7.29 / 8.51 |   2.69 / 2.82 / 2.95 | 7.25 / 9.19 / 10.18 |
| gpu     | model:10000     |    0.12 / 0.16 / 0.21 | 0.72 / 0.86 / 0.96 |   1.05 / 1.11 / 1.18 |  0.09 / 0.41 / 0.55 |
| gpu     | model:50000     | 0.245 / 0.305 / 0.320 | 1.25 / 1.45 / 1.59 |   2.88 / 2.95 / 3.02 |  0.25 / 1.11 / 1.24 |
| gpu     | sparse:50000    |    1.34 / 2.64 / 2.85 | 0.17 / 0.34 / 0.37 |   2.69 / 2.75 / 2.82 |  0.02 / 0.04 / 0.12 |
| gpu     | world:524288    |    0.10 / 0.15 / 0.18 | 0.27 / 0.41 / 0.92 |   5.31 / 5.44 / 5.50 |  0.04 / 0.06 / 0.12 |
| gpu     | combined:50000  |    6.10 / 6.84 / 7.04 | 4.25 / 4.84 / 4.88 |   6.42 / 7.41 / 7.60 |  9.31 / 9.90 / 9.91 |
| gpu     | worker:10000    |                     — | 0.67 / 0.95 / 1.10 |   1.05 / 1.18 / 1.25 |                   — |
| gpu     | worker:50000    |                     — | 1.41 / 2.21 / 2.78 |   2.95 / 3.02 / 3.08 |                   — |
| gl      | particles:10000 |    0.65 / 0.69 / 0.72 | 0.49 / 1.29 / 1.41 |   0.22 / 0.29 / 0.30 |  0.15 / 0.88 / 0.88 |
| gl      | particles:50000 |    5.25 / 5.60 / 6.49 | 1.46 / 3.63 / 3.96 |   0.67 / 0.91 / 0.94 |  4.16 / 4.39 / 4.44 |
| gl      | crowd:20000     |                     — | 4.04 / 5.58 / 6.00 |   1.85 / 1.92 / 1.93 |                   — |
| gl      | crowd:35000     |                     — | 5.25 / 6.95 / 7.58 |   2.39 / 2.47 / 2.54 |                   — |
| gl      | crowd:50000     | 25.98 / 30.55 / 33.49 | 4.80 / 6.59 / 6.76 |   2.91 / 2.99 / 3.02 | 7.41 / 9.38 / 11.85 |
| gl      | model:10000     |    0.10 / 0.17 / 0.26 | 0.55 / 0.73 / 0.82 |   1.22 / 1.31 / 1.31 |  0.07 / 0.17 / 0.23 |
| gl      | model:50000     | 0.230 / 0.265 / 0.295 | 1.50 / 1.85 / 2.02 |   3.02 / 3.10 / 3.19 |  0.59 / 1.37 / 1.69 |
| gl      | sparse:50000    |    1.89 / 2.71 / 3.10 | 0.14 / 0.23 / 0.30 |   2.80 / 2.89 / 3.01 |  0.01 / 0.11 / 1.28 |
| gl      | world:524288    |    0.10 / 0.13 / 0.14 | 0.41 / 0.45 / 0.49 |   5.85 / 5.96 / 6.00 |  0.04 / 0.06 / 0.12 |
| gl      | combined:50000  |                     — | 3.54 / 3.83 / 3.90 | 8.47 / 13.72 / 15.14 |  5.24 / 5.86 / 6.89 |
| gl      | worker:10000    |                     — | 0.65 / 0.79 / 0.87 |   1.24 / 1.31 / 1.34 |                   — |
| gl      | worker:50000    |                     — | 1.38 / 1.88 / 2.23 |   3.02 / 3.12 / 3.13 |                   — |

The earlier column uses the first stress harness on the #102 stack. Sparse numbers come from immediately before joint tracking. The current model and combined traces also evaluate three render controllers. The earlier WebGL2 combined fixture lacked a padded origin row and rendered only part of the world. Exclude that comparison. Full start and end frame hashes matched within each backend for the same geometry after correcting the fixture. The dense model path was faster before joint tracking and the additional controller work. Keep measuring dense playback alongside sparse edits.

- Each model has 50 cubes per bone and two extra five-bone layers. The camera moves while bones rotate, one cube moves and one texel changes. The worker variant transfers ordinary box columns, keeps custom geometry intact and uses the same compiler. In paired 50,000-cube opens, dispatch fell from 13.9–16.3 to 1.8–2.5 ms. Total opening through first submission still took 63–67 ms including fixture generation, worker round trip, model construction, first drag and uploads. The first call per browser can include pipeline compilation.
- The sparse case changes one of 6,250 bones. WebGPU uploads fell from 328,416 to 784 bytes per frame. A changed ancestor invalidates descendants. Attachments and topology replacement revert to a full traversal. Coalesced range uploads require a consumer whose last revision is covered by the range union.
- The crowd uses one separately animated rig per 16 cubes with shared material and root transform. Compatible contiguous opaque runs occupy pages of up to 128 meshes. 3,125 draws become 25 at the cost of a second copy of the vertex and index columns. WebGPU p95 still includes 3.35 ms of hierarchy work and 3.13 ms of collection and submission. A parent identity shortcut and a local identity shortcut gave inconsistent results and were dropped.
- Four blended emitters have independent stable far-to-near sorts. The fixture moves each particle and rewrites its centre. It does not evaluate arbitrary Molang particle scripts. At 50,000 particles WebGPU p95 motion, ordering, packing and submission were 1.08, 1.86, 0.59 and 2.04 ms respectively. The 17-float stream costs 3.4 MB per frame. Splitting writes into smaller blocks gave no consistent improvement. The stable radix seed preserves full precision through exact tie and collision repair. Sampled allocations fell from 3.96 MB to about 8 kB per frame.
- The world moves across packed terrain, replaces a 2,048-quad page and edits one record per frame. This measures rendering and streaming after meshing. At 1,048,576 quads the indexed WebGPU path took 5.18 / 8.26 / 8.39 ms on the GPU. Culling and merging require the mesher's visibility, lighting and UV information. Dropping small faces or changing resolution would change coverage. The combined fixture uses 262,144 terrain quads in a second view, the animated model, blended particles and a changing Tape revision. GPU time sums both views. A real IDE compositor and operating-system input are outside this fixture.
- Frames include the rAF harness and allocation sampling. In the 50,000-cube WebGPU crowd, sampled peak JS heap / backing storage was 46.81 / 133.65 MB, dropping to 2.02 / 1.09 MB after close and GC, from 2.01 / 1.09 MB before open. These are sampled high-water marks during playback, excluding GPU residency and worker heap. Allocation is still measurable, particularly in cube patch compilation, controller results and matrix updates. The frame budgets remain open.

### Limits and variability

The 40-frame sweep above measured production code at `486090a`. In a repeat after larger fixtures, the same WebGPU crowd took 2.52 / 3.20 / 3.33 ms CPU, WebGL2 2.89 / 3.38 / 3.73. The same blended particles took 1.50 / 1.53 / 1.56 ms and 0.79 / 0.83 / 0.92 respectively. A separate 120-frame run recorded CPU p95 of 7.08 and 6.68 ms for the crowd, 5.86 and 5.39 ms for particles. These workloads can hit the target but do not sustain it reliably on this computer.

- At 150,000 cubes the GPU p95 was 5.57 ms on WebGPU and 5.66 ms on WebGL2. At 200,000 it reached 7.08 and 7.15 ms. At 200,000 particles CPU p95 was 6.72 and 4.44 ms, with 13.6 MB uploaded each frame.
- Two further combined runs measured 6.03 / 6.10 / 6.16 ms WebGPU work. The entity and particle pass took 2.88 / 2.95 / 2.95 ms, terrain 3.15 / 3.21 / 3.21 ms in the first. The same 262,144 terrain quads alone took 2.69 / 2.75 / 2.75 ms. WebGL2 elapsed queries measured 7.92 / 12.76 / 14.65 ms summed across two contexts, with 6.96 ms entity p95 and 7.54 ms terrain p95. Terrain alone took 2.99 / 3.10 / 3.10 ms. Separate GL context timings can include scheduling waits, so the sum does not establish exclusive GPU occupancy.
- The [size tests](../packages/pyrosome/bench/size.test.mjs) enforce both the renderer-only and complete distribution limits. With release Molang WASM the production IDE build emitted 196 JS files totaling 8,605,942 bytes, 2,851,126 gzip. Actions emitted 1,393,845 bytes, 420,425 gzip. The older interactive cutover recorded 8,594,827 / 2,856,684 and 1,378,715 / 426,067 respectively. Changes elsewhere in the stack also affect these totals.

## Reproduction and acceptance

Run the browser checks from the repository root. The default suite checks full asymmetric cube frames with mirroring, clipping, adjacent paint, skipped geometry revisions, undo and a deliberately rejected GPU pipeline. With AA disabled it compares backend hashes. With AA enabled, coverage differs by backend, so compare fresh and incremental views on each backend and compare forced fallback with WebGL2. The loss switch checks first-frame hashes again after device destruction or context restoration for model and particle cases. The background document tests cover coalescing, lazy parsing, invalid drafts, repair, dispatch reentrancy and stale revisions.

```sh
nice pnpm -C packages/pyrosome bench:browser --rounds=1
CASES='particles:10000 particles:50000 crowd:20000 crowd:35000 crowd:50000 model:10000 model:50000 sparse:50000 world:524288 combined:50000 worker:10000 worker:50000' nice pnpm -C packages/pyrosome bench:browser --stress --guard
RATE=6 FRAMES=20 nice pnpm -C packages/pyrosome bench:browser --stress
CASES='model:10000 sparse:50000 particles:10000' FRAMES=8 nice pnpm -C packages/pyrosome bench:browser --stress --aa --loss
```

`BACKENDS='gpu gl'` selects the backend order. `RAW=1` includes the individual rows. The stress guard fails on missing GPU timing, CPU p95 above 4 ms, GPU p95 above 6 ms and structural regressions in uploads, sorting, dispatch and draw counts. It currently reports misses. WebGPU uses pass timestamps and WebGL2 uses disjoint timer queries per context. Unsupported timers give no GPU result. Upload counters track explicit stream writes, excluding initial mapped buffers. CDP samples allocations at 8 KiB intervals. The harness polls heap use every 50 ms during the trace.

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
