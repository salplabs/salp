import { FRAME, NONE, kindOf } from '@salplabs/catena/graph'
import { MENTIONED, type FlowClip } from '@salplabs/editor-flow'
import { writeClipboardText } from '@salplabs/ui'
import { showMessage } from '~/shell/notifications/showMessage'
import type { FlowPane } from './flowPane'

/** Copies between files. The clipboard of the system has the same as text. */
let clipboard: FlowClip | null = null

/** Copying cards, within a file and between files. */
export class FlowClipboard {
  constructor(private readonly pane: FlowPane) {}

  copy(): boolean {
    const clip = this.pane.actions.copy(this.pane.flow.selected())
    if (!clip) return false
    clipboard = clip
    void writeClipboardText(JSON.stringify(clip, null, 2)).catch(() => undefined)
    return true
  }

  paste(clip = clipboard, place = this.pane.view.pointerPlace): boolean {
    if (!clip) return false
    const { flow, actions, view } = this.pane
    const { graph } = flow
    const [node] = flow.selected()
    const parent = node === undefined ? NONE : graph.parent[node]!
    const owner = parent === NONE ? (node ?? NONE) : parent
    const under = view.frameAt(place.x, place.y)
    const frame =
      under !== NONE ? under : owner !== NONE && graph.hasFlag(owner, FRAME) ? owner : NONE
    const before = new Set(graph.order.subarray(0, graph.nodeCount))
    if (!this.pane.apply(actions.paste(clip, frame), undefined, place)) {
      if (this.pane.files.canEdit) showMessage('flow', 'This group already has these components')
      return false
    }
    this.pane.files.hasPlaces = true
    this.pane.selection.select(
      Array.from(graph.order.subarray(0, graph.nodeCount)).filter(
        other => !before.has(other) && kindOf(graph.look[other * 2]!) !== MENTIONED
      )
    )
    return true
  }

  duplicate(): void {
    const { flow, actions } = this.pane
    const nodes = flow.selected()
    const clip = actions.copy(nodes)
    if (!clip) return
    const { box } = flow.graph
    const [node] = nodes as [number]
    this.paste(clip, { x: box[node * 4]! + 40, y: box[node * 4 + 1]! + box[node * 4 + 3]! + 20 })
  }
}
