# How Catena works

| File               | Contents                                                 |
| ------------------ | -------------------------------------------------------- |
| `graph.ts`         | Graph data and change subscriptions                      |
| `geometry.ts`      | Hit testing                                              |
| `view.ts`          | Pointer and wheel input, selection and rendering         |
| `camera.ts`        | Viewport, zoom, fitting and animated movement            |
| `dragSelection.ts` | Selection snapshots, grid snapping and drag cancellation |
| `scene.ts`         | View state besides the graph, and the draw list          |
| `shapes.ts`        | Rectangles and curves for the canvas, grouped by style   |
| `gpu/`, `dom/`     | The two renderers                                        |
| `minimap.ts`       | The minimap                                              |

## Data

- Nodes, rows, pins and wires are indices into typed arrays. `box` has four floats per node. Pin `row * 2 + side` belongs to a row.
- Nodes with up to eight rows allocate exactly their rows, larger ones grow geometrically. Related columns share one allocation.
- The graph contains no text. The host returns it from `label(row)` and `detail(row)`, which are only called for visible nodes. Call `graph.rewrite(node)` when a text changes.
- `graph.watch()` returns empty change lists, so read the initial state directly. Label edits invalidate text, pin state updates packed rows, and only node changes invalidate the minimap.

## Rendering

- Both renderers use the same draw list: node IDs, followed by wire endpoints and wire IDs. It covers the viewport plus a margin of 120 pixels. Camera movement and node displacement consume the margin, and the list is rebuilt when it is used up. Moving a group counts once, by its largest displacement.
- Wires that cross the viewport are included even if both ends are outside. The test uses the part of the curve between the top and bottom edge, because most long wires pass beside the viewport.
- Pointer events only record the position. The next frame processes it.
- Hit testing uses the draw list for everything inside its bounds and a full scan otherwise. After a connection edit, only the list from the lowest changed wire ID is rebuilt.
- Text is laid out when a node first becomes visible. Glyphs are rendered once per size. While zooming, the previous size is scaled until the new one is ready.

### WebGPU

- The GPU stores the node columns. A move uploads 16 bytes of geometry and 8 bytes of state, and the shader reads the wire ends from there. One bit per 32 rows selects the pins to draw.
- Call `prepareGraph(font, usesGpu)` when the editor code loads. It compiles the programs and renders 48 glyphs per frame. Without it, the DOM renders until the GPU is ready. All graphs share the glyphs of a font.

### DOM

- Nodes have elements at a scale of 0.42 and above. Elements are reused and kept until the graph closes, because freeing many at once takes longer than a frame.
- At most about 40 rows get elements per frame, visible ones first. Until then, and below that scale, the canvas draws the nodes with one path per color. Single rectangles are several times slower. It draws into the current path, because Chrome needs up to 17 ms to free `Path2D` objects of this size.
- Selected nodes are drawn last. Other overlapping nodes can show the wrong header on top at a small scale.
- Frames are always drawn on the canvas. When the camera stops, the names of frames and small nodes are added inside the canvas element for screen readers.
- Camera movement transforms one layer that contains both canvases and all elements. It is redrawn when the viewport leaves the margin, above a scale of 1.25, and when the camera stops.

## Checks

Run these in `packages/catena`. The benchmarks run headless in Chrome or Edge.

| Command                            | Purpose                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------- |
| `pnpm test`                        | Tests, including the size limit                                                             |
| `pnpm bench:browser --rounds=3`    | Average times and memory compared with `bench/limits.json`, and leaks after closing a graph |
| `node bench/frames.mjs --rounds=3` | Main-thread time of every frame                                                             |

`--dom` measures the DOM renderer. The large graph has 4,800 nodes and 7,680 wires. Limits are never raised.

## Rejected approaches

- `Path2D` objects: Chrome frees them in tasks of more than 10 ms, which delays a frame after a drag.
- Native scrolling, or one layer with the size of the graph: slower than transforming a layer with a margin.
- Freeing node elements when they leave the viewport: freeing many takes longer than a frame.
