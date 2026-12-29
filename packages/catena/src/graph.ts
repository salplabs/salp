import { grown, Strings } from '@salpland/columns'
import { Ranges, SlotSet } from './slots'

export { grown, SlotSet, Strings }

/**
 * A graph as flat arrays. A node, a row and a wire are numbers: the place of their data, which
 * stays the same for as long as they exist. The arrays have the layout the GPU reads, so an edit
 * uploads the numbers that changed, and nothing is converted.
 *
 * A card is a list of rows. The first one is its header. Each row can have a pin on both sides, so
 * a pin needs no data of its own: it is twice its row, plus one for the right side.
 */

export const NONE = -1

/** What a node is. The highest bits of {@link Graph.look}, next to its slot, so a pass over all nodes reads one array. */
export const SLOT_BITS = 18
export const SLOT_MASK = (1 << SLOT_BITS) - 1
const KIND_MASK = 15
export const FLAGS_SHIFT = SLOT_BITS + 4
export const LIVE = 1 << FLAGS_SHIFT
/** Contains other nodes and is drawn below all wires. */
export const FRAME = 2 << FLAGS_SHIFT
export const SELECTED = 4 << FLAGS_SHIFT
/** In a frame that is collapsed. Its wires end at the frame. */
export const HIDDEN = 8 << FLAGS_SHIFT
export const COLLAPSED = 16 << FLAGS_SHIFT
export const WARNING = 32 << FLAGS_SHIFT
/** Exists only as a reference, for example in another file. */
export const EXTERNAL = 64 << FLAGS_SHIFT

export const kindOf = (look: number): number => (look >> SLOT_BITS) & KIND_MASK

/** {@link Graph.row} has two numbers per row: its node and index, and what it shows. */
const INDEX_SHIFT = SLOT_BITS
const INDEX_MASK = 4095
export const MOST_ROWS = INDEX_MASK

/** The second number: the types of both pins, or 0 without a pin, and flags. */
export const PIN_TYPES = 32
const OUT_SHIFT = 5
export const LEFT_WIRED = 1 << 10
export const RIGHT_WIRED = 1 << 11
/** Starts a block of rows, for example a step. */
export const DIVIDED = 1 << 12
/** So many wires end at the left pin that only their ends are drawn. */
export const BUSY = 1 << 13
/** Up to this many wires at a pin are drawn as a whole. */
export const MOST_WIRES_SHOWN = 8
export const rowBits = (left: number, right: number, flags = 0): number =>
  left | (right << OUT_SHIFT) | flags

/** Wires keep how they look above the pin they start at. */
const PIN_BITS = 21
export const PIN_MASK = (1 << PIN_BITS) - 1

export const leftPin = (row: number): number => row * 2
export const rightPin = (row: number): number => row * 2 + 1
export const pinRow = (pin: number): number => pin >> 1
export const isRight = (pin: number): boolean => (pin & 1) === 1

/** In units of the canvas. */
export const HEADER = 30
export const ROW = 22
export const FOOTER = 6
export const FRAME_HEADER = 36

export const heightOf = (rows: number): number =>
  rows < 2 ? HEADER : HEADER + (rows - 1) * ROW + FOOTER

/** What a surface has to draw again. */
export class Changes {
  /** Nodes with another place, size or state. */
  readonly nodes = new SlotSet()
  /** Nodes with other texts, rows or pins. */
  readonly contents = new SlotSet()
  /** Rows whose packed GPU data changed, including vacated slots. */
  readonly rows = new SlotSet()
  /** The draw list is ordered. Only the suffix starting here can have changed. */
  firstWire = Infinity
  /** A node was added, removed or raised. */
  order = true
  /** Upper bound on displacement since the last frame, in graph units. */
  travel = 0

  get isEmpty(): boolean {
    return (
      !this.nodes.count &&
      !this.contents.count &&
      !this.rows.count &&
      this.firstWire === Infinity &&
      !this.order
    )
  }

  clear(): void {
    this.nodes.clear()
    this.contents.clear()
    this.rows.clear()
    this.firstWire = Infinity
    this.order = false
    this.travel = 0
  }
}

export class Graph {
  /** Left, top, width and height per node: whoever reads one of them reads them all. */
  box = new Float32Array(256)
  /** Kind and flags per node, and how high it lies. */
  look = new Int32Array(128)
  parent = new Int32Array(64)
  firstRow = new Int32Array(64)
  rowCount = new Int32Array(64)
  /** For the owner of the graph. */
  tag = new Int32Array(64)
  /** All nodes from the lowest to the highest. Frames are below everything else. */
  order = new Int32Array(64)
  nodeCount = 0
  frameCount = 0
  /** No node has a slot from here on. */
  nodeEnd = 0

  row = new Int32Array(512)
  label = new Int32Array(256)
  detail = new Int32Array(256)
  /** For the owner of the graph, usually where the row is in a file. */
  rowTag = new Int32Array(256)
  /** The first wire of every pin. */
  firstWire = new Int32Array(512).fill(NONE)

  /** Minimap readers need no lists of edits, only whether any node changed. */
  revision = 0

  /** The pins a wire starts and ends at. How it looks is above the first one. */
  wire = new Int32Array(256).fill(NONE)
  /** The next wire at the pin it starts at, and at the one it ends at. */
  nextWire = new Int32Array(256)
  /** Incoming wires can share a pin by the thousands. Keep their predecessor for constant-time removal. */
  private previousIn = new Int32Array(new ArrayBuffer(256 * 4), 0, 128)
  wireTag = new Int32Array(this.previousIn.buffer, this.previousIn.byteLength)
  wireCount = 0
  wireEnd = 0

  readonly strings: Strings
  readonly #rows = new Ranges()
  #freeNodes: number[] = []
  #freeWires: number[] = []
  #level = 1
  readonly #watchers: Changes[] = []

  constructor(strings = new Strings()) {
    this.strings = strings
  }

  /** No row has a slot from here on. */
  get rowEnd(): number {
    return this.#rows.end
  }

  /** Collects what changes from now on. */
  watch(): Changes {
    const changes = new Changes()
    this.#watchers.push(changes)
    return changes
  }

  unwatch(changes: Changes): void {
    const at = this.#watchers.indexOf(changes)
    if (at >= 0) this.#watchers.splice(at, 1)
  }

  // Nodes

  addNode(kind: number, flags = 0, parent = NONE): number {
    const node = this.#freeNodes.pop() ?? this.nodeEnd++
    if (node > SLOT_MASK) throw new RangeError('The graph has too many nodes')
    if (node >= this.parent.length)
      this.#grow(Math.ceil(this.parent.length * 1.5), 11, [
        'box',
        'look',
        'parent',
        'firstRow',
        'rowCount',
        'tag',
        'order'
      ])
    this.look[node * 2] = node | (kind << SLOT_BITS) | LIVE | flags
    this.look[node * 2 + 1] = this.#level++
    this.box.fill(0, node * 4, node * 4 + 4)
    this.parent[node] = parent
    this.rowCount[node] = 0
    this.tag[node] = NONE
    if (flags & FRAME) {
      this.order.copyWithin(this.frameCount + 1, this.frameCount, this.nodeCount)
      this.order[this.frameCount++] = node
    } else this.order[this.nodeCount] = node
    this.nodeCount++
    this.#markNode(node, Infinity, true)
    return node
  }

  removeNode(node: number): void {
    this.setRowCount(node, 0)
    const at = this.order.indexOf(node)
    this.order.copyWithin(at, at + 1, this.nodeCount)
    this.nodeCount--
    if (at < this.frameCount) this.frameCount--
    this.look[node * 2] = 0
    this.#freeNodes.push(node)
    this.#markNode(node, Infinity, true)
  }

  isLive(node: number): boolean {
    return (this.look[node * 2]! & LIVE) !== 0
  }

  moveNode(node: number, left: number, top: number): void {
    const at = node * 4
    const { box } = this
    if (box[at] === left && box[at + 1] === top) return
    const x = box[at]!
    const y = box[at + 1]!
    box[at] = left
    box[at + 1] = top
    this.#markNode(node, Math.max(Math.abs(box[at]! - x), Math.abs(box[at + 1]! - y)))
  }

  sizeNode(node: number, width: number, height: number): void {
    const at = node * 4
    const { box } = this
    if (box[at + 2] === width && box[at + 3] === height) return
    // Texts are cut off at the width.
    if (box[at + 2] !== width) this.#markContent(node)
    box[at + 2] = width
    box[at + 3] = height
    this.#markNode(node)
  }

  setFlag(node: number, flag: number, isOn: boolean): void {
    const look = this.look[node * 2]!
    const next = isOn ? look | flag : look & ~flag
    if (next === look) return
    this.look[node * 2] = next
    this.#markNode(node, flag & (HIDDEN | FRAME | COLLAPSED) ? Infinity : 0)
  }

  setKind(node: number, kind: number): void {
    const look = this.look[node * 2]!
    const next = (look & ~(KIND_MASK << SLOT_BITS)) | (kind << SLOT_BITS)
    if (next === look) return
    this.look[node * 2] = next
    this.#markNode(node, 0)
  }

  hasFlag(node: number, flag: number): boolean {
    return (this.look[node * 2]! & flag) !== 0
  }

  setParent(node: number, parent: number): void {
    if (this.parent[node] === parent) return
    this.parent[node] = parent
    this.#markNode(node, Infinity, true)
  }

  /** Puts a node above all others. */
  raise(node: number): void {
    const { order } = this
    const at = order.indexOf(node)
    const end = at < this.frameCount ? this.frameCount : this.nodeCount
    if (at === end - 1) return
    order.copyWithin(at, at + 1, end)
    order[end - 1] = node
    this.look[node * 2 + 1] = this.#level++
    this.#markNode(node, Infinity, true)
  }

  // Rows

  /** New rows are empty. Wires at rows that remain stay connected. */
  setRowCount(node: number, count: number): void {
    const before = this.rowCount[node]!
    if (before === count) return
    if (count > MOST_ROWS) throw new RangeError('The node has too many rows')
    const first = this.firstRow[node]!
    for (let row = first + count; row < first + before; row++) this.#clearRow(row)
    const size = Ranges.sizeFor(before)
    const nextSize = Ranges.sizeFor(count)
    if (size !== nextSize) {
      const next = nextSize ? this.#rows.take(nextSize) : 0
      if (this.#rows.end > this.label.length)
        this.#grow(Math.max(this.#rows.end, Math.ceil(this.label.length * 1.5)), 7, [
          'row',
          'firstWire',
          'label',
          'detail',
          'rowTag'
        ])
      for (let index = 0; index < Math.min(before, count); index++)
        this.#moveRow(first + index, next + index)
      if (size) this.#rows.release(first, size)
      this.firstRow[node] = next
    }
    const start = this.firstRow[node]!
    for (let index = before; index < count; index++) {
      const row = start + index
      this.row[row * 2] = node | (index << INDEX_SHIFT)
      this.row[row * 2 + 1] = 0
      this.label[row] = this.detail[row] = 0
      this.rowTag[row] = NONE
    }
    for (const { rows } of this.#watchers) {
      for (let i = 0; i < before; i++) rows.add(first + i)
      for (let i = 0; i < count; i++) rows.add(start + i)
    }
    this.rowCount[node] = count
    this.#markContent(node)
  }

  setRow(row: number, label: number, detail: number, bits: number): void {
    const wired = LEFT_WIRED | RIGHT_WIRED | BUSY
    const next = bits | (this.row[row * 2 + 1]! & wired)
    if (this.label[row] === label && this.detail[row] === detail && this.row[row * 2 + 1] === next)
      return
    this.label[row] = label
    this.detail[row] = detail
    if (this.row[row * 2 + 1] !== next) this.#markRow(row)
    this.row[row * 2 + 1] = next
    this.#markContent(this.nodeOfRow(row))
  }

  nodeOfRow(row: number): number {
    return this.row[row * 2]! & SLOT_MASK
  }

  indexOfRow(row: number): number {
    return (this.row[row * 2]! >> INDEX_SHIFT) & INDEX_MASK
  }

  /** The type of a pin, or 0 if the row has none on that side. */
  pinType(pin: number): number {
    return (this.row[pinRow(pin) * 2 + 1]! >> (isRight(pin) ? OUT_SHIFT : 0)) & (PIN_TYPES - 1)
  }

  pinX(pin: number): number {
    const node = this.visibleNode(this.nodeOfRow(pinRow(pin))) * 4
    return this.box[node]! + (isRight(pin) ? this.box[node + 2]! : 0)
  }

  pinY(pin: number): number {
    const row = pinRow(pin)
    const owner = this.nodeOfRow(row)
    const node = this.visibleNode(owner)
    const index = node === owner ? this.indexOfRow(row) : 0
    const header = this.look[node * 2]! & FRAME ? FRAME_HEADER : HEADER
    return this.box[node * 4 + 1]! + (index ? header + (index - 0.5) * ROW : header / 2)
  }

  /** The node itself, or the collapsed frame it is in. */
  visibleNode(node: number): number {
    return this.look[node * 2]! & HIDDEN ? this.parent[node]! : node
  }

  #clearRow(row: number): void {
    for (let pin = row * 2; pin < row * 2 + 2; pin++)
      while (this.firstWire[pin] !== NONE) this.disconnect(this.firstWire[pin]!)
    this.row[row * 2] = this.row[row * 2 + 1] = 0
  }

  #moveRow(from: number, to: number): void {
    this.row[to * 2] = this.row[from * 2]!
    this.row[to * 2 + 1] = this.row[from * 2 + 1]!
    this.label[to] = this.label[from]!
    this.detail[to] = this.detail[from]!
    this.rowTag[to] = this.rowTag[from]!
    for (let side = 0; side < 2; side++) {
      const first = this.firstWire[from * 2 + side]!
      this.firstWire[to * 2 + side] = first
      this.firstWire[from * 2 + side] = NONE
      // Wires start on the right and end on the left.
      const end = 1 - side
      for (let wire = first; wire !== NONE; wire = this.nextWire[wire * 2 + end]!) {
        const at = wire * 2 + end
        this.wire[at] = (this.wire[at]! & ~PIN_MASK) | (to * 2 + side)
        this.#markWire(wire)
      }
    }
    this.row[from * 2] = this.row[from * 2 + 1] = 0
  }

  // Wires

  /** From a pin on the right of a node to one on the left of another. */
  connect(from: number, to: number, style = 0): number {
    const wire = this.#freeWires.pop() ?? this.wireEnd++
    if (wire >= this.wireTag.length)
      this.#grow(this.wireTag.length * 2, 6, ['wire', 'nextWire', 'previousIn', 'wireTag'])
    this.wire[wire * 2] = from | (style << PIN_BITS)
    this.wire[wire * 2 + 1] = to
    this.nextWire[wire * 2] = this.firstWire[from]!
    const head = this.firstWire[to]!
    this.nextWire[wire * 2 + 1] = head
    if (head !== NONE) this.previousIn[head] = wire
    this.firstWire[from] = this.firstWire[to] = wire
    this.wireTag[wire] = NONE
    this.wireCount++
    this.#setWired(from, true)
    this.#setWired(to, true)
    this.#checkBusy(to)
    this.#markWire(wire)
    return wire
  }

  disconnect(wire: number): void {
    const from = this.wireFrom(wire)
    const to = this.wireTo(wire)
    let other = this.firstWire[from]!
    if (other === wire) this.firstWire[from] = this.nextWire[wire * 2]!
    else {
      while (this.nextWire[other * 2] !== wire) other = this.nextWire[other * 2]!
      this.nextWire[other * 2] = this.nextWire[wire * 2]!
    }
    const next = this.nextWire[wire * 2 + 1]!
    if (this.firstWire[to] === wire) this.firstWire[to] = next
    else {
      const previous = this.previousIn[wire]!
      this.nextWire[previous * 2 + 1] = next
      if (next !== NONE) this.previousIn[next] = previous
    }
    this.wire[wire * 2] = this.wire[wire * 2 + 1] = NONE
    this.#freeWires.push(wire)
    this.wireCount--
    if (this.firstWire[from] === NONE) this.#setWired(from, false)
    if (this.firstWire[to] === NONE) this.#setWired(to, false)
    this.#checkBusy(to)
    this.#markWire(wire)
  }

  isWire(wire: number): boolean {
    return this.wire[wire * 2] !== NONE
  }

  wireFrom(wire: number): number {
    return this.wire[wire * 2]! & PIN_MASK
  }

  wireTo(wire: number): number {
    return this.wire[wire * 2 + 1]!
  }

  wireStyle(wire: number): number {
    return this.wire[wire * 2]! >> PIN_BITS
  }

  setWireStyle(wire: number, style: number): void {
    if (this.wireStyle(wire) === style) return
    this.wire[wire * 2] = this.wireFrom(wire) | (style << PIN_BITS)
    this.#markWire(wire)
  }

  /** The wire between two pins, or {@link NONE}. */
  findWire(from: number, to: number): number {
    let wire = this.firstWire[from]!
    while (wire !== NONE && this.wireTo(wire) !== to) wire = this.nextWire[wire * 2]!
    return wire
  }

  /** The ninth link answers the only question we need about degree, even for a huge hub. */
  #checkBusy(pin: number): void {
    let wire = this.firstWire[pin]!
    for (let n = 0; wire !== NONE && n < MOST_WIRES_SHOWN; n++) wire = this.nextWire[wire * 2 + 1]!
    this.#setBit(pin >> 1, BUSY, wire !== NONE)
  }

  /** Whether only the ends of a wire are drawn while nobody looks at its nodes. */
  isBusy(wire: number): boolean {
    return (this.row[(this.wireTo(wire) >> 1) * 2 + 1]! & BUSY) !== 0
  }

  #setWired(pin: number, isWired: boolean): void {
    this.#setBit(pinRow(pin), isRight(pin) ? RIGHT_WIRED : LEFT_WIRED, isWired)
  }

  #setBit(row: number, flag: number, isOn: boolean): void {
    const at = row * 2 + 1
    const bits = this.row[at]!
    const next = isOn ? bits | flag : bits & ~flag
    if (next === bits) return
    this.row[at] = next
    this.#markRow(row)
  }

  // Changes. Keep the movement loop indexed for large drags.

  #markRow(row: number): void {
    for (const changes of this.#watchers) changes.rows.add(row)
  }

  #markNode(node: number, travel = Infinity, order = false): void {
    this.revision++
    for (let at = 0; at < this.#watchers.length; at++) {
      const changes = this.#watchers[at]!
      // A group moves once as a unit. A second move of the same node could add to the first.
      changes.travel = changes.nodes.has(node)
        ? changes.travel + travel
        : Math.max(changes.travel, travel)
      if (order) changes.order = true
      changes.nodes.add(node)
    }
  }

  #markContent(node: number): void {
    for (const changes of this.#watchers) changes.contents.add(node)
  }

  #markWire(wire: number): void {
    for (const changes of this.#watchers) changes.firstWire = Math.min(changes.firstWire, wire)
  }

  /** Columns of one kind grow together in a single allocation. Keep native views
   * so column reads and GPU transfers still use the original word layout. */
  #grow(
    size: number,
    words: number,
    columns: readonly (
      | 'box'
      | 'look'
      | 'parent'
      | 'firstRow'
      | 'rowCount'
      | 'tag'
      | 'order'
      | 'row'
      | 'firstWire'
      | 'label'
      | 'detail'
      | 'rowTag'
      | 'wire'
      | 'nextWire'
      | 'previousIn'
      | 'wireTag'
    )[]
  ): void {
    const buffer = new ArrayBuffer(size * words * 4)
    let offset = 0
    // The final column has one word per slot and supplies the old capacity.
    const before = this[columns[columns.length - 1]!].length
    for (const key of columns) {
      const old = this[key]
      const length = (old.length / before) * size
      const next =
        key === 'box'
          ? (this.box = new Float32Array(buffer, offset, length))
          : (this[key] = new Int32Array(buffer, offset, length))
      next.set(old)
      if (key === 'firstWire' || key === 'wire') next.fill(NONE, old.length)
      offset += next.byteLength
    }
  }
}
