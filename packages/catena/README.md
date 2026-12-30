<p>
  <a href="#try-it">
    <img src="images/hero.webp" width="100%" alt="Catena: Where the dots get connected. A glowing chain of salps swims over a sea of cards and wires, and its last links become cards of a Minecraft entity.">
  </a>
</p>

# Catena

**It draws the cards and wires, and lets you move them.**\
What they mean is up to the app around it, like Salp.

[**Try it**](#try-it) ·
[How fast](#fast-however-large-it-gets) ·
[How it works](docs/how-it-works.md) ·
[Pegea](../pegea/README.md) ·
[Salp](https://github.com/salpland/salp)

> [!NOTE]
> Catena draws the graphs inside Salp and isn't on npm. Its name is Latin for _chain_, and chains are how salps swim.

![Components, events and component groups of Minecraft entities as cards with wires, and a small map of the whole graph in the corner](images/entities.webp)

_One graph with 4,788 cards, drawn with WebGPU. The blue frame on the small map shows how much of it you see here._

## Fast, however large it gets

A 120 Hz screen gives the whole application 8.33 ms per frame. With 4,800 cards
and 7,680 wires, the graph uses **1.42 MB of JS heap and backing storage** with
WebGPU and 1.32 MB with the DOM. Both renderers together download in **26.1 KiB gzip**.

On one busy Mac, the main thread worked for 0.3 to 0.4 ms on a typical frame of
a pan with WebGPU and 0.54 ms with the DOM. With every card on screen, a pan
took the DOM 0.45 ms per frame, and entering that overview 5.2 ms at worst
instead of 106 ms. A few frames still take longer than 8.33 ms: some cold opens,
and about one frame per run when dragging in the DOM overview or leaving it.
See the [measurements and limitations](docs/how-it-works.md#every-frame-on-the-4800-card-graph)
for the fixtures, run counts and before/after results.

## It only works on what changed

<p>
  <img src="images/flow.svg" width="100%" alt="Catena keeps a graph of 4,800 cards in arrays. Moving a card sends only its 24 bytes, and its wires follow. Moving the camera sends no card again. WebGPU draws the graph, or the DOM on phones, Linux and in older browsers.">
</p>

The GPU keeps the card data and a list of nearby cards and wires. Moving one card inside the current margin updates 24 bytes of card data. The shader looks up the wire ends. Panning or dragging beyond the margin rebuilds the list.

Without WebGPU, the DOM draws the same graph. It only has elements for the cards you can read, and reuses them for others. From further away, a canvas draws all cards. [How Catena works](docs/how-it-works.md) walks through the parts.

## Small, but all there

- **Wires that help.** Pull one from either end, and the pins it can go to light up. Drop it on a card, and it finds the right pin.
- **Cards in frames.** Drag a frame and everything in it comes along, or collapse it and its wires end at the frame.
- **Everything for getting around.** Select with a rectangle, snap to the grid, pinch to zoom and jump with the small map.
- **Your rules.** Catena knows nothing about Minecraft. What a pin means and what a new wire does is up to you.

A few things are missing: you can't put comments on the canvas or bend a wire with extra points. Screen readers find the names on the screen when the DOM draws, but can't move from card to card. And nobody has tried it on a real touch screen yet.

## Try it

The best place is Salp's flow editor. [Set up the repository](../../CONTRIBUTING.md#set-up), then run this from its root:

```sh
pnpm dev
```

Open <http://127.0.0.1:3000>, pick an entity from a behavior pack and choose **Open Flow Editor**. [Flow Studio](../../apps/site/content/docs/2.app/3.studios/4.flow-studio.md) shows what you can do there.

To see the large graph, let the benchmark take pictures of it. This needs Chrome or Edge, and no window opens:

```sh
pnpm install
pnpm -C packages/catena bench:browser --pictures=/tmp        # WebGPU
pnpm -C packages/catena bench:browser --pictures=/tmp --dom
```

It also prints all the numbers, and fails if one is over its limit in [`bench/limits.json`](bench/limits.json). Add `--rounds=5` for numbers you can trust, and run it alone.

A few lines put a graph on a page of your own in this repository:

```ts
import { Graph, GraphView, heightOf, leftPin, rightPin, rowBits } from '@salpland/catena'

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

Call `prepareGraph(font, true)` when your code has loaded, long before the first graph opens. It has the GPU compile its programs and draw the letters, so that opening a graph fits in a frame.

Later, change the graph and call `view.invalidate()`. The next frame draws whatever changed, however many changes there were.
