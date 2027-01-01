import { type Graph, NONE } from '@salplabs/catena/graph'

/** A card that made room for one above it. */
interface Push {
  readonly by: number
  /** How high the card above was before. */
  readonly height: number
  readonly node: number
  readonly x: number
  readonly y: number
  readonly from: number
}

/**
 * Moves cards down when one above them grows, and back when it shrinks again, for example with an
 * undo. Cards that somebody moved in between stay where they are.
 */
export class Room {
  /** Pairs of a card and how high it was. */
  private readonly resized: number[] = []
  private pushes: Push[] = []

  constructor(
    private readonly graph: Graph,
    private readonly gap: number,
    private readonly move: (node: number, y: number) => void
  ) {}

  /** Notes that a card has another height than `before`. New cards had none. */
  note(node: number, before: number): void {
    const { box, parent } = this.graph
    if (before && parent[node] === NONE && box[node * 4 + 3] !== before)
      this.resized.push(node, before)
  }

  settle(): void {
    const { resized, graph } = this
    for (let at = 0; at < resized.length; at += 2) {
      const node = resized[at]!
      const before = resized[at + 1]!
      if (!graph.isLive(node)) continue
      if (graph.box[node * 4 + 3]! < before) this.giveBack(node)
      else this.push(node, before)
    }
    resized.length = 0
  }

  forget(): void {
    this.pushes = []
    this.resized.length = 0
  }

  /** Goes from top to bottom once, so that every card moves at most once. */
  private push(by: number, height: number): void {
    const { box, order, parent, nodeCount } = this.graph
    const top = box[by * 4 + 1]!
    const below: number[] = []
    for (let at = 0; at < nodeCount; at++) {
      const node = order[at]!
      if (parent[node] === NONE && box[node * 4 + 1]! >= top + height) below.push(node)
    }
    below.sort((a, b) => box[a * 4 + 1]! - box[b * 4 + 1]!)
    /** Pairs of a card that got in the way, and where its lower end was before. */
    const inTheWay = [by, top + height]
    let end = inTheWay.length
    for (const node of below) {
      const x = box[node * 4]!
      const from = box[node * 4 + 1]!
      let y = from
      let kept = 0
      for (let at = 0; at < end; at += 2) {
        const other = inTheWay[at]!
        const before = inTheWay[at + 1]!
        const distance = from - before
        if (distance >= 0) {
          const place = other * 4
          const bottom = box[place + 1]! + box[place + 3]!
          // Later cards start at least as low as this one, so even the full gap fits.
          if (bottom + this.gap <= from) continue
          if (x < box[place]! + box[place + 2]! && x + box[node * 4 + 2]! > box[place]!)
            y = Math.max(y, bottom + Math.min(this.gap, distance))
        }
        if (kept !== at) {
          inTheWay[kept] = other
          inTheWay[kept + 1] = before
        }
        kept += 2
      }
      end = kept
      if (!end) break
      if (y === from) continue
      inTheWay[end++] = node
      inTheWay[end++] = from + box[node * 4 + 3]!
      this.move(node, y)
      this.pushes.push({ by, height, node, x, y, from })
    }
  }

  private giveBack(by: number): void {
    const { graph, pushes } = this
    const height = graph.box[by * 4 + 3]!
    const kept: Push[] = []
    for (let at = pushes.length - 1; at >= 0; at--) {
      const push = pushes[at]!
      if (push.by !== by || push.height < height) {
        kept.push(push)
        continue
      }
      const { node, x, y, from } = push
      if (graph.isLive(node) && graph.box[node * 4] === x && graph.box[node * 4 + 1] === y)
        this.move(node, from)
    }
    this.pushes = kept.reverse()
  }
}
