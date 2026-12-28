import { FRAME, NONE } from '@salpland/catena/graph'
import type { FlowDocument } from './flowDocument'

export type FlowAlignment =
  | 'left'
  | 'center'
  | 'right'
  | 'top'
  | 'middle'
  | 'bottom'
  | 'distribute-horizontal'
  | 'distribute-vertical'

/** The selected cards that can be moved one by one: not components, which their frame arranges. */
export function movable(flow: FlowDocument): number[] {
  return flow.selected().filter(node => flow.graph.parent[node] === NONE)
}

/** Moves a card with everything in it. */
export function move(flow: FlowDocument, node: number, x: number, y: number): void {
  flow.graph.moveNode(node, x, y)
  if (flow.graph.hasFlag(node, FRAME)) flow.stack(node)
}

export function align(flow: FlowDocument, alignment: FlowAlignment): boolean {
  const nodes = movable(flow)
  const { box } = flow.graph
  const isX = ['left', 'center', 'right', 'distribute-horizontal'].includes(alignment)
  const side = isX ? 0 : 1
  const start = (node: number) => box[node * 4 + side]!
  const size = (node: number) => box[node * 4 + side + 2]!
  const isSpread = alignment.startsWith('distribute')
  if (nodes.length < (isSpread ? 3 : 2)) return false
  const first = Math.min(...nodes.map(start))
  const last = Math.max(...nodes.map(node => start(node) + size(node)))
  const put = (node: number, at: number) =>
    move(
      flow,
      node,
      isX ? Math.round(at) : box[node * 4]!,
      isX ? box[node * 4 + 1]! : Math.round(at)
    )
  if (isSpread) {
    nodes.sort((a, b) => start(a) - start(b))
    const taken = nodes.reduce((sum, node) => sum + size(node), 0)
    const gap = (last - first - taken) / (nodes.length - 1)
    let at = first
    for (const node of nodes) {
      put(node, at)
      at += size(node) + gap
    }
    return true
  }
  const part = { left: 0, top: 0, center: 0.5, middle: 0.5, right: 1, bottom: 1 }[
    alignment as 'left' | 'top' | 'center' | 'middle' | 'right' | 'bottom'
  ]
  for (const node of nodes) put(node, first + (last - first - size(node)) * part)
  return true
}

/** The card that an arrow key leads to: the nearest one, much rather straight ahead than aside. */
export function neighbour(
  flow: FlowDocument,
  from: number,
  direction: 'left' | 'right' | 'up' | 'down'
): number {
  const { graph } = flow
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
