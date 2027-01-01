import { COLLAPSED, FRAME, NONE, SELECTED } from '@salplabs/catena/graph'
import { align, movable, move, type FlowAlignment } from '@salplabs/editor-flow'
import { showMessage } from '~/shell/notifications/showMessage'
import type { FlowPane } from './flowPane'

/** The places of the cards, and collapsing groups. */
export class FlowArranging {
  constructor(private readonly pane: FlowPane) {}

  arrange(): void {
    if (!this.pane.files.canEdit) return
    this.pane.flow.layout.arrange()
    this.pane.files.saveLayout()
    this.pane.view.fit()
  }

  align(alignment: FlowAlignment): void {
    if (!this.pane.files.canEdit || !align(this.pane.flow, alignment)) return
    this.pane.files.saveLayout()
    this.pane.view.invalidate()
  }

  nudge(dx: number, dy: number): void {
    const { flow, view } = this.pane
    const nodes = movable(flow)
    if (!this.pane.files.canEdit || !nodes.length) return
    const { box } = flow.graph
    for (const node of nodes) move(flow, node, box[node * 4]! + dx, box[node * 4 + 1]! + dy)
    this.pane.files.saveNudge(nodes)
    view.invalidate()
  }

  moved(nodes: Int32Array, count: number, x: number, y: number): void {
    const { flow, view } = this.pane
    const { graph } = flow
    const components: number[] = []
    const cards: number[] = []
    const frames = new Set<number>()
    for (let at = 0; at < count; at++) {
      const node = nodes[at]!
      const parent = graph.parent[node]!
      if (parent === NONE) cards.push(node)
      if (parent === NONE || graph.hasFlag(parent, SELECTED)) continue
      components.push(node)
      frames.add(parent)
    }
    if (components.length) {
      const frame = view.frameAt(x, y)
      if (frame !== NONE && !(frames.size === 1 && frames.has(frame))) {
        const changes = this.pane.actions.moveComponents(components, frame)
        if (!changes) showMessage('flow', 'This group already has that component')
        this.pane.apply(changes)
      }
      for (const parent of frames) if (graph.isLive(parent)) flow.layout.stack(parent)
      view.invalidate()
    }
    if (cards.length) this.pane.files.saveLayout(cards)
  }

  private selectedFrames(): number[] {
    const { flow } = this.pane
    const { graph } = flow
    const frames = flow
      .selected()
      .map(node => (graph.parent[node] === NONE ? node : graph.parent[node]!))
      .filter(node => graph.hasFlag(node, FRAME))
    return [...new Set(frames)]
  }

  /** Collapses the groups around what is selected, or expands them if all are collapsed. */
  toggleCollapsed(frames = this.selectedFrames()): void {
    const { flow, view } = this.pane
    if (!this.pane.files.canEdit || !frames.length) return
    const isCollapsed = !frames.every(frame => flow.graph.hasFlag(frame, COLLAPSED))
    for (const frame of frames) flow.layout.setCollapsed(frame, isCollapsed)
    this.pane.files.saveLayout()
    view.invalidate()
  }

  expandAll(): void {
    const { graph } = this.pane.flow
    const frames = Array.from(graph.order.subarray(0, graph.nodeCount)).filter(node =>
      graph.hasFlag(node, COLLAPSED)
    )
    this.toggleCollapsed(frames)
  }
}
