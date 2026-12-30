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

export const clamp = (value: number, least: number, most: number): number =>
  Math.min(Math.max(value, least), most)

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

const mix = (a: number, b: number, part: number): number => a + (b - a) * part

/**
 * How far to the right a wire is after a part of its length, if all three are the same. With two
 * different parts, the control points of the piece between them.
 */
function along(x0: number, x1: number, reach: number, u: number, v: number, w: number): number {
  const middle = mix(x0 + reach, x1 - reach, u)
  return mix(mix(x0 + reach * u, middle, v), mix(middle, x1 - reach * (1 - u), v), w)
}

/** The part of its length after which a wire has done this part of its height. */
const partAt = (height: number): number =>
  0.5 - Math.sin(Math.asin(1 - 2 * clamp(height, 0, 1)) / 3)

/**
 * Whether a wire can be seen in a rectangle. It only goes up or down, so one piece of it is between
 * the upper and the lower edge, and that stays inside the bounds of its own control points. Most
 * long wires pass a view without getting near it.
 */
function crosses(
  graph: Graph,
  start: number,
  end: number,
  left: number,
  top: number,
  right: number,
  bottom: number
): boolean {
  const x0 = graph.pinX(start)
  const x1 = graph.pinX(end)
  const y0 = graph.pinY(start)
  const y1 = graph.pinY(end)
  if ((y0 < top && y1 < top) || (y0 > bottom && y1 > bottom)) return false
  // Without a height, one is before the start and the other behind the end.
  const dy = y1 - y0 || 1e-9
  const a = partAt((top - y0) / dy)
  const b = partAt((bottom - y0) / dy)
  const reach = wireReach(x1 - x0, dy)
  const p = along(x0, x1, reach, a, a, a)
  const q = along(x0, x1, reach, a, a, b)
  const r = along(x0, x1, reach, a, b, b)
  const s = along(x0, x1, reach, b, b, b)
  return Math.min(p, q, r, s) <= right && Math.max(p, q, r, s) >= left
}

/** The wire within `reach` of a point that is drawn as a whole, or {@link NONE}. */
export function wireAt(scene: Scene, x: number, y: number, reach: number): number {
  const { graph } = scene
  let nearest = reach * reach
  let found = NONE
  // Between frames an input may arrive before a graph edit has painted. In that case
  // (or outside the last view) the full graph remains authoritative.
  let list = scene.visible
  if (!list.covers(x, y, reach)) {
    list = new Visible()
    list.look(graph, x - reach, y - reach, x + reach, y + reach)
  }
  for (let at = list.count + 2; at < list.end; at += 3) {
    const wire = list.data[at]!
    const from = graph.wireFrom(wire)
    const to = graph.wireTo(wire)
    if (graph.isBusy(wire) && !scene.isActive(wire)) continue
    if (!crosses(graph, from, to, x - reach, y - reach, x + reach, y + reach)) continue
    const y0 = graph.pinY(from)
    const y1 = graph.pinY(to)
    const x0 = graph.pinX(from)
    const x1 = graph.pinX(to)
    const bend = wireReach(x1 - x0, y1 - y0)
    let px = x0
    let py = y0
    for (let step = 1; step <= 24; step++) {
      const t = step / 24
      const cx = along(x0, x1, bend, t, t, t)
      const cy = mix(y0, y1, t * t * (3 - 2 * t))
      const ax = cx - px
      const ay = cy - py
      const part = Math.min(
        Math.max(((x - px) * ax + (y - py) * ay) / (ax * ax + ay * ay || 1), 0),
        1
      )
      const ex = x - px - ax * part
      const ey = y - py - ay * part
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

/** Writes intersecting nodes lowest first, and returns how many there are. */
export function nodesIn(
  graph: Graph,
  left: number,
  top: number,
  right: number,
  bottom: number,
  into: Visible
): number {
  let { data } = into
  const { order, box, look, nodeCount } = graph
  let count = 0
  for (let at = 0; at < nodeCount; at++) {
    const node = order[at]!
    const place = node * 4
    const x = box[place]!
    const y = box[place + 1]!
    if (x > right || y > bottom || x + box[place + 2]! < left || y + box[place + 3]! < top) continue
    if (look[node * 2]! & HIDDEN) continue
    if (count === data.length) data = into.data = grown(data, count + 1)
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
  const side = +(direction === 'up' || direction === 'down')
  const sign = direction === 'left' || direction === 'up' ? -1 : 1
  // Tall cards are where their header is.
  const middle = (node: number, side: number) =>
    box[node * 4 + side]! + Math.min(box[node * 4 + side + 2]!, side ? 30 : Infinity) / 2
  let best = NONE
  let least = Infinity
  for (let at = 0; at < graph.nodeCount; at++) {
    const node = order[at]!
    if (node === from || graph.visibleNode(node) !== node) continue
    const ahead = (middle(node, side) - middle(from, side)) * sign
    const aside = Math.abs(middle(node, 1 - side) - middle(from, 1 - side))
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
 * with neither end visible.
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
    this.look(graph, x - margin, y - margin, right + margin, bottom + margin)
    return true
  }

  /** Lists everything in a rectangle. */
  look(graph: Graph, left: number, top: number, right: number, bottom: number): void {
    this.#left = left
    this.#top = top
    this.#right = right
    this.#bottom = bottom
    this.count = nodesIn(graph, left, top, right, bottom, this)
    this.#append(graph, 0, this.count)
  }

  #append(graph: Graph, first: number, end: number): void {
    // Read each bound once outside the loop, because fractional numbers can be boxed in cold code.
    const top = this.#top
    const bottom = this.#bottom
    const left = this.#left
    const right = this.#right
    const { box, wireEnd } = graph
    let data = this.data
    for (let wire = first; wire < wireEnd; wire++) {
      if (!graph.isWire(wire)) continue
      const from = graph.wireFrom(wire)
      const to = graph.wireTo(wire)
      // Both cards are mostly on the same side of the view, and which rows it are does not matter.
      const a = graph.visibleNode(graph.nodeOfRow(from >> 1)) * 4
      const b = graph.visibleNode(graph.nodeOfRow(to >> 1)) * 4
      const y0 = box[a + 1]!
      const y1 = box[b + 1]!
      if ((y0 > bottom && y1 > bottom) || (y0 + box[a + 3]! < top && y1 + box[b + 3]! < top))
        continue
      const x0 = box[a]! + box[a + 2]!
      const x1 = box[b]!
      // The controls of a curve extend at most 240 units.
      if ((x0 < left - 240 && x1 < left - 240) || (x0 > right + 240 && x1 > right + 240)) continue
      // Both ends disappear into the same collapsed frame.
      if (a === b && graph.hasFlag(a / 4, COLLAPSED)) continue
      if (!crosses(graph, from, to, left, top, right, bottom)) continue
      if (end + 3 > data.length) data = grown(data, end + 3)
      data[end++] = graph.wire[wire * 2]!
      data[end++] = to
      data[end++] = wire
    }
    this.data = data
    this.end = end
  }
}
