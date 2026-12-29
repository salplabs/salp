# Continuing Pyrosome from draft PR #84

Start from the current head of [PR #84](https://github.com/salplabs/salp/pull/84), branch `t3/evaluate-voxel-renderer`. The interactive scene cutover is `2a4ebf13`. Check the live head and working tree before editing. Preserve follow-up commits and push ordinary commits to the draft as each slice passes. Keep hosted workflows disabled while the repository is private. Read [AGENTS.md](../AGENTS.md) and the [rendering plan](rendering-plan.md) first.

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

## 1. Close the size gap first

The [existing test](../packages/pyrosome/bench/size.test.mjs) measures 85,566 minified bytes and 38,136 gzip bytes across all Pyrosome entries and lazy chunks. The strict limit is **below 42,000 gzip bytes**. A separate measurement of every public CPU scene export was 9,450 gzip bytes with its dependencies. Building both together with shared chunks yielded **46,522 gzip bytes**. The combined build needs at least 4,523 bytes removed to pass the same limit. The current gate covers Pyrosome alone.

1. Reproduce the combined number by adding `scene: '../scene/src/index.ts'` to the existing test's input map relative to `packages/pyrosome`. Keep strict entry signatures, minification, both backends and independent Node gzip per chunk. Retain the renderer-only measurement for comparison. Add the combined guard once it passes. Keep the budget fixed and account for code moved between packages.
2. Start with a per-chunk breakdown. Compare `scene/src/nodes.ts` camera projection with `pyrosome/src/orbit.ts` and the matrix operations in `scene/src/transform.ts` with `pyrosome/src/spatial.ts`. Consolidate shared operations where representative traces improve. Check the actual consumers of compatibility methods, generic mesh raycasting, guide geometry builders and material wrappers before deleting anything. Look for repeated shader text in both backends.
3. Rebuild the IDE and standalone Actions report. Sum every emitted IDE JavaScript asset independently with Node gzip. At `37b83c88` the totals were 8,730,799 bytes raw and 2,892,334 gzip. At `2a4ebf13` they were 8,594,827 and 2,856,684. The release Actions script measured 1,378,715 and 426,067. Report host totals alongside the library gate.

## 2. Make browser checks reproducible

Extend [the browser harness](../packages/pyrosome/bench/browser.mjs) or add consumer-owned fixtures using the same browser utilities. The last Chrome checks used temporary scripts outside the repository. Do not rely on those files being present.

- Render an asymmetric textured cube in two poses. Compare complete WebGPU and WebGL2 frames, checking that the fixture draws visible pixels. Include mirrored transforms, transparency, clipped views and moving handles. Preserve the CPU regression cases in [scene.test.ts](../packages/scene/src/scene.test.ts).
- Force WebGPU device destruction and WebGL2 loss and restoration. Paint two adjacent rectangles during a frame and compare the result with a full upload. Exercise a second consumer lagging by one revision, a geometry drag, undo and cancellation. Check that the latest pixels and pose survive without rebuilding the camera. Repeat with antialiasing on and off.
- Extend loss coverage to particle playback, gallery cells, captures, terrain region replacement and removal, texture sets, and embedded site views. Verify that closing a pending preview releases buffers, images and listeners. Exercise real WebGL2 fallback when WebGPU initialization fails.
- Run a background edit with two subscribers, invalid JSONC followed by a repair, an edit during dispatch and an older asynchronous completion arriving last. Verify a single parse per revision, no stale publication and bounded retention after close.

## 3. Measure frame pacing and allocations on hardware

Run on a display reporting 120 Hz or faster. Log OS, GPU, backend, resolution, device pixel ratio, antialiasing, fixture, warmup and duration. Save raw frame intervals, CPU submission and GPU timing where supported. Report p50, p95, p99, missed refreshes, input-to-visible latency, cold start, peak and post-close heap, typed-array bytes, GPU bytes and upload volume. Count intervals above 8.33 ms separately from missed refreshes. The existing headless particle run reported 16.7 ms p95 frame intervals and cannot establish 120 Hz.

Exercise orbit and editing on 10,000 cubes, animation with multiple passes, continuous paint, 10,000 changing particles, simultaneous model and particle edits, terrain movement and a background document update. Compare against the same fixtures on the preceding commit. Profile the worst trace before changing the layout. Inspect repeated hierarchy walks in `nodes.ts`, the full rig scan in `rig.ts`, controller pass construction and guide resubmission. Prefer indexed dirty ranges and borrowed storage when a trace justifies them. Verify output and memory after each change.

## 4. Finish deletion and visual acceptance

The sole direct Three.js dependency is the site's offline [Pegea hero generator](../apps/site/scripts/pegea-hero/scene.mjs), invoked by [draw-readme-art.mjs](../apps/site/scripts/draw-readme-art.mjs). Preserve its deterministic source, lighting, bloom, output dimensions and regeneration workflow. Compare before and after images before removing the site dev dependency and regenerating the lockfile. Audit notices, manifests, built output and the remaining historical names in editor bindings.

Use owned fixtures and controlled Bedrock captures with recorded release, graphics mode, camera, tint, lighting and time. Compare UV orientation, winding, ambient occlusion, cutout thresholds, blended order, emissive layers, item transforms and particle motion. Backend agreement is a separate check. Document missing reference captures and hardware limitations explicitly. Keep the draft open until the user decides to advance it.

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

Also run `pnpm -C <owner> typecheck` for affected owners, `pnpm exec vp check <paths>` and `git diff --check`. Update this handoff and the PR body with the measured commit, remaining gaps and links to reproducible fixtures.
