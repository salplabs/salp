import {
  FRAME,
  Graph,
  GraphView,
  Minimap,
  heightOf,
  leftPin,
  NONE,
  prepareGraph,
  rightPin,
  rowBits,
  SELECTED,
  type Texts,
  type Theme
} from '../../src/index'

/** The page that `bench/browser.mjs` drives. */
const theme: Theme = {
  kinds: ['#64748b', '#0ea5e9', '#8b5cf6', '#ec4899', '#6366f1'],
  pins: ['', '#f59e0b', '#8b5cf6', '#e5e7eb'],
  wires: ['#f59e0b', '#22c55e', '#ef4444', '#cbd5e1'],
  dashed: [false, false, true, false],
  font: 'system-ui, sans-serif',
  card: '#1e2128',
  header: '#262a33',
  border: '#3a404c',
  text: '#eef0f4',
  muted: '#a3abba',
  accent: '#4c9ffe',
  warning: '#f87171',
  grid: '#2b303a'
}
const TRIGGER = 1
const GROUP = 2

let graph: Graph
/** What the header of a card says, by its number. Other rows say what they are. */
let names: string[] = []
const texts: Texts = {
  label: row => {
    const index = graph.indexOfRow(row)
    return index ? `Property ${index}` : names[graph.nodeOfRow(row)]!
  },
  detail: row => {
    const index = graph.indexOfRow(row)
    return index ? `value ${(graph.nodeOfRow(row) * 7 + index) % 50}` : ''
  }
}
let view: GraphView
let cards: number[] = []
let map: Minimap | undefined
let expected = 0
let moved = 0

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

const numbers = new Int32Array(4096)
/** Always the same work. How long it takes says how fast the computer runs right now. */
function work(): void {
  let hash = 1
  for (let index = 0; index < 150_000; index++) {
    hash = Math.imul(hash ^ index, 16_777_619)
    numbers[(hash >>> 8) & 4095]! += hash
  }
}

function addCard(
  kind: number,
  name: string,
  rows: number,
  x: number,
  y: number,
  parent = NONE
): number {
  const node = graph.addNode(kind, 0, parent)
  graph.setRowCount(node, rows)
  const first = graph.firstRow[node]!
  names[node] = name
  graph.setRow(first, rowBits(TRIGGER, TRIGGER))
  for (let row = 1; row < rows; row++)
    graph.setRow(first + row, rowBits(0, row % 2 ? TRIGGER : GROUP))
  graph.sizeNode(node, 240, heightOf(rows))
  graph.moveNode(node, x, y)
  cards.push(node)
  return node
}

const element = document.getElementById('graph')!
const pointer = (type: string, x: number, y: number) =>
  view.element.dispatchEvent(
    new PointerEvent(type, {
      clientX: x,
      clientY: y,
      pointerId: 1,
      button: type === 'pointermove' ? -1 : 0,
      bubbles: true
    })
  )

/** Where a node is on the screen. */
const screenOf = (node: number): [number, number] => [
  (graph.box[node * 4]! + 60 - view.scene.x) * view.scene.scale,
  (graph.box[node * 4 + 1]! + 12 - view.scene.y) * view.scene.scale
]

let grabbed: [number, number] = [0, 0]
const actions: Record<string, (frame: number) => void> = {
  work,
  overview: frame => view.pan(frame % 10 < 5 ? 2 : -2, 0),
  pan: frame => view.pan(frame % 200 < 100 ? 7 : -7, frame % 200 < 100 ? 5 : -5),
  zoom: frame => view.zoom(frame % 60 < 30 ? 1.02 : 1 / 1.02, 700, 500),
  drag: frame =>
    pointer('pointermove', grabbed[0] + ((frame * 5) % 300), grabbed[1] + ((frame * 3) % 200)),
  hover: frame => pointer('pointermove', 200 + ((frame * 13) % 900), 200 + ((frame * 7) % 600)),
  select: frame => {
    view.selectNone()
    graph.setFlag(cards[(frame * 37) % cards.length]!, SELECTED, true)
    view.invalidate()
  },
  connect: frame => {
    const from = rightPin(graph.firstRow[cards[frame % cards.length]!]!)
    const to = leftPin(graph.firstRow[cards[(frame * 31 + 7) % cards.length]!]!)
    const wire = graph.findWire(from, to)
    if (wire === NONE) graph.connect(from, to, frame % 4)
    else graph.disconnect(wire)
    view.invalidate()
  },
  rename: frame => {
    const node = cards[(frame * 37) % cards.length]!
    names[node] = `event ${frame % 90}`
    graph.rewrite(node)
    view.invalidate()
  }
}

const bench = {
  isReady: true,
  nextFrame,
  /** What an app does when it has loaded the code of its editor. */
  prepare: (usesGpu: boolean) => prepareGraph(theme.font, usesGpu),
  async open(count: number, usesGpu: boolean): Promise<void> {
    graph = new Graph()
    cards = []
    names = []
    const columns = Math.ceil(Math.sqrt(count / 2))
    const frames = Math.ceil(count / 30)
    for (let index = 0; index < frames; index++) {
      const x = -700
      const y = index * 420
      const frame = graph.addNode(2, FRAME)
      graph.setRowCount(frame, 1)
      names[frame] = `demo:group_${index}`
      graph.setRow(graph.firstRow[frame]!, rowBits(GROUP, TRIGGER))
      graph.moveNode(frame, x, y)
      graph.sizeNode(frame, 280, 380)
      for (let row = 0; row < 4; row++)
        addCard(1, `minecraft:component_${row}`, 2, x + 20, y + 50 + row * 80, frame)
    }
    const events = count - cards.length - frames
    for (let index = 0; index < events; index++)
      addCard(
        3 + (index % 2),
        `demo:event_${index}`,
        2 + (index % 6),
        (index % columns) * 320,
        Math.floor(index / columns) * 220
      )
    for (let index = 0; index < count * 1.6; index++) {
      const from = cards[(index * 17) % cards.length]!
      // Most wires are short, as in a graph that somebody has put in order.
      const to =
        cards[
          index % 9
            ? (((index * 17) % cards.length) + 1 + (index % 5)) % cards.length
            : (index * 101) % cards.length
        ]!
      const row = graph.firstRow[from]! + (index % graph.rowCount[from]!)
      const type = graph.pinType(rightPin(row))
      if (type) graph.connect(rightPin(row), leftPin(graph.firstRow[to]!), index % 4)
    }
    view = new GraphView(graph, texts, {
      legalTypes: () => 1 << TRIGGER,
      connect() {},
      drawn() {
        map?.update()
      },
      moved(_, count) {
        moved = count
      }
    })
    view.setTheme(theme)
    element.append(view.element)
    if (usesGpu && !(await view.useGpu())) throw new Error('This browser has no WebGPU')
    view.measure()
  },
  look(scale: number, x: number, y: number): void {
    view.lookAt(x, y, scale)
  },
  fit: () => view.fit(false, false),
  // The original tall fixture reaches minimum zoom before all its frames fit. Keep it
  // for the original limits and also measure an overview with every card on screen.
  overview(): void {
    const { frameCount, order, nodeCount, box } = graph
    for (let i = 0; i < frameCount; i++) {
      const frame = order[i]!
      const x = -340 * (1 + Math.floor(i / 32))
      const y = (i % 32) * 420
      graph.moveNode(frame, x, y)
      for (let child = 1; child <= 4; child++)
        graph.moveNode(frame + child, x + 20, y + 50 + (child - 1) * 80)
    }
    let event = 0
    for (let i = frameCount; i < nodeCount; i++) {
      const card = order[i]!
      if (graph.parent[card] !== NONE) continue
      graph.moveNode(card, (event % 64) * 320, Math.floor(event++ / 64) * 220)
    }
    view.fit(false, false)
    const { x, y, scale, width, height } = view.scene
    for (let i = 0; i < nodeCount; i++) {
      const at = order[i]! * 4
      if (
        box[at]! < x ||
        box[at + 1]! < y ||
        (box[at]! + box[at + 2]! - x) * scale > width - 10 ||
        (box[at + 1]! + box[at + 3]! - y) * scale > height
      )
        throw new Error('Overview does not fit')
    }
    map = new Minimap(view, theme)
    map.element.style.position = 'absolute'
    map.element.style.inset = 'auto 10px 10px auto'
    element.append(map.element)
  },
  grab(count: number): void {
    const node = cards.find(card => {
      const [x, y] = screenOf(card)
      return x > 100 && y > 60 && x < 1000 && y < 800 && graph.parent[card] === NONE
    })!
    expected = count
    moved = 0
    view.selectNone()
    // Include the pressed card exactly once, even when it is among the last cards.
    for (let at = cards.length - 1; count > 1; at--) {
      const card = cards[at]!
      if (card === node) continue
      graph.setFlag(card, SELECTED, true)
      count--
    }
    graph.setFlag(node, SELECTED, true)
    grabbed = screenOf(node)
    pointer('pointermove', ...grabbed)
    pointer('pointerdown', ...grabbed)
  },
  drop(): void {
    pointer('pointerup', ...grabbed)
    if (expected && moved !== expected)
      throw new Error(`Dragged ${moved} cards instead of ${expected}`)
    expected = 0
  },
  pull(): void {
    const node = cards.find(card => {
      const [x, y] = screenOf(card)
      return x > 100 && y > 60 && x < 1000 && y < 800 && graph.parent[card] === NONE
    })!
    const pin = rightPin(graph.firstRow[node]!)
    const x = (graph.pinX(pin) - view.scene.x) * view.scene.scale
    const y = (graph.pinY(pin) - view.scene.y) * view.scene.scale
    pointer('pointerdown', x, y)
    pointer('pointermove', x + 180, y + 120)
  },
  async run(name: string, frames: number): Promise<void> {
    for (let frame = 0; frame < frames; frame++) {
      actions[name]!(frame)
      await nextFrame()
    }
  },
  // Count backing pixels separately from the JS heap. This excludes the minimap.
  async checkOverview(): Promise<void> {
    if (view.isGpu) return
    const canvases = view.element.querySelectorAll('canvas')
    if (view.scene.scale > 0.2 || !canvases[0]?.width) throw new Error('Expected a DOM overview')
    if (canvases[1]?.width) throw new Error('Empty overlay still owns a bitmap')
    view.lookAt(-760, -40, 1)
    await nextFrame()
    if (canvases[1]?.width !== canvases[0].width || canvases[1]?.height !== canvases[0].height)
      throw new Error('Zooming back in did not restore the pin bitmap')
  },
  cardCount: () => cards.length,
  counts: () => ({
    nodes: graph.nodeCount,
    wires: graph.wireCount,
    elements: document.querySelectorAll('*').length,
    isGpu: view.isGpu
  }),
  close(): void {
    map?.dispose()
    map = undefined
    view.dispose()
    cards = []
    names = []
    // Whatever is still in memory now is a leak.
    graph = undefined as unknown as Graph
    view = undefined as unknown as GraphView
  }
}

declare global {
  interface Window {
    bench: typeof bench
  }
}
window.bench = bench
