import { NONE, kindOf, leftPin } from '@salplabs/catena/graph'
import { DEFAULTS, EVENT, EVENT_IN, MENTIONED } from '@salplabs/editor-flow'
import { showMessage } from '~/shell/notifications/showMessage'
import { namesOf, titleOf } from './flowCards'
import type { FlowOverlay } from './flowOverlays'
import type { FlowPane } from './flowPane'

/** Editing and deleting what is on the cards. */
export class FlowEditing {
  constructor(private readonly pane: FlowPane) {}

  /** Edits a row where it is: its value if it is a simple one, or else everything below it. */
  edit(row: number, isForm = false, isAdding = false): void {
    const { flow, actions } = this.pane
    const { graph, tape } = flow
    const node = graph.nodeOfRow(row)
    const kind = kindOf(graph.look[node * 2]!)
    const index = graph.indexOfRow(row)
    if (flow.isBroken) return
    if (kind === MENTIONED) {
      this.define(node)
      return
    }
    const value = isForm ? null : actions.valueOf(row)
    if (value && this.pane.files.canEdit) {
      if (value.kind === 'boolean') this.pane.apply(actions.setValue(row, !value.value))
      else this.pane.overlays.open({ kind: 'value', node, index, value })
      return
    }
    const entry = flow.entryOfRow(row)
    if (entry === NONE || (kind === DEFAULTS && !index)) return
    const pointer = tape.pointer(entry)
    this.pane.overlays.open({ kind: 'form', node, index, pointer, isAdding })
  }

  /** Adds an event or a group that so far is only mentioned. */
  private define(node: number): void {
    const { flow } = this.pane
    const { graph } = flow
    const isEvent = graph.pinType(leftPin(graph.firstRow[node]!)) === EVENT_IN
    if (flow.isElsewhere(node)) {
      showMessage('flow', 'This event belongs to another entity')
      return
    }
    const [x, y] = graph.box.subarray(node * 4, node * 4 + 2) as unknown as [number, number]
    this.pane.adding.addNamed(isEvent ? 'events' : 'component_groups', titleOf(flow, node), {
      x,
      y
    })
  }

  /** Edits what is selected, and with Enter first goes into the card. */
  editSelection(isEntering: boolean): void {
    const { flow, view } = this.pane
    const { graph } = flow
    const nodes = flow.selected()
    if (nodes.length !== 1) return
    const [node] = nodes as [number]
    const { selectedRow } = view.scene
    const first = graph.firstRow[node]!
    if (selectedRow !== NONE) this.edit(selectedRow)
    else if (isEntering && graph.rowCount[node]! > 1) this.pane.selection.select(nodes, first + 1)
    else this.edit(first)
  }

  /** Returns false if the value cannot be used, so that it stays open. */
  commitValue(value: string | number | boolean): boolean {
    const overlay = this.pane.overlays.current.now
    if (overlay?.kind !== 'value') return true
    const { graph } = this.pane.flow
    const row = graph.firstRow[overlay.node]! + overlay.index
    if (value === overlay.value.value) return true
    const isDone = this.pane.apply(this.pane.actions.setValue(row, value))
    if (!isDone)
      showMessage(
        'flow',
        overlay.value.kind === 'name' ? 'This name is taken' : 'This needs a value'
      )
    return isDone
  }

  /** Goes on to the next value of the card, like in a table. */
  editNext(step: 1 | -1): void {
    const overlay = this.pane.overlays.current.now
    if (overlay?.kind !== 'value') return
    const { flow, actions } = this.pane
    const { graph } = flow
    for (
      let index = overlay.index + step;
      index >= 0 && index < graph.rowCount[overlay.node]!;
      index += step
    ) {
      const row = graph.firstRow[overlay.node]! + index
      const value = actions.valueOf(row)
      if (!value || value.kind === 'boolean') continue
      this.pane.selection.select([overlay.node], index ? row : NONE)
      this.pane.overlays.open({ kind: 'value', node: overlay.node, index, value })
      return
    }
    this.pane.overlays.close()
  }

  /** What can be typed in a row: names of this file, or what the language server knows. */
  async suggestions(overlay: FlowOverlay): Promise<string[]> {
    if (overlay.kind !== 'value') return []
    const { flow, catalogs } = this.pane
    const { graph, tape } = flow
    const { kind } = overlay.value
    if (kind === 'event')
      return [...new Set([...namesOf(flow, EVENT), ...catalogs.catalog.now.events])]
    if (kind !== 'text') return []
    const entry = flow.entryOfRow(graph.firstRow[overlay.node]! + overlay.index)
    const { items } = await catalogs.options(tape.start(entry) + 1)
    return items.flatMap(({ value }) => (typeof value === 'string' ? [value] : []))
  }

  deleteSelection(): void {
    const { flow, view, actions } = this.pane
    const { selectedWire, selectedRow } = view.scene
    if (selectedWire !== NONE) {
      const changes = actions.disconnect(selectedWire)
      if (!changes || !this.pane.files.canEdit) return
      // Its number belongs to another one as soon as it is gone.
      this.pane.selection.dropWire()
      this.pane.apply(changes)
    } else if (selectedRow !== NONE) {
      const entry = flow.entryOfRow(selectedRow)
      const node = flow.graph.nodeOfRow(selectedRow)
      // The last row of a long component stands for all that has no row.
      if (entry === flow.entryOf(node)) return
      const index = flow.graph.indexOfRow(selectedRow)
      if (this.pane.apply(actions.removeEntries([entry])) && flow.graph.isLive(node)) {
        // The next Delete is for the next row, and never for the whole card.
        const at = Math.min(index, flow.graph.rowCount[node]! - 1)
        this.pane.selection.select(
          at > 0 ? [node] : [],
          at > 0 ? flow.graph.firstRow[node]! + at : NONE
        )
      }
    } else this.pane.apply(actions.remove(flow.selected()))
    this.pane.selection.refresh()
  }
}
