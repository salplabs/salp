import { type Jsonc } from '@salplabs/json-source'
import { GraphView, GRID_STEP, neighbour, type Host, type Theme } from '@salplabs/catena'
import {
  DIVIDED,
  Graph,
  heightOf,
  isRight,
  leftPin,
  NONE,
  pinRow,
  rightPin,
  kindOf,
  rowBits,
  SELECTED,
  type Texts
} from '@salplabs/catena/graph'
import {
  layoutControllerGraph,
  type controllerEdits,
  type ControllerGraph,
  type ControllerState,
  type StatePosition
} from '@salplabs/editor-model'
import type { TransitionInspection } from '@salplabs/model-viewer/core'
import { watchGpuPreference } from '~/settings/idePreferences'
import { readGraphTheme, watchGraphTheme } from '@salplabs/ui/graph-theme'

type Edits = ReturnType<typeof controllerEdits>
export type Positions = Record<string, StatePosition>

export interface ControllerCanvasHost {
  /** Writes an edit. With `from`, only if the transitions of that state are still those shown. */
  edit(change: (edits: Edits, source: Jsonc) => Jsonc | null, from?: string): void
  select(state: string | null): void
  moved(positions: Positions): void
}

/** Kinds of states. */
const STATE = 0
const INITIAL = 1
const CURRENT = 2
/** Types of pins. */
const ENTRY = 1
const TRANSITION = 2
const NEW_TRANSITION = 3
/** Styles of wires: nobody asked for the condition, or what it is now. */
const UNKNOWN = 0
const PASSES = 1
const WAITS = 2
const FAILS = 3

const WIDTH = 260
const COLUMN = WIDTH + 120
const GAP = 40
const MOST_ANIMATIONS = 6

const theme = (): Theme =>
  readGraphTheme(document.body, ({ accent, danger, dimmed, muted, success }) => ({
    kinds: [muted, accent, success],
    pins: [muted, accent, muted, accent],
    wires: [muted, success, dimmed, danger],
    dashed: [false, false, true, true]
  }))

/** Conditions are cut off at the end, where they differ. The editor beside the card has all of it. */
const short = (molang: string) => molang.replace(/\bquery\./g, 'q.').replace(/\bvariable\./g, 'v.')

const animationRows = (state: ControllerState) =>
  Math.max(1, Math.min(MOST_ANIMATIONS, state.animations.length))
const hasScripts = (state: ControllerState) => state.onEntry.length + state.onExit.length > 0
const rowsOf = (state: ControllerState) =>
  1 + animationRows(state) + (hasScripts(state) ? 1 : 0) + state.transitions.length

export const stateHeight = (state: ControllerState) => heightOf(rowsOf(state))

/**
 * An animation controller on a canvas. A state is a card, and each of its transitions is a row with
 * a wire to where it leads, in the order the game tries them.
 */
export class ControllerCanvas implements Host, Texts {
  readonly graph = new Graph()
  readonly view: GraphView
  private readonly nodes = new Map<string, number>()
  /** The state that each card shows. */
  private readonly states: ControllerState[] = []
  private shown: ControllerGraph | null = null
  private current: string | null = null
  private inspected: readonly TransitionInspection[] = []
  /** The state that somebody just added, which is selected as soon as it is there. */
  private added: string | null = null
  private readonly stops: (() => void)[] = []

  constructor(private readonly host: ControllerCanvasHost) {
    this.view = new GraphView(this.graph, this, this)
    const { element } = this.view
    element.setAttribute('role', 'application')
    element.setAttribute('aria-label', 'Controller states')
    element.addEventListener('keydown', this.onKey)
    this.view.shouldFit = true
    // The dock is low, and everything would be too small to read in it.
    this.view.startScale = 0.7
    this.view.setTheme(theme())
    this.stops.push(
      watchGraphTheme(() => this.view.setTheme(theme())),
      watchGpuPreference(isWanted => void this.view.useGpu(isWanted))
    )
  }

  dispose(): void {
    this.stops.forEach(stop => stop())
    this.view.dispose()
  }

  // What is shown

  /** Shows a controller, and keeps the cards, wires and the selection of what is still there. */
  show(controller: ControllerGraph | null, saved: Positions): void {
    const { graph, nodes } = this
    if (controller?.id !== this.shown?.id) this.view.shouldFit = true
    this.adoptRenamed(controller)
    this.shown = controller
    const names = new Set(controller?.states.map(state => state.name))
    for (const [name, node] of nodes)
      if (!names.has(name)) {
        graph.removeNode(node)
        nodes.delete(name)
      }
    if (controller) {
      const positions = layoutControllerGraph(controller, saved, {
        column: COLUMN,
        gap: GAP,
        height: stateHeight
      })
      for (const state of controller.states) this.write(state, positions[state.name]!)
      for (const state of controller.states) this.wire(state)
      this.colour()
      const node = this.added === null ? undefined : nodes.get(this.added)
      if (node !== undefined) {
        this.added = null
        this.select(node)
      }
    }
    this.view.invalidate()
  }

  /** A state that got another name keeps its card. */
  private adoptRenamed(controller: ControllerGraph | null): void {
    const { nodes } = this
    if (!controller || controller.states.length !== nodes.size) return
    const names = new Set(controller.states.map(state => state.name))
    const gone = [...nodes.keys()].filter(name => !names.has(name))
    const fresh = controller.states.filter(state => !nodes.has(state.name))
    if (gone.length !== 1 || fresh.length !== 1) return
    nodes.set(fresh[0]!.name, nodes.get(gone[0]!)!)
    nodes.delete(gone[0]!)
  }

  private write(state: ControllerState, { x, y }: StatePosition): void {
    const { graph, nodes } = this
    let node = nodes.get(state.name)
    if (node === undefined) nodes.set(state.name, (node = graph.addNode(STATE)))
    this.states[node] = state
    const count = rowsOf(state)
    graph.setRowCount(node, count)
    graph.sizeNode(node, WIDTH, heightOf(count))
    graph.moveNode(node, x, y)
    graph.rewrite(node)
    const before = count - state.transitions.length
    for (let at = 1; at < count; at++) {
      const row = graph.firstRow[node]! + at
      const index = at < before ? NONE : at - before
      graph.setRow(row, index === NONE ? 0 : rowBits(0, TRANSITION, index ? 0 : DIVIDED))
      // Rows move when one is added above, and only transitions have wires.
      while (index === NONE && graph.firstWire[rightPin(row)] !== NONE)
        graph.disconnect(graph.firstWire[rightPin(row)]!)
      graph.rowTag[row] = index
    }
  }

  label(row: number): string {
    const { graph } = this
    const state = this.states[graph.nodeOfRow(row)]!
    const { animations } = state
    const index = graph.indexOfRow(row)
    if (!index) return state.name
    if (graph.rowTag[row] !== NONE) return short(state.transitions[graph.rowTag[row]!]!.condition)
    if (index > animationRows(state)) return 'Scripts'
    if (index === MOST_ANIMATIONS && animations.length > MOST_ANIMATIONS)
      return `${animations.length - MOST_ANIMATIONS + 1} more`
    return animations[index - 1]?.name ?? 'No animations'
  }

  detail(row: number): string {
    const { graph } = this
    const node = graph.nodeOfRow(row)
    const state = this.states[node]!
    const index = graph.indexOfRow(row)
    if (!index) return ['', 'initial', 'now'][kindOf(graph.look[node * 2]!)]!
    if (graph.rowTag[row] !== NONE) return state.transitions[graph.rowTag[row]!]!.target
    if (index > animationRows(state))
      return `${state.onEntry.length} in · ${state.onExit.length} out`
    const isMore = index === MOST_ANIMATIONS && state.animations.length > MOST_ANIMATIONS
    return isMore ? '' : short(state.animations[index - 1]?.weight ?? '')
  }

  private wire(state: ControllerState): void {
    const { graph, nodes } = this
    state.transitions.forEach(({ target }, index) => {
      const from = this.pinOf(nodes.get(state.name)!, index)
      const goal = nodes.get(target)
      const to = goal === undefined ? NONE : leftPin(graph.firstRow[goal]!)
      const wire = graph.firstWire[from]!
      if (wire !== NONE && graph.wireTo(wire) === to) return
      if (wire !== NONE) graph.disconnect(wire)
      if (to !== NONE) graph.connect(from, to)
    })
  }

  /** The pin of a transition. */
  private pinOf(node: number, index: number): number {
    const { graph } = this
    let row = graph.firstRow[node]!
    while (graph.rowTag[row] !== index) row++
    return rightPin(row)
  }

  /** Shows which state the entity is in, and which of its transitions would fire. */
  setLive(current: string | null, transitions: readonly TransitionInspection[]): void {
    this.current = current
    this.inspected = transitions
    this.colour()
    this.view.invalidate()
  }

  private colour(): void {
    const { graph, nodes, shown, current, inspected } = this
    if (!shown) return
    for (const state of shown.states) {
      const node = nodes.get(state.name)!
      const isCurrent = state.name === current
      const isInitial = state.name === shown.initial
      const kind = isCurrent ? CURRENT : isInitial ? INITIAL : STATE
      if (kindOf(graph.look[node * 2]!) !== kind) {
        // The header says it too.
        graph.setKind(node, kind)
        graph.rewrite(node)
      }
      graph.setRow(graph.firstRow[node]!, rowBits(ENTRY, NEW_TRANSITION))
      for (let index = 0; index < state.transitions.length; index++) {
        const wire = graph.firstWire[this.pinOf(node, index)]!
        if (wire === NONE) continue
        const value = isCurrent ? inspected[index]?.value : undefined
        const style =
          value === undefined ? UNKNOWN : value === null ? FAILS : value ? PASSES : WAITS
        graph.setWireStyle(wire, style)
      }
    }
  }

  setReadonly(isReadonly: boolean): void {
    this.view.isReadonly = isReadonly
  }

  // Selection

  private nameOf(node: number): string {
    return this.states[node]!.name
  }

  private selection(): number[] {
    const { graph } = this
    return Array.from(graph.order.subarray(0, graph.nodeCount)).filter(node =>
      graph.hasFlag(node, SELECTED)
    )
  }

  private select(node: number): void {
    this.view.selectNone()
    this.view.scene.selectedRow = this.view.scene.selectedWire = NONE
    if (node !== NONE) {
      this.graph.setFlag(node, SELECTED, true)
      this.graph.raise(node)
    }
    this.selected()
    this.view.invalidate()
  }

  /** The place of the only selected card in the window. */
  selectedRect(): DOMRect | null {
    const [node, ...others] = this.selection()
    if (node === undefined || others.length) return null
    const { element, scene } = this.view
    const { box } = this.graph
    const { left, top } = element.getBoundingClientRect()
    const { x, y, scale } = scene
    return new DOMRect(
      left + (box[node * 4]! - x) * scale,
      top + (box[node * 4 + 1]! - y) * scale,
      box[node * 4 + 2]! * scale,
      box[node * 4 + 3]! * scale
    )
  }

  // What the view reports

  legalTypes(pin: number): number {
    return isRight(pin) ? 1 << ENTRY : (1 << TRANSITION) | (1 << NEW_TRANSITION)
  }

  /** From the header a new transition starts. That of a row leads somewhere else from now on. */
  connect(from: number, to: number): void {
    this.lead(from, this.nameOf(this.graph.nodeOfRow(pinRow(to))))
  }

  private lead(
    from: number,
    target: string,
    prepare?: (edits: Edits, text: Jsonc) => Jsonc | null
  ) {
    const { graph } = this
    const state = this.nameOf(graph.nodeOfRow(pinRow(from)))
    const index = graph.rowTag[pinRow(from)]!
    this.host.edit((edits, source) => {
      const text = prepare ? prepare(edits, source) : source
      if (text === null) return null
      return index === NONE
        ? edits.addTransition(text, state, target)
        : edits.setTransitionTarget(text, state, index, target)
    }, state)
  }

  moveWire(wire: number, from: number, to: number): void {
    const { graph } = this
    const before = graph.wireFrom(wire)
    if (before === from) {
      this.connect(from, to)
      return
    }
    // Its start was put on another state, so it is a transition of that one now.
    const state = this.nameOf(graph.nodeOfRow(pinRow(before)))
    const index = graph.rowTag[pinRow(before)]!
    const next = this.nameOf(graph.nodeOfRow(pinRow(from)))
    const target = this.nameOf(graph.nodeOfRow(pinRow(to)))
    if (next === state) return
    this.host.edit((edits, source) => {
      const transition = edits.read(source).states.find(entry => entry.name === state)
      const condition = transition?.transitions[index]?.condition
      const text = edits.removeTransition(source, state, index)
      return text && edits.addTransition(text, next, target, condition)
    }, state)
  }

  /** A wire that ends on the canvas leads to a new state there. */
  dropWire(pin: number, x: number, y: number): void {
    const name = this.freeName()
    const add = (edits: Edits, source: Jsonc) => edits.addState(source, name)
    this.placeNew(name, isRight(pin) ? x : x - WIDTH, y)
    if (isRight(pin)) this.lead(pin, name, add)
    else {
      const target = this.nameOf(this.graph.nodeOfRow(pinRow(pin)))
      this.host.edit((edits, source) => {
        const text = add(edits, source)
        return text && edits.addTransition(text, name, target)
      })
    }
  }

  moved(): void {
    this.host.moved(this.positions())
  }

  selected(): void {
    const [node, ...others] = this.selection()
    this.host.select(node === undefined || others.length ? null : this.nameOf(node))
  }

  open(node: number, _row: number, x: number, y: number): void {
    if (node === NONE && !this.view.isReadonly) this.addState(x, y)
  }

  disconnect(wire: number): void {
    this.disconnectPin(this.graph.wireFrom(wire))
  }

  disconnectPin(pin: number): void {
    // Only transitions have a wire of their own. Others would lose more than anybody can see.
    if (!isRight(pin)) return
    const state = this.nameOf(this.graph.nodeOfRow(pinRow(pin)))
    const index = this.graph.rowTag[pinRow(pin)]!
    this.host.edit((edits, source) => edits.removeTransition(source, state, index), state)
  }

  // Commands

  private positions(): Positions {
    const { box } = this.graph
    return Object.fromEntries(
      Array.from(this.nodes, ([name, node]) => [name, { x: box[node * 4]!, y: box[node * 4 + 1]! }])
    )
  }

  private freeName(): string {
    let index = 1
    while (this.nodes.has(`state_${index}`)) index++
    return `state_${index}`
  }

  private placeNew(name: string, x: number, y: number): void {
    const snap = (at: number) => Math.round(at / GRID_STEP) * GRID_STEP
    this.added = name
    this.host.moved({ ...this.positions(), [name]: { x: snap(x), y: snap(y) } })
  }

  /** Adds a state at a place, or in the middle of the view. */
  addState(x?: number, y?: number): void {
    const { scene } = this.view
    const name = this.freeName()
    this.placeNew(
      name,
      x ?? scene.x + scene.width / scene.scale / 2 - WIDTH / 2,
      y ?? scene.y + scene.height / scene.scale / 3
    )
    this.host.edit((edits, source) => edits.addState(source, name))
  }

  /** Removes the selected wire or transition, or else the selected states. */
  remove(): void {
    const { scene, isReadonly } = this.view
    const { graph } = this
    if (isReadonly) return
    const { selectedWire: wire, selectedRow: row } = scene
    // Their numbers belong to others as soon as they are gone.
    scene.selectedWire = scene.selectedRow = NONE
    if (wire !== NONE) {
      this.disconnect(wire)
      return
    }
    if (row !== NONE && graph.rowTag[row] !== NONE) {
      this.select(NONE)
      this.disconnectPin(rightPin(row))
      return
    }
    const names = this.selection().map(node => this.nameOf(node))
    if (!names.length) return
    this.host.select(null)
    this.host.edit((edits, source) =>
      names.reduce<Jsonc | null>((text, name) => text && edits.removeState(text, name), source)
    )
  }

  private readonly onKey = (event: KeyboardEvent): void => {
    const { view, graph } = this
    if (event.target !== view.element || event.ctrlKey || event.metaKey || event.altKey) return
    const direction = /^Arrow(Left|Right|Up|Down)$/.exec(event.key)?.[1]!.toLowerCase()
    if (direction) {
      const [from] = this.selection()
      const first = graph.nodeCount ? graph.order[0]! : NONE
      const next =
        from === undefined ? first : neighbour(graph, from, direction as 'left' | 'right')
      if (next !== NONE) this.select(next)
    } else if (event.key === 'Escape') {
      if (!view.cancel()) this.select(NONE)
    } else if (event.key === 'Delete' || event.key === 'Backspace') this.remove()
    else if (event.key === 'f' || event.key === 'Home') view.fit()
    else return
    event.preventDefault()
    event.stopPropagation()
  }
}
