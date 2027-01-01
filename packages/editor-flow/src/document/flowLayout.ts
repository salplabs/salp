import {
  COLLAPSED,
  FRAME,
  FRAME_HEADER,
  type Graph,
  GRID_STEP,
  HIDDEN,
  kindOf,
  leftPin,
  rightPin,
  ROW,
  SlotSet
} from '@salplabs/catena/graph'
import { NONE, OBJECT, type Tags, type Tape } from '@salplabs/json-source/tape'
import type { FlowLinks } from './flowLinks'
import { COMPONENT, DEFAULTS, EVENT, GROUP } from './kinds'
import { Room } from './room'

export const CARD_WIDTH = 260
const FRAME_WIDTH = 300
/** Frames get another column of components when they would be a lot higher than this. */
const COLUMN_HEIGHT = 700
const INSET = 20
const STACK_GAP = 10
const COLUMN_GAP = 120
const CARD_GAP = 40
/** How far a list of steps can be below its event. */
const STEPS_REACH = 300

export interface Point {
  x: number
  y: number
}

/** Where the cards are, by the JSON pointer of what they show. */
export interface FlowPositions {
  readonly places: ReadonlyMap<string, readonly [number, number]>
  readonly collapsed: ReadonlySet<string>
}

/** Places cards after projection has resolved their wires. */
export class FlowLayout {
  /**
   * Where new cards of the next edit go, for example where a wire was dropped. An earlier card with
   * the same name doesn't matter then. Without a place, a card returns to where it was before.
   */
  nextPlace: Point | null = null
  /** Frames whose components have to be stacked again, and cards that have no place yet. */
  private readonly unstacked = new SlotSet()
  private readonly unplaced: number[] = []
  private readonly room: Room
  /** The places of cards that disappeared, in case they come back with an undo. */
  private readonly remembered = new Map<string, readonly [number, number]>()
  /** Those that disappeared with the current edit, which can build them again. */
  private readonly replaced = new Set<string>()
  private readonly collapsed = new Set<string>()
  private readonly pointers = new Map<number, string>()

  constructor(
    private readonly graph: Graph,
    private readonly tape: Tape,
    private readonly cards: Tags,
    private readonly links: FlowLinks,
    positions?: FlowPositions
  ) {
    this.room = new Room(graph, CARD_GAP, (node, y) => this.move(node, graph.box[node * 4]!, y))
    if (positions) this.remember(positions)
  }

  update(node: number, pointer: string | null, isNew: boolean): void {
    if (pointer !== null) {
      this.pointers.set(node, pointer)
      if (!isNew) return
      if (this.collapsed.has(pointer)) this.graph.setFlag(node, COLLAPSED, true)
    }
    this.unplaced.push(node)
  }

  remove(node: number): void {
    const { graph } = this
    const pointer = this.pointers.get(node)
    if (pointer !== undefined) {
      this.remembered.set(pointer, [graph.box[node * 4]!, graph.box[node * 4 + 1]!])
      this.replaced.add(pointer)
      this.pointers.delete(node)
    }
    if (graph.parent[node] !== NONE) this.unstack(graph.parent[node]!)
    const at = this.unplaced.indexOf(node)
    if (at >= 0) this.unplaced.splice(at, 1)
  }

  resize(node: number, height: number): void {
    const before = this.graph.box[node * 4 + 3]!
    this.graph.sizeNode(node, CARD_WIDTH, height)
    this.room.note(node, before)
  }

  unstack(frame: number): void {
    if (frame !== NONE && this.graph.hasFlag(frame, FRAME)) this.unstacked.add(frame)
  }

  finish(): void {
    const { list, count } = this.unstacked
    for (let at = 0; at < count; at++)
      if (this.graph.hasFlag(list[at]!, FRAME)) this.stackAnew(list[at]!)
    this.unstacked.clear()
    if (this.unplaced.length) this.place()
    this.replaced.clear()
    this.room.settle()
  }

  /** Puts a card somewhere, with everything in it. */
  private move(node: number, x: number, y: number): void {
    this.graph.moveNode(node, x, y)
    if (this.graph.hasFlag(node, FRAME)) this.stack(node)
  }

  /** Puts the components of a frame below each other, in the order of the file. */
  stack(frame: number): void {
    const { graph, tape, cards } = this
    const { box } = graph
    const container = graph.tag[frame]!
    const isCollapsed = graph.hasFlag(frame, COLLAPSED)
    const left = box[frame * 4]!
    const top = box[frame * 4 + 1]!
    const start = FRAME_HEADER + STACK_GAP
    const end = tape.kind(container) === OBJECT ? tape.after(container) : 0
    let total = 0
    for (let at = container + 1; at < end; at = tape.after(at))
      if (cards.of(at) !== NONE) total += box[cards.of(at) * 4 + 3]! + STACK_GAP
    // Higher than wide, because wires leave on the right and cross the columns there.
    const columns = Math.max(1, Math.round(Math.sqrt(total / COLUMN_HEIGHT)))
    let column = 0
    let y = start
    let bottom = start
    for (let at = container + 1; at < end; at = tape.after(at)) {
      const node = cards.of(at)
      if (node === NONE) continue
      const height = box[node * 4 + 3]! + STACK_GAP
      if (column < columns - 1 && y > start && y - start + height / 2 > total / columns) {
        column++
        y = start
      }
      graph.moveNode(node, left + INSET + column * (CARD_WIDTH + STACK_GAP), top + y)
      graph.setFlag(node, HIDDEN, isCollapsed)
      y += height
      bottom = Math.max(bottom, y)
    }
    graph.sizeNode(
      frame,
      isCollapsed ? FRAME_WIDTH : FRAME_WIDTH + column * (CARD_WIDTH + STACK_GAP),
      isCollapsed ? FRAME_HEADER : Math.max(bottom + STACK_GAP, FRAME_HEADER + ROW * 2)
    )
  }

  setCollapsed(node: number, isCollapsed: boolean): void {
    this.graph.setFlag(node, COLLAPSED, isCollapsed)
    this.stackAnew(node)
    this.room.settle()
  }

  /** Stacks components that are others than before, so the frame can get another height. */
  private stackAnew(frame: number): void {
    const before = this.graph.box[frame * 4 + 3]!
    this.stack(frame)
    this.room.note(frame, before)
  }

  /** Uses places that were saved, for the cards there are and those to come. */
  private remember({ places, collapsed }: FlowPositions): void {
    for (const [pointer, place] of places) this.remembered.set(pointer, place)
    this.collapsed.clear()
    for (const pointer of collapsed) this.collapsed.add(pointer)
  }

  /** Moves the cards there are to places that were saved. */
  restore(positions: FlowPositions): void {
    this.room.forget()
    this.remember(positions)
    const { graph } = this
    for (const node of this.pointers.keys()) {
      const pointer = this.pointer(node)
      const place = positions.places.get(pointer)
      if (place) graph.moveNode(node, place[0], place[1])
      if (!graph.hasFlag(node, FRAME)) continue
      graph.setFlag(node, COLLAPSED, positions.collapsed.has(pointer))
      this.stack(node)
    }
    for (const node of this.links.mentioned) {
      const place = positions.places.get(this.mentionKey(node))
      if (place) graph.moveNode(node, place[0], place[1])
    }
  }

  /** Where everything is, to be saved. */
  positions(): { places: Map<string, [number, number]>; collapsed: Set<string> } {
    const { graph } = this
    const collapsed = new Set<string>()
    for (const node of this.pointers.keys())
      if (graph.hasFlag(node, COLLAPSED)) collapsed.add(this.pointer(node))
    return { places: this.placesOf([...this.pointers.keys(), ...this.links.mentioned]), collapsed }
  }

  /** Where some cards are, by the names that the layout file has for them. */
  placesOf(nodes: Iterable<number>): Map<string, [number, number]> {
    const { box } = this.graph
    const places = new Map<string, [number, number]>()
    for (const node of nodes) {
      const name = this.pointers.has(node) ? this.pointer(node) : this.mentionKey(node)
      places.set(name, [Math.round(box[node * 4]!), Math.round(box[node * 4 + 1]!)])
    }
    return places
  }

  /** Names a card that stands for a name, because nothing in the file has a JSON pointer for it. */
  private mentionKey(node: number): string {
    const name = this.links.name(node)
    const text = this.tape.strings.text(name >> 1).replace('\n', ' on ')
    return `${(name & 1) === 0 ? 'event' : 'group'} ${text}`
  }

  /** The JSON pointer of what a card shows. A rename changes it. */
  private pointer(node: number): string {
    const pointer = this.tape.pointer(this.graph.tag[node]!)
    if (this.pointers.has(node)) this.pointers.set(node, pointer)
    return pointer
  }

  /** Gives every new card a place: the one it had, the one that was asked for, or a free one. */
  private place(): void {
    const { graph, unplaced } = this
    let { nextPlace } = this
    const total = this.pointers.size + this.links.mentioned.length
    if (!nextPlace && !this.remembered.size && unplaced.length === total) {
      unplaced.length = 0
      this.arrange()
      return
    }
    const rest: number[] = []
    for (const node of unplaced) {
      if (!graph.isLive(node)) continue
      const key = this.pointers.get(node) ?? this.mentionKey(node)
      const place = (!nextPlace || this.replaced.has(key)) && this.remembered.get(key)
      if (place) this.move(node, place[0], place[1])
      else rest.push(node)
    }
    unplaced.length = 0
    if (!nextPlace && rest.length === total) {
      this.arrange()
      return
    }
    // Include cards still waiting for a place: startOf and putNear see them too.
    const { box } = graph
    let lowest = 0
    if (rest.length > 1 && !nextPlace) {
      for (let at = 0; at < graph.nodeCount; at++) {
        const node = graph.order[at]!
        if (graph.parent[node] === NONE)
          lowest = Math.max(lowest, box[node * 4 + 1]! + box[node * 4 + 3]! + CARD_GAP)
      }
    }
    let last = NONE
    for (const node of rest) {
      const owner = this.links.ownerOf(node)
      if (owner !== NONE && graph.isLive(owner)) {
        const at = owner * 4
        const x = graph.box[at]! + graph.box[at + 2]! + COLUMN_GAP
        this.putNear(node, x, graph.box[at + 1]!, STEPS_REACH)
      } else if (nextPlace) {
        // Somebody chose this place, so the card can cover others. The next card goes below it.
        const { x, y } = nextPlace
        this.move(node, onGrid(x), onGrid(y))
        nextPlace = { x, y: y + box[node * 4 + 3]! + CARD_GAP }
      } else {
        // A unique lowest card of this kind wins startOf and leaves no obstacles below.
        if (
          last !== NONE &&
          last !== node &&
          kindOf(graph.look[last * 2]!) === kindOf(graph.look[node * 2]!)
        )
          this.move(node, onGrid(box[last * 4]!), onGrid(lowest))
        else this.putNear(node, ...this.startOf(node))
      }
      const bottom = box[node * 4 + 1]! + box[node * 4 + 3]! + CARD_GAP
      last = bottom > lowest && this.pointers.has(node) ? node : NONE
      lowest = Math.max(lowest, bottom)
    }
    if (rest.length) this.nextPlace = null
  }

  /** The column where cards of a kind are. */
  private startOf(node: number): [number, number] {
    const { graph } = this
    const kind = kindOf(graph.look[node * 2]!)
    let x = 0
    if (kind === EVENT) x = FRAME_WIDTH + COLUMN_GAP * 2
    else if (kind === GROUP) x = FRAME_WIDTH + CARD_WIDTH * 2 + COLUMN_GAP * 4
    let y = 0
    for (let at = 0; at < graph.nodeCount; at++) {
      const other = graph.order[at]!
      if (other === node || kindOf(graph.look[other * 2]!) !== kind || !this.pointers.has(other))
        continue
      const bottom = graph.box[other * 4 + 1]! + graph.box[other * 4 + 3]! + CARD_GAP
      if (bottom <= y) continue
      x = graph.box[other * 4]!
      y = bottom
    }
    return [x, y]
  }

  /** Moves a card down until it covers nothing, or not at all if that is out of reach. */
  private putNear(node: number, x: number, top: number, reach = Infinity): void {
    const { graph } = this
    const { box, order } = graph
    const width = box[node * 4 + 2]!
    const height = Math.max(box[node * 4 + 3]!, FRAME_HEADER)
    x = onGrid(x)
    let y = top
    for (let isFree = false; !isFree && y - top <= reach;) {
      isFree = true
      for (let at = 0; at < graph.nodeCount; at++) {
        const other = order[at]! * 4
        if (order[at] === node || graph.parent[order[at]!] !== NONE) continue
        if (x >= box[other]! + box[other + 2]! + 20 || box[other]! >= x + width + 20) continue
        if (y >= box[other + 1]! + box[other + 3]! + 20 || box[other + 1]! >= y + height + 20)
          continue
        y = box[other + 1]! + box[other + 3]! + CARD_GAP
        isFree = false
      }
    }
    this.move(node, x, onGrid(y - top <= reach ? y : top))
  }

  /**
   * Arranges all cards the way things happen: what the entity always has, the events that triggers,
   * their steps, and then the groups they add and remove. Most wires run to the right that way, and
   * each card is about as high as what leads to it.
   */
  arrange(): void {
    this.room.forget()
    const { graph } = this
    const { box, order } = graph
    const groups: number[] = []
    const events: number[] = []
    const steps = new Map<number, number[]>()
    let defaults = NONE
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = order[at]!
      const kind = kindOf(graph.look[node * 2]!)
      if (kind === DEFAULTS) defaults = node
      else if (kind === GROUP) groups.push(node)
      else if (kind === EVENT) events.push(node)
      else if (kind !== COMPONENT) {
        const owner = this.links.ownerOf(node)
        const others = steps.get(owner)
        if (others) others.push(node)
        else steps.set(owner, [node])
      }
    }
    // Columns are as high as they need to be for a picture that is a bit wider than high.
    let total = 0
    for (const node of groups) total += box[node * 4 + 2]! * box[node * 4 + 3]!
    for (const node of events) total += (box[node * 4 + 3]! + CARD_GAP) * CARD_WIDTH * 2
    const limit = Math.max(900, Math.sqrt(total) * 1.1)
    let left = 0
    let right = 0
    let y = 0
    if (defaults !== NONE) {
      this.move(defaults, 0, 0)
      left = right = box[defaults * 4 + 2]! + COLUMN_GAP
    }
    /** Puts a card with all its steps, and returns how far down they go. */
    const put = (node: number, x: number, top: number): number => {
      this.move(node, x, top)
      right = Math.max(right, x + box[node * 4 + 2]!)
      let bottom = top + box[node * 4 + 3]!
      let next = top
      for (const step of steps.get(node) ?? []) {
        const stepBottom = put(step, x + CARD_WIDTH + COLUMN_GAP, next)
        next = stepBottom + CARD_GAP
        bottom = Math.max(bottom, stepBottom)
      }
      steps.delete(node)
      return bottom
    }
    /** Puts cards below each other, in as many columns as they need. */
    const fill = (nodes: readonly number[], gap: number): void => {
      y = 0
      for (const node of nodes) {
        if (y && y + box[node * 4 + 3]! > limit) {
          left = right + gap
          y = 0
        }
        y = put(node, left, y) + CARD_GAP
      }
    }
    /** How high the cards are that lead to one, without those that have no place yet. */
    const sourceOf = (node: number, isPlaced: (from: number) => boolean): number => {
      let sum = 0
      let count = 0
      let wire = graph.firstWire[leftPin(graph.firstRow[node]!)]!
      for (; wire !== NONE; wire = graph.nextWire[wire * 2 + 1]!) {
        const from = graph.wireFrom(wire) >> 1
        if (!isPlaced(graph.nodeOfRow(from))) continue
        sum += graph.pinY(rightPin(from))
        count++
      }
      return count ? sum / count : Infinity
    }
    const sources = new Float64Array(graph.nodeEnd)
    const sort = (nodes: number[], isPlaced: (from: number) => boolean): void => {
      for (const node of nodes) sources[node] = sourceOf(node, isPlaced)
      nodes.sort((a, b) => {
        const first = sources[a]!
        const second = sources[b]!
        return first === second ? graph.tag[a]! - graph.tag[b]! : first - second
      })
    }
    sort(events, from => graph.parent[from] === defaults && defaults !== NONE)
    fill(events, COLUMN_GAP)
    if (events.length) left = right + COLUMN_GAP * 1.5
    sort(groups, from => graph.parent[from] === NONE)
    fill(groups, COLUMN_GAP / 2)
    // What components mention.
    left = right + COLUMN_GAP
    fill([...steps.values()].flat(), COLUMN_GAP)
  }
}

const onGrid = (value: number) => Math.round(value / GRID_STEP) * GRID_STEP
