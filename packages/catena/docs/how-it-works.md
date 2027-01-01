# How Catena works

Catena keeps card data separate from the list of things to draw.

- **The graph is numbers in arrays.** Nodes, rows, pins and wires are indexes. `box` has four floats per node, and pin `row * 2 + side` belongs to a row, so nothing has to be looked up.
- **Short cards pay for their actual rows.** Up to eight rows fit exactly. Larger ranges grow geometrically. Each family of columns grows in one allocation. Rows need five words per slot. Checking the ninth incoming link tells us whether a pin is busy.
- **Changes start at subscription.** `graph.watch()` returns an initial order flag and empty slot lists. Read the initial snapshot directly. Label edits invalidate text, pin state updates packed rows, and only node changes invalidate the minimap.
- **The two renderers use the same draw list format.** Card IDs come first, followed by wire endpoints and IDs. Include crossing curves even if both endpoints are outside. To find them, look at the piece of the curve between the upper and the lower edge of the view: most long wires pass far beside it. Camera movement and card displacement consume the 120-pixel margin. A group move consumes the largest displacement once. Repeated moves of one card accumulate.
- **The GPU keeps card columns.** A move normally updates 16 bytes of geometry and 8 bytes of state. The shader reads wire ends from those columns. One bit for every 32 rows says which pins to draw, so a card far away from the others does not have everything between them drawn.
- **Events only write down where the pointer is.** The next frame does the work once.
- **The graph has no texts.** Its owner answers `label(row)` and `detail(row)`, and is only asked for cards on the screen. `graph.rewrite(node)` says that the texts of a card are others now.
- **Text is laid out when a card is seen for the first time.** Glyphs are drawn once per size, and a zoom scales the last size until the next one is ready.
- **The DOM only has elements for cards that can be read.** They are used again for other cards and stay until the graph closes, because freeing many at once takes longer than a frame. Below a scale of 0.42, where rows are hidden, there are none: the canvas below draws the cards, with one path per color, because thousands of single rectangles cost several times as much. It uses the current path of the canvas: Chrome needs up to 17 ms to free `Path2D` objects of this size. Selected cards are drawn last. Two other cards that overlap from far away can show the wrong header on top.
- **Elements arrive in slices.** At most about 40 rows get theirs in one frame, those in the view first. Until then, the canvas draws the card. Frames are always on the canvas. When the camera rests, their names and those of far cards are put inside of the canvas element, where screen readers find them.
- **Moving the camera moves one layer.** Both canvases and all elements are in it, with 120 CSS pixels of slack on each side. It is drawn again when the view leaves it, above 1.25× or at rest.
- **The GPU gets ready before there is a graph.** `prepareGraph(font, usesGpu)` belongs where the code of an editor loads. It compiles the programs and draws the letters, 48 per frame. A graph that opens afterwards starts on the GPU at once, and the DOM does nothing. All graphs share the letters of a font. Without it, the DOM draws until the GPU is ready.
- **Hit testing reuses the draw list.** Nodes, pins and wires outside its guaranteed bounds or awaiting a geometry edit use a full scan. A connection edit records the lowest dirty wire ID. Only the suffix starting there needs rebuilding.

| File           | What it does                                                               |
| -------------- | -------------------------------------------------------------------------- |
| `graph.ts`     | The data, and who wants to know what changed                               |
| `geometry.ts`  | What is at a point or in a rectangle                                       |
| `view.ts`      | Pointers, wheel, camera and selection                                      |
| `scene.ts`     | Everything on the screen besides the graph, and what a surface has to draw |
| `shapes.ts`    | Rectangles and curves for a canvas, sorted by how they are painted         |
| `gpu/`, `dom/` | The two surfaces                                                           |
| `minimap.ts`   | The small map in the corner                                                |

## Test and measure a change

Run these in `packages/catena`. They open Chrome or Edge without a window.

| Command                                       | What it does                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `pnpm test`                                   | Tests, with a limit for the size of the engine                                                |
| `pnpm bench:browser --rounds=3`               | Average times and memory, against `bench/limits.json`. Also fails when a closed graph leaks   |
| `node bench/frames.mjs --rounds=3`            | The work of the main thread in every single frame, so an average can't hide a slow one        |

Add `--dom` to measure the DOM instead of WebGPU. The large graph in both has 4,800 cards and 7,680 wires.

The limits only go down. When a change doesn't fit, make the code smaller or faster.

## Tried and dropped

- **`Path2D` objects:** Chrome frees them in tasks of more than 10 ms, which shows as a late frame after a drag.
- **Native scrolling, or one layer as large as the graph:** both were slower than moving a layer with some slack.
- **Freeing card elements when they leave the screen:** many at once take longer than a frame.
