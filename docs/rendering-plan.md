# Pyrosome and the Three.js migration

The goal is to make editing and movement feel immediate at 120 Hz, reduce resident memory and shipped bytes, and make previews a better predictor of Minecraft Bedrock output. The target is WebGPU first with WebGL2 support across every surface.

## Implementation checkpoint

See the [renderer handoff](pyrosome-handoff.md) for paired measurements, limitations and validation commands.

After #106, complete ordered axis boxes use a 128-byte device record on both backends. The compiler retains its editable CPU columns. A view can recover the ordinary indexed path when a material split, a transform or writable UV access requires it. Picking and sparse updates work against the same source. The 50,000-cube Studio fixture uses 6,449,144 bytes of geometry and pose storage, down from 48,049,000. The separate bounds index takes 77,520 bytes.

The compiler now verifies finite position extrema at vertex precision while compiling complete axis boxes. This avoids rereading all positions and normals on the first drag. The browser guard limits the first edit of the 50,000-cube Studio fixture to 4 ms. Unsupported geometry still needs validation.

Moving particles stream 12 bytes per instance when all other attributes match, 36 with variable extents or colors, and 68 for arbitrary orientation and UVs. A producer with proven common attributes can submit a 56-byte header and the sorted centres directly. Camera fitting can use the same stream. A caller requesting mutable `.data` materializes the interleaved record and opts that batch into continued updates. Track the original mutable benchmark alongside the direct stream and the complete effect simulation. For large mutable batches the renderer can allocate a stable 17-float view in Wasm memory. A 280-byte SIMD function validates the bit patterns and gathers sorted XYZ in one traversal. Honor the array offset and length. The backing buffer also contains staging space and cannot be detached. Small arrays, external streams and unavailable SIMD use JS. Budget Wasm pages explicitly because CDP omits them from backing storage.

GL can draw coplanar runs of sixteen adjacent solid faces using the outer corners. Identical section, projection, size, material and constant AO are required. The original texture remains available for subranges, edits and the general shader. This saves vertex and raster work at the cost of 6.25% more shared index storage. In the combined scene both elapsed queries can include GPU scheduling. Even a terrain clear can be timed while the model is drawing. Keep both queries and compare complete frames.

The production build resolves device constants and compacts shaders without grouping chunks. The independently compressed renderer and scene distribution is 43,907 bytes gzip. Keep the 32,000-byte target open. The combined GL view still exceeds the 6 ms GPU budget. Literal controller passes can now be borrowed across draws. Public snapshots keep independent columns. Particle sorting repairs numeric active indices before reading objects in draw order.

Pyrosome owns the native WebGPU and WebGL2 backends. Run `pnpm -C packages/pyrosome size` to measure each minified chunk independently with Node gzip, including both backends and all public entries. Renderer-only without build specialization takes 37,306 gzip bytes. The [distribution](../packages/pyrosome/vite.config.mjs) with all scene exports must stay under 44,050 bytes. The renderer and historical grouped build each retain separate 42,000-byte gates. Hosts also ship model compilation, animation and simulation. The IDE now compiles a separate release Molang WASM asset as its module loads. Synchronous hosts retain the embedded compiler. The standalone Actions report enforces 1,536 KiB raw and 460 KiB gzip for its complete script. With release WASM, `visuals.js` fell from 1,311,883 bytes on merged main to 1,297,501 bytes and from 393,429 to 393,298 gzip bytes. Both comparisons use Node's default `gzipSync` settings. Vite's printed gzip estimate uses different settings.

In [paired measurements](pyrosome-handoff.md#third-pass-on-114) against merged main, desktop combined GL GPU p95 fell from 12.904 to 9.687 ms. Median GPU time rose from 7.896 to 8.469 ms. On the 6× CPU run mutable GL submission was nearly unchanged at 1.300 ms. The full frame still took 4.950 ms CPU p95. Measure small irregular pages separately before extending the strip proof. Keep testing the full two-context path, particle sort tails, allocations and 120 Hz presentation on real devices.

Pyrosome draws Model Studio, items, voxel worlds, particles, gallery cards, agent captures, variant thumbnails, feature model previews, texture sets, block model icons, landing page scenes and Actions previews. Gallery playback is capped at 30 Hz. Model Studio follows display refresh when active. Its variant grid shares an offscreen surface and copies each frame directly into a canvas.

World rendering keeps the packed terrain records from the mesher. WebGPU reads them from storage buffers and dispatches mip generation once per level across all newly uploaded layers. WebGL2 uses integer textures and multi-draw where available. Repeated models share one 28-byte-per-vertex shape across regions. A dense draw list owns the active batches. Cell edits upload the changed range. Small runs share a single merged shape per region.

At `b0ff143`, dynamic namespace imports retained the entire Three.js WebGL renderer. Restricting them to scene primitives and adding model viewport recovery in `7202ac5` reduced the sum of IDE JavaScript chunks from 9,442,402 to 8,870,331 bytes. Independently compressed chunks went from 3,048,175 to 2,908,821 bytes. These totals cover all emitted JavaScript, including lazy routes. The IDE build rejects the legacy renderer if it returns.

Model and voxel viewports rebuild GPU resources after device loss. Forced loss in Chrome for Testing preserved the model center pixel with antialiasing on and off and the voxel fixture's visible pixel count on WebGPU and WebGL2. During recovery the world retains the most recent region uploads, including replacements and removals.

Shared orbit controls and Model Studio’s transform handles now use native pointer input. Handles pick rays against segments and planes in normalized gizmo space without allocating picker meshes. With both controls replaced, the IDE emits 8,822,398 bytes of JavaScript and 2,899,835 gzip bytes.

Particle simulation uses Pyrosome affine transforms and has no production dependency on Three.js. Picking reads the position and size columns directly. Particle effects stream world-space poses directly to the shader. They borrow decoded RGBA images, read attachment transforms and need no scene nodes. Host visibility persists through texture replacement. The former `/three` entries are gone. Use `@salpland/particle-renderer` for particle playback and `@salpland/model-viewer/scene` for the model adapter.

The model viewport evaluates controller visibility and materials into reusable bone columns. The 2,048-bone controller benchmark averaged 0.0071 ms per draw evaluation and 0.1611 ms for an owned snapshot on the development machine. This excludes GPU and pose work. A pair of adjacent brush updates after forced device loss matched a full upload pixel for pixel on WebGPU and WebGL2 in Chrome with antialiasing both on and off.

At `2a4ebf13`, `@salpland/scene` replaced the remaining interactive Three.js host code. The IDE now rejects any Three.js module in its bundle. Compared with `37b83c88`, this saved 135,972 raw bytes and 35,650 gzip bytes across IDE JavaScript assets. The combined build of Pyrosome and all CPU scene exports measured 46,522 gzip bytes, above the 42,000-byte renderer budget. The site now draws its offline Pegea hero with WebGL2 and shared scene math. The 3840 × 1926 RGBA comparison with the previous generator had zero differing channels. The Three.js development dependency and lockfile entries are gone. Physical 120 Hz presentation, full recovery coverage and Bedrock reference comparisons remain unverified.

### Large scenes

[Browser traces and reproduction commands](pyrosome-handoff.md#complex-scene-measurements) cover one detailed Model Studio subject, worker startup, warm reopening, playback, drag and paint, sorted particles, streaming terrain with instanced block models and concurrent views with a background edit. Use the paired stress guard with the previous build. Report the old-build control spread alongside changes. Frame intervals from the headless browser describe a 60 Hz surface.

- The geometry worker accepts transferred Float64 box records with a byte for inherited and explicit mirror flags. It keeps custom bones on the original schema path. Shared controller definitions resolve literal resource names once.
- Large skeletons queue changed joints and update their descendants. Bone, visibility and geometry uploads use known dirty spans. Consumers missing earlier edits receive a complete refresh. Geometry, guides and particle attachments share the world traversal.
- One material on ordered quads can use compiler indices and derive picking order directly. A material split creates separate draw indices and lookup tables. A unique six-face cube can still cost 960 GPU bytes. The old entity pool and rig pages only served synthetic crowds. Voxel Studio uses its own instanced shapes and shares one GL frame buffer across programs.
- Billboard sorting uses stable radix passes followed by exact distance comparisons. Crowded buckets fall back to a bounded comparison sort. WebGPU batches with shared orientation and UVs upload those constants once. WebGL2 sends all 17 floats directly to avoid CPU packing. WebGPU terrain uses an instanced four-vertex strip per quad.
- The browser suite tests mirrored coverage, adjacent painting, a lagging viewport, undo and WebGL2 fallback. Device or context recovery uses the stress harness with `--loss`. WebGPU absence is silent. Initialization exceptions are reported once.

### From text edit to preview

Pegea reports edits to the canonical project document even when its tab is in the background. The listener tracks the unchanged prefix and suffix across the current batch. A frame reads the newest immutable revision once per path. Changes received during dispatch wait for the following frame. The project change bus carries lazy text and one shared JSONC parse promise. Delayed language-service overlays cannot replay a delivered revision.

Flow and previews both import `Tape` from `@salpland/json-source/tape`, extracted from [Catena](https://github.com/salpland/salp/pull/82) at `6a90f4c`. Both use `@salpland/columns` for interned strings and typed array growth. An `EditorDocument` owns one `SharedTape`, which its graph, forms and previews share, so each edit is read once. Only views that number entries allocate a column of `Tags`. While a view is open, the tape follows every edit. Otherwise it changes only when a preview asks, with the range that changed since the last frame. `Snapshot` collects what changed between two reads and rebuilds the affected members and ancestor path. A preview that asks for an older version than the tape has gets a full read of that text. Invalid drafts retain the last renderable geometry.

Linked geometry previews classify changes by bone, locator and cube. Ambiguous names, topology changes and large edits fall back to full compilation. Standalone and attached particle consumers share the event's parse. The integration test in `useIdePreviewServices.test.ts` edits a background Pegea document and verifies delivery and stale overlay suppression.

### Local measurements

Apple M1 Pro, Node 26.12.1, baseline `ffe7a8f`. Run `pnpm -C packages/model-viewer bench` for the CPU fixtures. Values are single-run means in milliseconds. Picking was rerun with `-t pick` after the final ray changes.

| CPU fixture                                                | Baseline | Updated |
| ---------------------------------------------------------- | -------: | ------: |
| 1,000 UV updates on 250 cubes including setup and disposal |   4.9582 |  0.6073 |
| Move one cube among 10,000                                 |   0.0086 |  0.0073 |
| Raycast among 10,000 cubes                                 |   0.3246 |  0.2601 |
| Open 10,000 cubes                                          |  43.6968 | 41.7563 |

Run `pnpm -C packages/json-source exec vp test bench --config ../../vite.config.ts --run --reporter=verbose -t '2,000 bones'` for the incremental parsing fixture. Alternating one numeric offset between one and four digits halfway through 2,000 bones averaged 0.0288 ms for Tape update and snapshot publication and 0.8658 ms for full JSON.parse. This excludes string creation, initial indexing, downstream compilation and presentation.

Run `pnpm -C packages/pyrosome bench:browser` with `CHROME_PATH` pointing to Chrome for Testing. Five fresh headless browser sessions alternated backend order. Each checked pixels, grew a single-instance buffer to 10,000 instances, warmed for 20 frames and timed 120 frames at 320×200. The stream was static and uploaded each frame with a moving camera. Median p95 submission was 1.3 ms on WebGPU and 0.4 ms on WebGL2. Median p95 animation frame intervals were 16.7 ms on both backends. Submission includes CPU-side upload and command recording. GPU completion, simulation, gallery canvas copies and physical 120 Hz presentation remain unmeasured.

The particle stream uses 68 bytes per allocated slot, down from 96. A two-particle static burst reserves 136 bytes for the CPU stream under the default cap. Rig transform and visibility payloads use 49 bytes per bone before row padding, down from 80. Repeated voxel model translations use six bytes per instance, down from 64. These are buffer layouts. Whole-process memory, installed size and visual agreement with Bedrock still need measurement.

The simulation arena uses 338 bytes of typed storage per reserved particle, down from 386. Keeping previous positions local to a single step removed 24 bytes per slot and three stores per update. Sweep probes reuse per-emitter scratch space. The nine sorting fixtures retained identical packed output across the spatial math and storage changes. At 5,000 particles the local CPU medians were 0.602 ms for coherent motion, 0.713 ms for camera jumps and 0.614 ms for churn.

At the earlier 362-byte checkpoint, in a separate Node stress fixture with 50,000 slots and forced GC, retained heap fell from about 56.5 MB to 0.1 MB before acquisition and from 56.9 MB to 20.5 MB after acquisition. ArrayBuffers are accounted separately. The two-emitter fixture (500 particles each) averaged 0.6250 ms per advance versus 0.6866 ms before the arena change. Repeated resets rose from 1.4231 to 1.4486 ms. These are local observations without statistical significance testing.

Controller entries bind to shared clip slots on first activation. Requests returned by `EntityRuntime.tick` are borrowed until the next tick. Consumers that retain values across frames must copy them. Run `pnpm -C packages/model-viewer bench -t 'controller playback'` for 16 controllers sharing an idle clip with 16 independent walk clips. The local means were 1.6 µs with history and 1.0 µs without. In a separate Node comparison of the same fixture, median time per tick across nine 10,000-tick batches fell from 3.38 to 1.98 µs with history enabled. This excludes bone sampling and rendering.

Interactive model history grows in 24-frame pages up to 600 frames. Playback-only hosts can omit pose and debugger recording. On 10,000 cubes the nearest-face query averaged 0.1862 ms. This measures the CPU query alone. The former synchronous GPU readback was not timed.

## What to take from PR #76

[The editor replacement](https://github.com/salpland/salp/pull/76) at `843fdc6` established the design and measurement approach. The Catena base now includes Pegea. Pyrosome uses the shared `@salpland/gpu` connection and the browser benchmark runner from `@salpland/pegea/bench`. The latter is a development dependency.

Follow its more important precedent of measuring an entire action, changing callers that dominate the cost and checking in [separate limits](https://github.com/salpland/salp/blob/843fdc6/packages/code-editor/bench/limits.json) for each backend. Report slower paths, background work and differing features. Its headless timings do not establish physical 120 Hz presentation.

## 1. Establish the baseline before changing contracts

Pin the reference commit, fixtures, random seeds, input traces, camera paths, fixed simulation clock, render distance, pixel dimensions, antialiasing and quality. Keep a reproducible build of the old revision outside shipped packages. Extend the existing model-viewer compiler, renderer and workflow profiles, editor-model preview bench, particle-renderer bench and Voxel Studio geometry and queue benches. Add a browser runner and limits under the owning render package and IDE interaction scenarios under the IDE. No root tooling or hosted workflows.

Proposed starting workloads follow. Calibrate them against representative projects before optimization, then freeze counts and publish the fixture manifest. Label stress tests separately.

| Surface                            | Normal interactive trace                                                                                                  | Stress and correctness trace                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Models                             | Orbit a 2,000-cube fixture, animate, hover faces, drag a bone or cube, resize, scrub a keyframe and edit UVs              | 10,000 cubes, deep rigs, mirrored scales, polygon faces, layered translucency, topology changes and undo |
| Particles                          | 10,000 live particles across emitters, move camera and attachment, edit curves and seek                                   | 100,000, heavy overdraw, mixed facing modes, spawn bursts, swaps and effect reload                       |
| Combined                           | Animated entity with attached effects, guides, selections and live property changes                                       | Switch documents during load, close and reopen, compare pose, depth and ordering                         |
| Structures and worlds              | Paint continuously across section boundaries, orbit a populated structure, fly a fixed route at the default view distance | Cold streaming, teleport, dense foliage, water, special blocks, large paste, pack reload and eviction    |
| Texture, item and preview surfaces | Paint a texture, adjust material lighting, rotate an item, scroll 12 visible previews                                     | High-resolution packs, 48 previews, repeated mount and disposal, transparent offscreen capture           |
| Hosts                              | Open IDE and desktop previews, site scenes and Actions previews from cold and warm starts                                 | Headless export, resize, DPR changes, hidden tabs, loss and restoration                                  |

Record workload specifics beyond counts, especially visible pixels, draw calls, effect complexity, section churn and texture bytes. Include simultaneous IDE activity such as draft persistence, diagnostics, inspector updates and source synchronization.

### Acceptance and reporting

- On a named 120 Hz reference machine, start at 1920×1080 physical pixels. Test native Retina/2× separately. Measure a real foreground display with presentation traces where available. A frame arrives every 8.33 ms. Proposed target for each normal 30-second trace is at least 99% of refresh opportunities met, p95 main-thread frame work ≤4 ms, p95 GPU work ≤6 ms and p95 input-to-visible feedback ≤16.7 ms. CPU and GPU overlap. Track queue depth too. These are engineering targets pending baseline, not guarantees on arbitrary hardware.
- Report p50/p95/p99, worst stalls, missed and consecutive missed refreshes, input-to-submit and actual presentation separately. Never infer GPU time from JavaScript submission or presentation from requestAnimationFrame alone. Use asynchronous GPU timing when supported. Mark unavailable measurements. Verify latency with platform tracing or high-speed capture where necessary.
- Run at least five fresh launches per variant, interleave old and new, separate first interaction, warm steady state and work after interaction. Record browser, GPU, OS, power mode and thermal conditions. Include Chromium, Safari/WebKit, Firefox, desktop WebViews on supported OSes and a constrained integrated GPU. Force both paths where available. Use real 60 Hz devices for compatibility at their cadence. Include phone smoke tests where the surface ships.
- Record JS allocations per frame/edit, GC pauses, retained heap, ArrayBuffers, WASM and native memory, peak staging bytes, uploaded bytes and estimated GPU allocations including attachment samples, mipmaps, alignment and spare capacity. Track shared buffers once. Compare after repeated open/close, travel and undo cycles. Require bounded residency, release after disposal and no steady-state allocation proportional to visible objects.
- Measure raw and Brotli production chunks per entry, initial load and deferred chunks, both backends together, installed desktop resources and packaged Actions output. Count shared chunks once per product. Compare like-for-like release builds. Require net size reduction for the complete replacement and report each regression separately.
- Check deterministic counts, bytes, disposal and bundle ceilings locally. Set per-backend timing and memory limits from reproducible runs on named hardware. Store raw results and variability alongside the comparison. A timing miss requires profiling and an explicit decision before rollout. Never average away a slow surface, silently lower quality or remove features to pass.

## 2. Establish ownership and the critical path

Create a narrow `@salpland/pyrosome` package with independently importable math, device/surface, camera/input, resource, material, draw and picking modules. Keep Solid, IDE registration, document state, file parsing and Molang outside it. Use existing math where suitable and measure the incremental cost of any dependency. Keep the model compiler, animation semantics and particle simulation with their owners. Keep greedy meshing in Rust and streaming policy in Voxel Studio. Extract reusable terrain drawing from the IDE without making the renderer import IDE code.

Replace public Three types, including `Object3D`, materials, cameras, textures and both `/three` exports. Use small contracts for compiled geometry, pose views, attachment transforms, texture handles, camera state, hit results and explicit resource lifetimes. Document coordinate conventions, handedness, units, projection depth, winding, pixel origin, alpha and color encoding. Convert at boundaries. Migrate each caller with its owner. No permanent facade imitating Three.js.

Trace one edit from input through document mutation, invalidation, compile, simulation, culling, upload and presentation. Maintain authoritative edit ordering and undo. Coalesce only replaceable visual states. Apply local drag feedback immediately, retain every brush segment and commit the exact final value. Update only affected ranges in preview, inspector and source. Keep full serialization, diagnostics and draft writes out of the frame where possible without sacrificing recovery. If transport dominates, change Rust, WASM and protocol consumers together, regenerate wire types and verify version and cancellation behavior.

### Data layout rules

- Resolve strings, aliases and sparse external keys at load or mutation boundaries. Use dense integer slots and contiguous active lists inside measured hot loops. Separate stable external handles from movable storage. Test stale handles, generation wrap, deletion, remapping and maximum capacity.
- Split columns by access pattern. Keep fields consumed together contiguous. Try bit packing only after proving bounds and measuring decode cost. Specify unsigned operations, overflow behavior, alignment and shader round trips. Retain maps for sparse lookup when cheaper.
- Reuse typed scratch space, draw lists, upload ranges and sort buffers. Track active length separately from capacity. Bound growth and reclaim overflow pages. Avoid per-frame closures, object snapshots, array spreads and reactive notifications in inner loops. Profile each change against its original trace.
- Start independent document reads, resource resolution, backend loading and pipeline compilation together when dependencies allow. Bound decode and upload concurrency by bytes. Cancel stale work on navigation, close or pack change, and release late arrivals. Move work to workers only when transfer and synchronization costs justify it.

## 3. Prove the design with one complete vertical slice

Start with an animated textured model, one attached particle emitter, orbit controls, an editor selection and a live transform edit. Draw the same fixture in an interactive viewport and offscreen with both backends. This tests the hardest shared boundaries early. Keep the reference implementation in a separate build for comparisons.

- Share a WebGPU device and immutable resources within a compatible host. For WebGL2, share a context for compatible gallery/offscreen work and account for duplication across isolated contexts. Keep mutable view state local. Release on last owner and rebuild from source descriptors after loss.
- Use one scheduler per host. Process input and high-priority edits first, advance simulation once per clock, update dirty transforms, cull, upload, draw and schedule bounded background work. Render static views on demand, pause hidden views, prioritize the focused surface and avoid unbounded frames in flight.
- Probe required capabilities, compile only needed pipelines, and load fallback code lazily. Test missing adapters, shader failures, device loss and WebGL context restoration. Switch canvas when context type changes, preserving focus, pointer handling, camera, selection and playback. Bound retries and show a useful unavailable state if both fail.
- Share material semantics, packed layouts and test vectors across WGSL and GLSL. Permit distinct submission paths. Test depth, alpha, color conversion, texture edges, picking IDs and render order. Measure the cost of shader duplication before adding tooling.
- Exit when the combined trace works on both paths, recovery is reliable and measured bytes, latency and fidelity support scaling the design. Revisit the largest measured bottleneck before expanding.

## 4. Migrate by workload

### A. Particle renderer and particle editor

Preserve the typed columns in `arena.ts`, deterministic seeds, Molang, attachment semantics, event order, inspection and seeking. In `emitter.ts`, replace per-particle 4×4 matrix expansion plus color and UV floats (96 bytes per slot) with mode-specific streams. Start with position, size, rotation and shader-facing billboards. Use full orientation and precision where required. Keep constant UV and tint per batch where possible. Validate HDR color, flips, negative scale and animated UVs before quantizing. Upload active changed spans and compare actual bytes and shader time. Preserve transparent order across emitters. Measure simulation, sorting, packing and overdraw independently.

Migrate preview mount, gallery, traces, handles, guides and agent previews. Overlap independent startup work in `particlePreviewMount.ts`. Preserve the existing gallery's shared rendering and visibility tracking. Test edit, pause, replay, seek, attachment, disposal and burst traces.

### B. Models, animation and editor tools

Build on compiled face tables, cube patches, material ranges, rigid one-bone skinning and existing spatial indices. Replace bone objects with parent indices, traversal order, local and world transform columns, visibility data and dirty subtree ranges. Resolve animation channels and locators into slots when bindings change. Compare incremental propagation with linear full-pose evaluation for dense animation. Upload only changed rig ranges. Preserve inverse binds, pivots, locators, polygon geometry, item transforms and transparent sorting.

Retain exact CPU hit tests for immediate interactions where fast. Compare them with asynchronous ID picking for hover against today's synchronous 1×1 readback in `gpuPicker.ts`. Discard results from stale camera, pose or pointer revisions. Verify edge hits, hidden faces, drag capture, snapping, undo, resize, UV painting and screen-space gizmo size. No forced GPU synchronization in continuous movement.

### C. Terrain, structures and world streaming

Port the current raw WebGL2 terrain path first. Preserve 16-byte quad records, greedy AO-aware merging, section visibility, texture arrays, arena reclamation, multi-draw and its loop fallback, fades and LOD. Feed the same records into WebGPU storage buffers. Compare indexed drawing with procedural expansion including vertex cost. Test GPU culling or indirect draws only against a measured CPU submission bottleneck.

Profile `voxelTerrain.ts` section traversal, fade membership and distance order. Preserve existing numeric IDs. Test dense active lists and reusable sort storage. Replace translation-only instance matrices with bounded local coordinates. Trace ownership from Rust through `RegionUpload` to atlas refresh before eliminating retained copies. Preserve reload and recovery. The current 2 ms queue can overrun on one large upload. Split preparation into bounded pieces, prioritize visible edits, cancel superseded work and publish complete sections atomically. Measure queue age and time to full detail so work cannot simply be deferred indefinitely.

### D. Texture sets, items, other hosts and exports

Port texture-set lighting, normal, height, MER/MERS and emissive behavior, sprite extrusion, block icons, item transforms, thumbnails and transparent capture. Replace OrbitControls with shared tested navigation for mouse, touch, keyboard and orthographic views. Migrate IDE agent and offscreen previews, site model and effect scenes, Actions models, particles and ground. Verify projection, compositing, resize, deterministic capture readiness, image dimensions, alpha and headless fallback. Keep terrain and editor-only code out of lightweight embeds.

## 5. Validate the Bedrock appearance throughout

Before changing shading, capture current output for regression tests. Separately establish a named Bedrock release, graphics mode, pack and controlled reference captures using owned fixtures. Record camera, time, light, tint and graphics settings. Without matching captures, label fidelity unverified. Keep editor overlays independent from preview shading.

Start with pixel sampling, face UVs, winding, directional shading, AO, cutout thresholds, blended order, emissive layers, entity lighting and item presentation. Calibrate biome tint, block/sky light and fog where source data exists. Identify missing world data explicitly. Keep texture-set preview lighting separate. Avoid adding unrelated weather or simulation features.

Compare both backends against each other, the previous renderer and the game references. Use exact IDs and numeric pose/UV tests, image comparisons with narrow edge tolerances and human review of motion, shimmer, depth and transparency. Document intentional visual changes. Never use a new renderer's own output as evidence of game accuracy.

## 6. Cutover and deletion

For each slice run focused owner tests, directly affected consumer tests and typechecks, then affected browser traces and visual checks. Use pnpm for web packages. Run Rust checks only for changed owners and contracts, including the desktop Send check for service async changes. Validate final cross-product builds locally. Keep GitHub Actions disabled.

Remove old implementations, public Three exports, examples imports, controls, test doubles, benchmark dependencies, Vite aliases and dedupe entries, direct packages, type packages and stale notices. Regenerate the lockfile with the dependency change. Audit manifests, dependency graph, generated bundles and published entry points. Document breaking API replacements. Retain portable fixtures and baseline results without shipping the old runtime.

Deliver a per-surface comparison for both backends, hardware and quality settings, frame misses, edit latency, background completion, allocations, resident memory, cold startup, installed and transferred bytes, visual differences and untested configurations. Only claim 120 Hz on verified combinations. If a target is missed, retain the working path for that surface during development and profile the failing trace before final removal.
