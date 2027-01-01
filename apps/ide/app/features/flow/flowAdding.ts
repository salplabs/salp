import { FRAME, NONE, isRight, kindOf, leftPin, rightPin } from '@salplabs/catena/graph'
import {
  ADD_LINK,
  DEFAULTS,
  EVENT,
  MENTIONED,
  PIN_NAMES,
  REMOVE_LINK,
  RESPOND,
  STEPS,
  type EventSlot,
  type Point,
  type Question
} from '@salplabs/editor-flow'
import { ARRAY, OBJECT } from '@salplabs/json-source/tape'
import { showMessage } from '~/shell/notifications/showMessage'
import { CARD_GAP, cardAt, describePart, isKind, keyOf, titleOf } from './flowCards'
import { withRecent } from './flowEditorState'
import { nextGroup } from './flowFiles'
import { buttonKind } from './flowHeaderButtons'
import { addPalette, blockPalette, componentPalette, stepPalette } from './flowPalettes'
import type { FlowPane } from './flowPane'

/** Adding cards, components, responses and steps, and the lists to choose them from. */
export class FlowAdding {
  constructor(private readonly pane: FlowPane) {}

  /** Opens the list of everything that fits at a pin, or on the canvas. */
  add(pin = NONE, x?: number, y?: number): void {
    if (!this.pane.files.canEdit) return
    const place = x === undefined ? this.pane.view.pointerPlace : { x, y: y! }
    const { graph } = this.pane.flow
    this.pane.overlays.open({
      kind: 'palette',
      title:
        pin === NONE
          ? 'Add'
          : graph.hasFlag(graph.nodeOfRow(pin >> 1), FRAME)
            ? 'Add or connect'
            : PIN_NAMES[graph.pinType(pin)]!,
      ...place,
      sections: query => addPalette(this.pane, pin, place, query)
    })
  }

  /** Opens the list of what a card with a plus can get. */
  addToCard(node: number): void {
    const { firstRow } = this.pane.flow.graph
    if (isKind(this.pane.flow, node, EVENT)) this.addToBlock(firstRow[node]!)
    else if (isKind(this.pane.flow, node, STEPS)) this.addToSteps(node)
    else this.addToFrame(node)
  }

  /** Opens the list of the components that a frame does not have yet, at a place or below its button. */
  addToFrame(
    frame: number,
    place = this.pane.buttons.below(this.pane.flow.graph.firstRow[frame]!)
  ): void {
    if (!this.pane.files.canEdit) return
    this.pane.overlays.open({
      kind: 'palette',
      title: `Add to ${titleOf(this.pane.flow, frame)}`,
      ...place,
      sections: query => componentPalette(this.pane, frame, place, query)
    })
  }

  /** Opens the list of what the event or step of a row can do. */
  addToBlock(row: number, place?: Point): void {
    const block = this.pane.actions.blockRow(row)
    if (!this.pane.files.canEdit || block === NONE) return
    const { flow } = this.pane
    const { graph } = flow
    this.pane.overlays.open({
      kind: 'palette',
      title: `Add to ${describePart(flow, graph.nodeOfRow(block), graph.indexOfRow(block))}`,
      ...(place ?? this.pane.buttons.below(block)),
      sections: query => blockPalette(this.pane, block, query)
    })
  }

  /** Opens the list of what a new step can do. */
  private addToSteps(node: number): void {
    if (!this.pane.files.canEdit) return
    this.pane.overlays.open({
      kind: 'palette',
      title: `Add to ${titleOf(this.pane.flow, node)}`,
      ...this.pane.buttons.below(this.pane.flow.graph.firstRow[node]!),
      sections: query => stepPalette(this.pane, node, query)
    })
  }

  canAddInside(node: number): boolean {
    return node !== NONE && kindOf(this.pane.flow.graph.look[node * 2]!) !== MENTIONED
  }

  /** Opens the list of what can be added to the selected card, which a component has in its form. */
  addInside(): void {
    const { flow, view } = this.pane
    const { node } = this.pane.selection.current.now
    if (!this.pane.files.canEdit || !this.canAddInside(node)) return
    const { selectedRow } = view.scene
    if (buttonKind(flow, node) === 'add') {
      if (selectedRow !== NONE && isKind(flow, node, STEPS)) this.addToBlock(selectedRow)
      else this.addToCard(node)
      return
    }
    // There is nothing inside of a simple value, so what is new goes next to it.
    const isGroup = selectedRow !== NONE && flow.tape.kind(flow.entryOfRow(selectedRow)) <= ARRAY
    this.pane.editing.edit(isGroup ? selectedRow : flow.graph.firstRow[node]!, true, true)
  }

  /** Adds an event or a group and has its name typed, unless it has one already. */
  addNamed(
    section: 'events' | 'component_groups',
    name: string | null,
    place: Point,
    pin = NONE,
    removes = false
  ): void {
    const { flow, actions } = this.pane
    const { graph, tape } = flow
    const isGroup = section === 'component_groups'
    const identifier = tape.find('/minecraft:entity/description/identifier')
    const space = (identifier === NONE ? null : tape.string(identifier))?.split(':')[0] || 'demo'
    const free = name ?? actions.freeName(section, `${space}:${isGroup ? 'group' : 'event'}`)
    const group = nextGroup()
    const isAdded = this.pane.apply(
      actions.addMember(section, free, {}),
      group,
      pin === NONE ? place : cardAt(place, !isRight(pin))
    )
    const node = flow.cardOf(free, isGroup)
    if (!isAdded || node === NONE) {
      showMessage('flow', `There is a ${isGroup ? 'group' : 'event'} with this name already`)
      return
    }
    this.pane.files.hasPlaces = true
    if (pin !== NONE) {
      const header = graph.firstRow[node]!
      if (pin & 1) this.pane.connecting.connect(pin, leftPin(header), removes, group)
      else this.pane.connecting.connect(rightPin(header), pin, removes, group)
    }
    this.pane.selection.select([node])
    if (!name) this.pane.editing.edit(graph.firstRow[node]!)
  }

  /** The frame that a component goes to: at a place, or the selected one. */
  frameFor(place: Point): number {
    const frame = this.pane.view.frameAt(place.x, place.y)
    if (frame !== NONE) return frame
    const { flow } = this.pane
    const { graph } = flow
    const [node] = flow.selected()
    if (node === undefined) return NONE
    const owner = graph.parent[node] === NONE ? node : graph.parent[node]!
    return graph.hasFlag(owner, FRAME) ? owner : NONE
  }

  /** Adds a component to a frame, or to the components that the entity always has. */
  addComponent(name: string, value: unknown, place: Point, owner = NONE): void {
    const { flow, actions } = this.pane
    const frame = owner === NONE ? this.frameFor(place) : owner
    if (frame !== NONE && flow.tape.kind(flow.entryOf(frame)) !== OBJECT) {
      showMessage(
        'flow',
        `${titleOf(flow, frame)} can't have components`,
        'info',
        'It is not an object in the file.'
      )
      return
    }
    const changes =
      frame === NONE
        ? actions.addMember('components', name, value)
        : actions.addComponent(frame, name, value)
    const isAdded = this.pane.apply(changes, undefined, place)
    this.addedComponent(frame, name, isAdded)
    if (!isAdded) showMessage('flow', 'This component is there already')
  }

  /** Adds a component that triggers an event. */
  addTrigger(question: Question, name: string, slot: EventSlot, value: unknown): void {
    if (!this.pane.actions.canAddTrigger(question.node, name)) return
    const added = this.pane.connecting.settleQuestion(question, () =>
      this.pane.actions.answerWithNew(question, name, slot, value)
    )
    if (added) this.addedComponent(question.node, name)
  }

  /** Remembers a component, and shows its card. */
  private addedComponent(owner: number, name: string, isNew = true): void {
    const { flow } = this.pane
    const { graph } = flow
    this.pane.remember({ recent: withRecent(this.pane.state.now.recent, name) })
    const frame = owner === NONE ? this.defaultFrame() : owner
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = graph.order[at]!
      if (graph.parent[node] !== frame || keyOf(flow, node) !== name) continue
      // No step of its own for undo. The layout file follows when the entity is saved.
      if (isNew && graph.visibleNode(node) !== node) flow.layout.setCollapsed(frame, false)
      this.pane.selection.show(node, false)
      return
    }
  }

  private defaultFrame(): number {
    const { graph } = this.pane.flow
    for (let at = 0; at < graph.nodeCount; at++)
      if (kindOf(graph.look[graph.order[at]! * 2]!) === DEFAULTS) return graph.order[at]!
    return NONE
  }

  /** The step or event that a response would be added to: at the pin, or what is selected. */
  blockRow(pin = NONE): number {
    const { flow, actions } = this.pane
    const { graph } = flow
    if (pin !== NONE) return graph.pinType(pin) === RESPOND ? pin >> 1 : NONE
    const [node] = flow.selected()
    if (node === undefined) return NONE
    const { selectedRow } = this.pane.view.scene
    return actions.blockRow(selectedRow === NONE ? graph.firstRow[node]! : selectedRow)
  }

  addResponse(row: number, name: string, value: unknown): void {
    const { flow, actions } = this.pane
    const { graph } = flow
    const node = graph.nodeOfRow(row)
    const index = graph.indexOfRow(actions.blockRow(row))
    if (!this.pane.apply(actions.addResponse(row, name, value))) {
      showMessage(
        'flow',
        'This event does that already',
        'info',
        'Double-click the row to change it.'
      )
      return
    }
    // A card that grows can get other rows.
    const first = graph.firstRow[node]!
    const entry = flow.tape.named(flow.entryOfRow(first + index), name)
    for (let at = first; at < first + graph.rowCount[node]!; at++)
      if (flow.entryOfRow(at) === entry) {
        this.addedRow(at)
        return
      }
  }

  /** Adds a step that does something, or an empty one. */
  addStep(node: number, responses?: object): void {
    if (!this.pane.apply(this.pane.actions.addStep(node, responses))) return
    const { graph } = this.pane.flow
    const last = graph.firstRow[node]! + graph.rowCount[node]! - 1
    this.addedRow(last)
  }

  /** Selects a new row, and asks for its value or for the group that it adds or removes. */
  private addedRow(row: number): void {
    const { graph } = this.pane.flow
    this.pane.selection.select([graph.nodeOfRow(row)], row)
    const pin = rightPin(row)
    const type = graph.pinType(pin)
    if (!type) this.pane.editing.edit(row)
    else if ((type === ADD_LINK || type === REMOVE_LINK) && graph.firstWire[pin] === NONE)
      this.add(pin, graph.pinX(pin) + CARD_GAP, graph.pinY(pin))
  }
}
