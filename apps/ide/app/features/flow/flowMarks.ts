import { NONE } from '@salplabs/catena/graph'
import type { FlowDocument } from '@salplabs/editor-flow'

// Rows and wires get other numbers when their card is read again. A mark finds them after an edit.

/** Which wire it is, whatever number it has. */
export interface WireMark {
  readonly node: number
  /** The name of what it leads to. */
  readonly target: string
  readonly style: number
  /** Its place among those that look the same. */
  readonly index: number
}

/** Which row it is, wherever an edit moves it. */
export interface RowMark {
  readonly node: number
  readonly index: number
  readonly label: string
  /** How many rows its card had. */
  readonly count: number
}

/** The wires that look the same from both of their ends, in the order of the file. */
function wiresLike(flow: FlowDocument, { node, target, style }: Omit<WireMark, 'index'>): number[] {
  const { graph } = flow
  const wires: number[] = []
  for (let wire = 0; wire < graph.wireEnd; wire++) {
    if (!graph.isWire(wire) || graph.wireStyle(wire) !== style) continue
    const isFrom = graph.nodeOfRow(graph.wireFrom(wire) >> 1) === node
    if (isFrom && flow.label(graph.wireTo(wire) >> 1) === target) wires.push(wire)
  }
  return wires.sort((a, b) => flow.links.entryOfWire(a) - flow.links.entryOfWire(b))
}

export function markWire(flow: FlowDocument, wire: number): WireMark | null {
  const { graph } = flow
  if (wire === NONE || !graph.isWire(wire)) return null
  const mark = {
    node: graph.nodeOfRow(graph.wireFrom(wire) >> 1),
    target: flow.label(graph.wireTo(wire) >> 1),
    style: graph.wireStyle(wire)
  }
  return { ...mark, index: wiresLike(flow, mark).indexOf(wire) }
}

/** The wire that a mark stands for now, or {@link NONE}. */
export const wireOf = (flow: FlowDocument, mark: WireMark | null): number =>
  mark ? (wiresLike(flow, mark)[mark.index] ?? NONE) : NONE

export function markRow(flow: FlowDocument, row: number): RowMark | null {
  const { graph } = flow
  if (row === NONE) return null
  const node = graph.nodeOfRow(row)
  const count = graph.rowCount[node]!
  return { node, index: graph.indexOfRow(row), label: flow.label(row), count }
}

/** The row that a mark stands for now, or {@link NONE} if nobody can tell. */
export function rowOf(flow: FlowDocument, mark: RowMark | null): number {
  const { graph } = flow
  if (!mark || !graph.isLive(mark.node)) return NONE
  const { node, index, label } = mark
  const first = graph.firstRow[node]!
  const isSameCount = graph.rowCount[node] === mark.count
  if (!index || (isSameCount && flow.label(first + index) === label)) return first + index
  // Steps have nothing but their number for a name.
  if (!/^\d+$/.test(label))
    for (let row = first + 1; row < first + graph.rowCount[node]!; row++)
      if (flow.label(row) === label) return row
  return isSameCount ? first + index : NONE
}
