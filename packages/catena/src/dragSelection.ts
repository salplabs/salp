import { GRID_STEP, type Graph, NONE, SELECTED } from './graph'

/** One reusable selection snapshot for both marquee and drag gestures. */
export class DragSelection {
  /** The nodes that are dragged, and where they were. */
  nodes = new Int32Array(64)
  #origins = new Float32Array(128)
  count = 0
  #snapOrigin = 0
  /** Collects the selected nodes, and what is in the selected frames if it comes along. */
  collect(graph: Graph, pressed = NONE): void {
    const { order, nodeCount, box } = graph
    if (this.nodes.length < nodeCount) {
      this.nodes = new Int32Array(order.length)
      this.#origins = new Float32Array(order.length * 2)
    }
    let count = 0
    this.#snapOrigin = 0
    for (let at = 0; at < nodeCount; at++) {
      const node = order[at]!
      let owner = node
      while (owner !== NONE && !graph.hasFlag(owner, SELECTED))
        owner = pressed !== NONE ? graph.parent[owner]! : NONE
      if (owner === NONE) continue
      if (node === pressed) this.#snapOrigin = count * 2
      this.nodes[count] = node
      this.#origins[count * 2] = box[node * 4]!
      this.#origins[count * 2 + 1] = box[node * 4 + 1]!
      count++
    }
    this.count = count
  }

  isLive(graph: Graph): boolean {
    for (let i = 0; i < this.count; i++) if (!graph.isLive(this.nodes[i]!)) return false
    return true
  }

  move(graph: Graph, dx: number, dy: number, snap: boolean): void {
    const origins = this.#origins
    if (snap) {
      // Only the node under the pointer snaps. The others keep their distance to it. Shift can
      // have taken it out of the selection, and then the first of them snaps.
      const at = this.#snapOrigin
      dx = Math.round((origins[at]! + dx) / GRID_STEP) * GRID_STEP - origins[at]!
      dy = Math.round((origins[at + 1]! + dy) / GRID_STEP) * GRID_STEP - origins[at + 1]!
    }
    for (let at = 0; at < this.count; at++)
      graph.moveNode(this.nodes[at]!, origins[at * 2]! + dx, origins[at * 2 + 1]! + dy)
  }

  restore(graph: Graph, positions: boolean): void {
    for (let i = 0; i < this.count; i++) {
      const node = this.nodes[i]!
      if (!graph.isLive(node)) continue
      if (positions) graph.moveNode(node, this.#origins[i * 2]!, this.#origins[i * 2 + 1]!)
      else graph.setFlag(node, SELECTED, true)
    }
  }
}
