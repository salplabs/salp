# How Catena works

The one rule behind all of it: **a frame only sends what changed.**

- **The graph is numbers in arrays.** Nodes, rows, pins and wires are indexes. `box` has four floats per node, and pin `row * 2 + side` belongs to a row, so nothing has to be looked up.
- **The graphics card has the same arrays.** A change writes down which slot changed, and only that slot is uploaded. With more than 64 changed slots, one large upload covers them all, because it's cheaper than many small ones.
- **Wires follow their cards.** The shader reads where their ends are, so moving a card uploads 24 bytes: 16 for its place and size, and 8 for its look.
- **Events only write down where the pointer is.** The next frame does the work once.
- **Text is laid out when a card is seen for the first time.** Glyphs are drawn once per size, and a zoom scales the last size until the next one is ready.
- **The DOM reuses its elements.** It has as many cards as are visible, and moves them.
- **Finding a card looks at all of them.** Their boxes are next to each other in memory, so that's faster than keeping an index up to date.

| File           | What it does                                                               |
| -------------- | -------------------------------------------------------------------------- |
| `graph.ts`     | The data, and who wants to know what changed                               |
| `geometry.ts`  | What is at a point or in a rectangle                                       |
| `view.ts`      | Pointers, wheel, camera and selection                                      |
| `scene.ts`     | Everything on the screen besides the graph, and what a surface has to draw |
| `gpu/`, `dom/` | The two surfaces                                                           |
| `minimap.ts`   | The small map in the corner                                                |

## Test and measure a change

```sh
pnpm -C packages/catena test                       # tests, with a limit of 25 KB for the engine
pnpm -C packages/catena bench:browser --rounds=3
pnpm -C packages/catena bench:browser --rounds=3 --dom
```

The benchmark opens a browser without a window. It fails if something is slower than in `bench/limits.json`, or if a closed graph leaves memory behind. Only raise a limit as a decision of its own.
