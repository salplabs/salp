import { NONE, rightPin } from '@salplabs/catena/graph'
import type { EventSlot, Point, Question } from '@salplabs/editor-flow'
import type { Changes } from '@salplabs/pegea/document'
import { showMessage } from '~/shell/notifications/showMessage'
import { CARD_GAP, cardAt } from './flowCards'
import { nextGroup } from './flowFiles'
import { questionPalette } from './flowPalettes'
import type { FlowPane } from './flowPane'

/** Wires: connecting, moving and removing them, and asking what an edit still needs to know. */
export class FlowConnecting {
  /** Where the pointer was when a question came up. */
  private askedAt: Point = { x: 0, y: 0 }

  constructor(private readonly pane: FlowPane) {}

  connect(from: number, to: number, removes = false, group?: string): void {
    this.settle(this.pane.actions.connect(from, to, { removes }), group)
  }

  /** Applies an edit, or asks what it still needs to know. */
  settle(result: Changes | Question | null, group?: string): void {
    if (!result) return
    if ('kind' in result) this.ask(result)
    else this.pane.apply(result, group)
  }

  moveWire(wire: number, from: number, to: number): void {
    const { actions, flow } = this.pane
    const { graph } = flow
    const changes = actions.rewire(wire, from, to)
    if (changes) {
      this.settle(changes)
      return
    }
    // Both ends are in the same place of the file, so one edit follows the other as a single step.
    const node = graph.nodeOfRow(from >> 1)
    const type = graph.pinType(from)
    const label = flow.label(from >> 1)
    const group = nextGroup()
    if (!this.pane.apply(actions.disconnect(wire), group) || !graph.isLive(node)) return
    const first = graph.firstRow[node]!
    for (let row = first; row < first + graph.rowCount[node]!; row++)
      if (graph.pinType(rightPin(row)) === type && flow.label(row) === label) {
        this.connect(rightPin(row), to, false, group)
        return
      }
  }

  private ask(question: Question): void {
    const { flow, catalogs } = this.pane
    this.askedAt = this.pane.view.pointerPlace
    const { graph, tape } = flow
    const { node } = question
    const place = {
      x: graph.box[node * 4]! + graph.box[node * 4 + 2]! + 12,
      y: graph.box[node * 4 + 1]!
    }
    const components =
      question.kind === 'slot'
        ? [node]
        : Array.from(graph.order.subarray(0, graph.nodeCount)).filter(
            other => graph.parent[other] === node
          )
    const { slots } = catalogs.catalog.now
    if (!slots) {
      showMessage('flow', 'The language server is still starting', 'info', 'Try again in a moment.')
      return
    }
    const answers = components.flatMap(component =>
      (slots.get(tape.keyText(graph.tag[component]!)) ?? []).map(slot => ({ component, slot }))
    )
    if (question.kind === 'slot') {
      if (!answers.length) {
        showMessage('flow', 'This component cannot trigger events')
        return
      }
      const [first] = answers
      if (answers.length === 1 && !this.pane.actions.isSlotUsed(first!.component, first!.slot)) {
        this.answer(question, first!.component, first!.slot)
        return
      }
    }
    this.pane.overlays.open({
      kind: 'palette',
      title: `What triggers ${question.event}?`,
      ...place,
      sections: query => questionPalette(this.pane, question, answers, query)
    })
  }

  answer(question: Question, component: number, slot: EventSlot): void {
    const { actions, flow } = this.pane
    const { graph, tape } = flow
    const answer = () =>
      graph.isLive(component) ? actions.answer(question, component, slot) : null
    const { replaces } = question
    const isSame =
      replaces !== undefined && graph.nodeOfRow(graph.wireFrom(replaces) >> 1) === component
    if (!isSame) {
      this.settleQuestion(question, answer)
      return
    }
    if (actions.isInSlot(replaces, component, slot)) return
    // The component could go away with its only wire, so the new one comes first.
    const pointer = tape.pointer(flow.links.entryOfWire(replaces))
    const group = nextGroup()
    if (!this.pane.apply(answer(), group)) return
    const old = tape.find(pointer)
    for (let wire = 0; old !== NONE && wire < graph.wireEnd; wire++)
      if (graph.isWire(wire) && flow.links.entryOfWire(wire) === old) {
        this.pane.apply(actions.disconnect(wire), group)
        return
      }
  }

  /** The wire that gets another start goes first, and both are one step for undo. */
  settleQuestion({ replaces }: Question, answer: () => Changes | null): boolean {
    const group = nextGroup()
    if (replaces !== undefined) {
      // Validate before disconnecting. Afterwards the tape offsets may have changed.
      if (!answer()?.length || !this.pane.apply(this.pane.actions.disconnect(replaces), group))
        return false
    }
    // A new event between the component and the group goes before the group.
    const { x, y } = this.askedAt
    return this.pane.apply(answer(), group, cardAt({ x: x - CARD_GAP, y }, true))
  }
}
