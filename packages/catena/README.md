<p>
  <a href="#demo">
    <img src="images/hero.webp" width="100%" alt="Catena: Where the dots get connected. A glowing chain of salps swims over a sea of cards and wires, and its last links become cards of a Minecraft entity.">
  </a>
</p>

# Catena

Salp's graph canvas. It draws nodes and wires and handles moving, selecting and connecting them. The host defines what nodes and pins mean. It isn't published to npm. See [how it works](docs/how-it-works.md).

![Components, events and component groups of Minecraft entities as cards with wires, and a small map of the whole graph in the corner](images/entities.webp)

_A graph with 4,788 nodes, rendered with WebGPU._

## Performance

With 4,800 nodes and 7,680 wires all visible, every frame stays below 8.3 ms (120 Hz). A typical frame while panning takes about 0.5 ms of main-thread time, and the graph uses less than 2 MB of memory. Both renderers together are a 25 KB download.

<p>
  <img src="images/flow.svg" width="100%" alt="Catena keeps a graph of 4,800 cards in arrays. Moving a card sends only its 24 bytes, and its wires follow. Moving the camera sends no card again. WebGPU draws the graph, or the DOM on phones, Linux and in older browsers.">
</p>

The GPU stores the node data and a list of nearby nodes and wires. Moving a node uploads 24 bytes, and the shader derives the wire ends. Without WebGPU, the DOM renders nodes at a readable size and a canvas draws the rest.

## Features

- Connecting pins from either end, with compatible pins highlighted. Dropping a wire on a node selects the matching pin
- Frames that move with their nodes and can be collapsed
- Rectangle selection, grid snapping, pinch zoom and a minimap

Not supported: comments, wire waypoints, and screen reader navigation between nodes. Screen readers only find visible names with the DOM renderer. Touch input is untested on real devices.

## Demo

[Set up the repository](../../CONTRIBUTING.md#set-up), run `pnpm dev`, open <http://127.0.0.1:3000>, select an entity of a behavior pack and choose **Open Flow Editor**. See the [Flow Studio docs](../../apps/site/content/docs/2.app/3.studios/4.flow-studio.md).

The benchmark can save screenshots of the large graph. It needs Chrome or Edge and runs headless:

```sh
pnpm -C packages/catena bench:browser --pictures=/tmp        # WebGPU
pnpm -C packages/catena bench:browser --pictures=/tmp --dom
```

## Usage

```ts
import { Graph, GraphView, heightOf, leftPin, rightPin, rowBits } from '@salplabs/catena'

const graph = new Graph()
const names: string[] = []
const EVENT = 1 // A type of pin

function addCard(name: string, x: number, y: number) {
  const card = graph.addNode(0)
  graph.setRowCount(card, 1)
  names[card] = name
  graph.setRow(graph.firstRow[card]!, rowBits(EVENT, EVENT))
  graph.sizeNode(card, 240, heightOf(1))
  graph.moveNode(card, x, y)
  return graph.firstRow[card]!
}

const ageable = addCard('minecraft:ageable', 40, 40)
const growUp = addCard('minecraft:ageable_grow_up', 380, 120)
graph.connect(rightPin(ageable), leftPin(growUp))

// Only asked for rows on the screen. Call `graph.rewrite(card)` when a text changes.
const texts = { label: (row: number) => names[graph.nodeOfRow(row)]!, detail: () => '' }
const view = new GraphView(graph, texts, {
  legalTypes: () => 1 << EVENT,
  connect: (from, to) => graph.connect(from, to)
})
view.setTheme({
  // Nodes, pins and wires refer to these by number. Pin type 0 means no pin.
  kinds: ['#0ea5e9'],
  pins: ['', '#f59e0b'],
  wires: ['#f59e0b'],
  dashed: [false],
  font: 'system-ui',
  card: '#1e2128',
  header: '#262a33',
  border: '#3a404c',
  text: '#eef0f4',
  muted: '#a3abba',
  accent: '#4c9ffe',
  warning: '#f87171',
  grid: '#2b303a'
})
document.body.style.height = '100vh' // The view fills its parent.
document.body.append(view.element)
view.measure()
await view.useGpu() // Leave this out to draw with the DOM.
```

Call `prepareGraph(font, true)` when the code has loaded, before the first graph opens. It compiles the GPU programs and renders the glyphs, so that opening a graph fits into a frame.

After changing the graph, call `view.invalidate()`. The next frame draws all changes.
