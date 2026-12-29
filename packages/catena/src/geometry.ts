import {
  type Changes,
  COLLAPSED,
  grown,
  FRAME,
  FRAME_HEADER,
  type Graph,
  HEADER,
  HIDDEN,
  leftPin,
  NONE,
  rightPin,
  ROW,
  SELECTED
} from './graph'
import type { Scene } from './scene'

/** How far a wire leaves its pins sideways. The shader has the same formula. */
export function wireReach(dx: number, dy: number): number {
  return Math.min(Math.max(Math.abs(dx) * 0.5, Math.min(Math.abs(dy) * 0.5, 60), 24), 240)
}

/** The highest node at a point, or {@link NONE}. */
export function nodeAt(graph: Graph, x: number, y: number, visible?: Visible): number {
  return hit(graph, x, y, visible)
}

/** The row of a node at a height, or {@link NONE}. Frames only have their header. */
export function rowAt(graph: Graph, node: number, y: number): number {
  const isFrame = graph.hasFlag(node, FRAME)
  const below = y - graph.box[node * 4 + 1]! - (isFrame ? FRAME_HEADER : HEADER)
  const index = below < 0 ? 0 : 1 + Math.floor(below / ROW)
  return index < graph.rowCount[node]! && (!isFrame || !index)
    ? graph.firstRow[node]! + index
    : NONE
}

/** The pin within `reach` of a point, or {@link NONE}. Pins stick out of their nodes. */
export function pinAt(
  graph: Graph,
  x: number,
  y: number,
  reach: number,
  visible?: Visible
): number {
  return hit(graph, x, y, visible, reach)
}

function hit(graph: Graph, x: number, y: number, visible?: Visible, pinReach?: number): number {
  const reach = pinReach ?? 0
  const clipped = visible?.covers(x, y, reach) ? visible : undefined
  const { box, look } = graph
  const order = clipped?.data ?? graph.order
  for (let at = (clipped?.count ?? graph.nodeCount) - 1; at >= 0; at--) {
    const node = order[at]!
    const place = node * 4
    const dx = x - box[place]!
    const width = box[place + 2]!
    const dy = y - box[place + 1]!
    if (dx < -reach || dx > width + reach || dy < 0 || dy > box[place + 3]!) continue
    const bits = look[node * 2]!
    if (bits & HIDDEN) continue
    if (pinReach === undefined) return node
    const row = rowAt(graph, node, y)
    if (row !== NONE) {
      if (dx <= reach && graph.pinType(leftPin(row))) return leftPin(row)
      if (dx >= width - reach && graph.pinType(rightPin(row))) return rightPin(row)
    }
    // A card hides the pins below it, but a frame only those in its header.
    if (dx >= 0 && dx <= width && (!(bits & FRAME) || bits & COLLAPSED)) return NONE
  }
  return NONE
}

/** Both ends disappear into the same collapsed frame. */
function hiddenWire(graph: Graph, from: number, to: number): boolean {
  const start = graph.visibleNode(graph.nodeOfRow(from >> 1))
  return graph.hasFlag(start, COLLAPSED) && start === graph.visibleNode(graph.nodeOfRow(to >> 1))
}

/** The wire within `reach` of a point that is drawn as a whole, or {@link NONE}. */
export function wireAt(scene: Scene, x: number, y: number, reach: number): number {
  const { graph } = scene
  let nearest = reach * reach
  let found = NONE
  // Between frames an input may arrive before a graph edit has painted. In that case
  // (or outside the last view) the full graph remains authoritative.
  const list = scene.visible
  const clipped = list.covers(x, y, reach)
  const end = clipped ? list.end : graph.wireEnd
  for (let at = clipped ? list.count + 2 : 0; at < end; at += clipped ? 3 : 1) {
    const wire = clipped ? list.data[at]! : at
    if (!clipped && !graph.isWire(wire)) continue
    const from = graph.wireFrom(wire)
    const to = graph.wireTo(wire)
    const y0 = graph.pinY(from)
    const y1 = graph.pinY(to)
    if (y < Math.min(y0, y1) - reach || y > Math.max(y0, y1) + reach) continue
    const x0 = graph.pinX(from)
    const x1 = graph.pinX(to)
    const bend = wireReach(x1 - x0, y1 - y0)
    if (x < Math.min(x0, x1) - bend - reach || x > Math.max(x0, x1) + bend + reach) continue
    if ((!clipped && hiddenWire(graph, from, to)) || (graph.isBusy(wire) && !scene.isActive(wire)))
      continue
    let px = x0
    let py = y0
    for (let step = 1; step <= 24; step++) {
      const t = step / 24
      const s = 1 - t
      const b1 = 3 * s * s * t
      const b2 = 3 * s * t * t
      const cx = s * s * s * x0 + b1 * (x0 + bend) + b2 * (x1 - bend) + t * t * t * x1
      const cy = (s * s * s + b1) * y0 + (b2 + t * t * t) * y1
      const ax = cx - px
      const ay = cy - py
      const along = Math.min(
        Math.max(((x - px) * ax + (y - py) * ay) / (ax * ax + ay * ay || 1), 0),
        1
      )
      const ex = x - px - ax * along
      const ey = y - py - ay * along
      const distance = ex * ex + ey * ey
      if (distance < nearest) {
        nearest = distance
        found = wire
      }
      px = cx
      py = cy
    }
  }
  return found
}

/** The smallest rectangle around all nodes that can be seen, or around the selected ones. */
export function boundsOf(graph: Graph, onlySelected = false) {
  const { box, order } = graph
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (let at = 0; at < graph.nodeCount; at++) {
    const node = order[at]!
    if (graph.hasFlag(node, HIDDEN) || (onlySelected && !graph.hasFlag(node, SELECTED))) continue
    const place = node * 4
    left = Math.min(left, box[place]!)
    top = Math.min(top, box[place + 1]!)
    right = Math.max(right, box[place]! + box[place + 2]!)
    bottom = Math.max(bottom, box[place + 1]! + box[place + 3]!)
  }
  return { left, top, right, bottom }
}

/** Writes intersecting nodes lowest first. A scene grows its own output on
 * demand. Selection callers supply their own fixed scratch columns. */
export function nodesIn(
  graph: Graph,
  left: number,
  top: number,
  right: number,
  bottom: number,
  into: Int32Array | Visible
): number {
  let data = into instanceof Visible ? into.data : into
  const { order, box, look, nodeCount } = graph
  let count = 0
  for (let at = 0; at < nodeCount; at++) {
    const node = order[at]!
    const place = node * 4
    const x = box[place]!
    const y = box[place + 1]!
    if (x > right || y > bottom || x + box[place + 2]! < left || y + box[place + 3]! < top) continue
    if (look[node * 2]! & HIDDEN) continue
    if (count === data.length && into instanceof Visible)
      data = into.data = grown(into.data, count + 1)
    data[count++] = node
  }
  return count
}

/** The node that an arrow key leads to: the nearest one, much rather straight ahead than aside. */
export function neighbour(
  graph: Graph,
  from: number,
  direction: 'left' | 'right' | 'up' | 'down'
): number {
  const { box, order } = graph
  const isX = direction === 'left' || direction === 'right'
  const sign = direction === 'left' || direction === 'up' ? -1 : 1
  const middle = (node: number, side: number) =>
    box[node * 4 + side]! + (side ? Math.min(box[node * 4 + 3]!, 30) : box[node * 4 + 2]!) / 2
  let best = NONE
  let least = Infinity
  for (let at = 0; at < graph.nodeCount; at++) {
    const node = order[at]!
    if (node === from || graph.visibleNode(node) !== node) continue
    const dx = middle(node, 0) - middle(from, 0)
    const dy = middle(node, 1) - middle(from, 1)
    const ahead = (isX ? dx : dy) * sign
    const aside = Math.abs(isX ? dy : dx)
    // What is rather beside than ahead is in another direction.
    if (ahead < 4 || aside > ahead * 2) continue
    const distance = ahead + aside * 3
    if (distance < least) {
      least = distance
      best = node
    }
  }
  return best
}

/**
 * Cards followed by wire triples in paint order. Keep a border around the view so small
 * camera steps can reuse the same draw list and GPU buffer. Curves may cross the screen
 * with neither end visible. Their controls extend at most 240 units horizontally.
 */
export class Visible {
  data = new Int32Array(64)
  count = 0
  end = 0
  #left = Infinity
  #top = Infinity
  #right = -Infinity
  #bottom = -Infinity

  #changes?: Changes

  covers(x: number, y: number, reach: number): boolean {
    const c = this.#changes
    return (
      !!c &&
      !c.order &&
      c.firstWire === Infinity &&
      !c.travel &&
      x - reach >= this.#left &&
      y - reach >= this.#top &&
      x + reach <= this.#right &&
      y + reach <= this.#bottom
    )
  }

  update(scene: Scene, changes: Changes): boolean {
    this.#changes = changes
    const { graph, scale, x, y } = scene
    const right = x + scene.width / scale
    const bottom = y + scene.height / scale
    // Every card and both wire endpoints stayed within this distance. Spend the
    // overscan once for a group move, regardless of how many cards were dragged.
    if (changes.travel) {
      this.#left += changes.travel
      this.#top += changes.travel
      this.#right -= changes.travel
      this.#bottom -= changes.travel
    }
    const edge = 8 + 8 / scale
    if (
      !changes.order &&
      x - edge >= this.#left &&
      y - edge >= this.#top &&
      right + edge <= this.#right &&
      bottom + edge <= this.#bottom &&
      this.#right - this.#left <= (scene.width + 480) / scale
    ) {
      const first = changes.firstWire
      if (first === Infinity) return false
      // IDs are drawn in ascending order. New connections usually append, so retain
      // the entire prefix and visit just the changed tail, even after slot reuse.
      const before = this.end
      let end = before
      while (end > this.count && this.data[end - 1]! >= first) end -= 3
      this.#append(graph, first, end)
      return end !== this.end || end !== before
    }
    const margin = 120 / scale
    this.#left = x - margin
    this.#top = y - margin
    this.#right = right + margin
    this.#bottom = bottom + margin
    this.count = nodesIn(graph, this.#left, this.#top, this.#right, this.#bottom, this)
    this.#append(graph, 0, this.count)
    return true
  }

  #append(graph: Graph, first: number, end: number): void {
    // A Bézier stays inside the bounds of its control points. Test the second
    // endpoint only against edges the first one missed. Read each bound once
    // outside the loop, even in cold code where fractional numbers can be boxed.
    const top = this.#top
    const bottom = this.#bottom
    const left = this.#left - 240
    const right = this.#right + 240
    let data = this.data
    for (let wire = first; wire < graph.wireEnd; wire++) {
      if (!graph.isWire(wire)) continue
      const from = graph.wireFrom(wire)
      const to = graph.wireTo(wire)
      const y = graph.pinY(from)
      if ((y < top && graph.pinY(to) < top) || (y > bottom && graph.pinY(to) > bottom)) continue
      const x = graph.pinX(from)
      if ((x < left && graph.pinX(to) < left) || (x > right && graph.pinX(to) > right)) continue
      if (hiddenWire(graph, from, to)) continue
      if (end + 3 > data.length) data = grown(data, end + 3)
      data[end++] = graph.wire[wire * 2]!
      data[end++] = to
      data[end++] = wire
    }
    this.data = data
    this.end = end
  }
}
