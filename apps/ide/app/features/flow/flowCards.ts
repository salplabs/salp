import { HEADER, kindOf, NONE } from '@salplabs/catena/graph'
import {
  CARD_WIDTH,
  type EVENT,
  type FlowDocument,
  type GROUP,
  type Point
} from '@salplabs/editor-flow'

// What cards are and what they are called.

export const isKind = ({ graph }: FlowDocument, node: number, kind: number): boolean =>
  kindOf(graph.look[node * 2]!) === kind

const KIND_NAMES = ['Components', 'Component', 'Component group', 'Event', 'Steps', 'Mentioned']

export const kindName = ({ graph }: FlowDocument, node: number): string =>
  KIND_NAMES[kindOf(graph.look[node * 2]!)]!

export const titleOf = (flow: FlowDocument, node: number): string =>
  flow.label(flow.graph.firstRow[node]!)

/** The name that a card has in the file, if what it shows is there. */
export function keyOf({ graph, tape }: FlowDocument, node: number): string {
  const entry = graph.tag[node]!
  return entry === NONE || tape.key(entry) < 0 ? '' : tape.keyText(entry)
}

/** A card, and one of its rows if it is not the first one. */
export function describePart(flow: FlowDocument, node: number, index: number): string {
  const title = titleOf(flow, node)
  return index ? `${title} · ${flow.label(flow.graph.firstRow[node]! + index)}` : title
}

/** The names of all events or groups that this file defines. */
export function namesOf(flow: FlowDocument, kind: typeof EVENT | typeof GROUP): string[] {
  const { graph } = flow
  const names: string[] = []
  for (let at = 0; at < graph.nodeCount; at++) {
    const node = graph.order[at]!
    if (isKind(flow, node, kind)) names.push(titleOf(flow, node))
  }
  return names.sort()
}

/** Between a card and a new one that is connected to it. */
export const CARD_GAP = 60

/** Where a card goes that should have its right or left pin at a point. */
export const cardAt = ({ x, y }: Point, hasPinOnRight: boolean): Point => ({
  x: hasPinOnRight ? x - CARD_WIDTH : x,
  y: y - HEADER / 2
})
