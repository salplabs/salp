import { neighbour, type GraphView } from '@salplabs/catena'
import { NONE, SELECTED } from '@salplabs/catena/graph'
import type { FlowDocument } from '@salplabs/editor-flow'
import { Cell } from '~/utils/cell'
import { kindName, titleOf } from './flowCards'
import { markRow, markWire, rowOf, wireOf, type RowMark, type WireMark } from './flowMarks'

export interface SelectedCards {
  readonly count: number
  /** The only card that is selected. */
  readonly node: number
  readonly row: number
  readonly wire: number
  readonly summary: string
}

const NOTHING: SelectedCards = { count: 0, node: NONE, row: NONE, wire: NONE, summary: '' }

/** The selected cards, or the selected row or wire. */
export class FlowSelection {
  readonly current = new Cell<SelectedCards>(NOTHING)
  private wireMark: WireMark | null = null
  private rowMark: RowMark | null = null

  constructor(
    private readonly flow: FlowDocument,
    private readonly view: GraphView
  ) {}

  select(nodes: readonly number[], row = NONE): void {
    const { view, flow } = this
    view.selectNone()
    view.scene.selectedWire = NONE
    for (const node of nodes) flow.graph.setFlag(node, SELECTED, true)
    view.scene.selectedRow = row
    this.refresh()
    view.invalidate()
  }

  selectAll(): void {
    const { graph } = this.flow
    this.select(Array.from(graph.order.subarray(0, graph.nodeCount)))
  }

  /** Publishes what is selected on the canvas. */
  refresh(): void {
    const { flow, view } = this
    const { selectedWire: wire, selectedRow: row } = view.scene
    const nodes = flow.selected()
    const node = nodes.length === 1 ? nodes[0]! : NONE
    this.wireMark = markWire(flow, wire)
    this.rowMark = markRow(flow, row)
    this.current.set({
      count: nodes.length,
      node,
      row,
      wire,
      summary:
        nodes.length > 1
          ? `${nodes.length} cards`
          : node !== NONE
            ? this.describe(node, row)
            : wire !== NONE
              ? this.describeWire(wire)
              : ''
    })
  }

  /** Finds the selected row and wire again after the text has changed. */
  follow(): void {
    const { flow, view } = this
    view.scene.selectedWire = wireOf(flow, this.wireMark)
    view.scene.selectedRow = rowOf(flow, this.rowMark)
    const { count, wire } = this.current.now
    if (count || wire !== NONE) this.refresh()
  }

  /** Forgets the selected wire before an edit removes it, as another one gets its number. */
  dropWire(): void {
    this.view.scene.selectedWire = NONE
    this.wireMark = null
  }

  private describe(node: number, row: number): string {
    const { flow } = this
    const name = `${kindName(flow, node)} ${titleOf(flow, node)}`
    if (row === NONE || !flow.graph.indexOfRow(row)) return name
    return `${name}: ${flow.label(row)} ${flow.detail(row)}`
  }

  private describeWire(wire: number): string {
    const { flow } = this
    const { graph } = flow
    const from = graph.nodeOfRow(graph.wireFrom(wire) >> 1)
    const to = graph.nodeOfRow(graph.wireTo(wire) >> 1)
    const verb = ['triggers', 'adds', 'removes', 'continues with'][graph.wireStyle(wire)]!
    return `${titleOf(flow, from)} ${verb} ${titleOf(flow, to)}`
  }

  /** Moves the selection: along the rows of a card once one of them is selected, else to a card. */
  navigate(direction: 'left' | 'right' | 'up' | 'down'): void {
    const { flow, view } = this
    const { graph } = flow
    const { selectedRow: row } = view.scene
    if (row !== NONE && (direction === 'up' || direction === 'down')) {
      const node = graph.nodeOfRow(row)
      const next = graph.indexOfRow(row) + (direction === 'up' ? -1 : 1)
      if (next < graph.rowCount[node]!)
        this.select([node], next > 0 ? graph.firstRow[node]! + next : NONE)
      return
    }
    const [from] = flow.selected()
    const first = graph.nodeCount ? graph.order[0]! : NONE
    const next = from === undefined ? first : neighbour(graph, from, direction)
    if (next !== NONE) this.show(next, false)
  }

  /** Selects a card and moves the camera if it is not in view. */
  show(node: number, isCentered = true): void {
    const { view, flow } = this
    const { box } = flow.graph
    const { scene } = view
    this.select([node])
    const [left, top, width, height] = box.subarray(node * 4, node * 4 + 4) as unknown as number[]
    const shown = { width: scene.width / scene.scale, height: scene.height / scene.scale }
    const isInView =
      left! >= scene.x &&
      top! >= scene.y &&
      left! + width! <= scene.x + shown.width &&
      top! + Math.min(height!, shown.height) <= scene.y + shown.height
    if (isInView && !isCentered) return
    const scale = Math.max(scene.scale, 0.7)
    view.glideTo(
      left! + width! / 2 - scene.width / scale / 2,
      top! + Math.min(height!, scene.height / scale) / 2 - scene.height / scale / 2,
      scale
    )
  }
}
