# Catena

**The graph that draws inside Salp's flow editor.** Named after _Catena_, a salp that swims in long chains.

A graph of 4,800 cards and 7,700 wires pans, zooms and drags with less than a millisecond of work per frame, and a 120 Hz screen leaves 8.3. The graphics card draws it, or the DOM where there is no WebGPU.

## Use it

```ts
import { Graph, GraphView, rowBits } from '@salpland/catena'

// Colors for kinds of nodes, types of pins and styles of wires are in the theme, by number.
const graph = new Graph()
const card = graph.addNode(0)
graph.setRowCount(card, 2)
graph.setRow(graph.firstRow[card], graph.strings.id('demo:born'), 0, rowBits(1, 1))
graph.moveNode(card, 0, 0)

const view = new GraphView(graph, {
  legalTypes: () => 1 << 1,
  connect: (from, to) => graph.connect(from, to, 0)
})
view.setTheme(theme)
parent.append(view.element)
view.measure()
await view.useGpu() // Leave this out to draw with the DOM.
```

Change the graph and call `view.invalidate()`. The next frame draws whatever changed, however many changes there were. Catena knows nothing about Minecraft: what a pin means, and what a new wire does, is up to the host.

## How it works

- **The graph is numbers in arrays.** Nodes, rows, pins and wires are indexes. `box` has four floats per node, and pin `row * 2 + side` belongs to a row, so nothing has to be looked up. A graph of 4,800 cards takes 2.5 MB with everything around it.
- **The graphics card has the same arrays.** A change writes down which slot changed, and only that slot is uploaded. Moving a card uploads 24 bytes, and its wires follow, because the shader reads where their ends are.
- **Events only write down where the pointer is.** The next frame does the work once.
- **Text is laid out when a card is seen for the first time.** Glyphs are drawn once per size, and a zoom scales the last size until the next one is ready.
- **The DOM reuses its elements.** It has as many cards as are visible, and moves them.

| File           | What it does                                                               |
| -------------- | -------------------------------------------------------------------------- |
| `graph.ts`     | The data, and who wants to know what changed                               |
| `geometry.ts`  | What is at a point or in a rectangle                                       |
| `view.ts`      | Pointers, wheel, camera and selection                                      |
| `scene.ts`     | Everything on the screen besides the graph, and what a surface has to draw |
| `gpu/`, `dom/` | The two surfaces                                                           |
| `minimap.ts`   | The small map in the corner                                                |

## Check the speed

```sh
pnpm -C packages/catena bench:browser --rounds=3
pnpm -C packages/catena bench:browser --rounds=3 --dom
```

This opens a browser without a window and fails if something is slower than in `bench/limits.json`, or if a closed graph leaves memory behind. The tests check that the engine stays below 25 KB.
