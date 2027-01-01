import { prepareGraphs } from '~/utils/graphPreparation'
import { watchGpuPreference } from '~/utils/idePreferences'
import {
  HEADER,
  isRight,
  kindOf,
  leftPin,
  NONE,
  rightPin,
  ROW,
  FRAME,
  COLLAPSED,
  SELECTED
} from '@salplabs/catena/graph'
import { GraphView, Minimap, neighbour, nodeAt, type Host } from '@salplabs/catena'
import { FONT_SIZE, MOST_DETAIL, TEXT_INSET } from '@salplabs/catena/scene'
import {
  ADD_LINK,
  align,
  CARD_WIDTH,
  COMPONENT,
  DEFAULTS,
  EVENT,
  EVENT_IN,
  FlowActions,
  FlowDocument,
  FlowLayoutFile,
  GROUP,
  MENTIONED,
  movable,
  move,
  PIN_NAMES,
  REMOVE_LINK,
  RESPOND,
  STEPS,
  type EventSlot,
  type FlowAlignment,
  type FlowClip,
  type Point,
  type Question,
  type RowValue
} from '@salplabs/editor-flow'
import { ARRAY, OBJECT } from '@salplabs/json-source/tape'
import { EditorDocument, type Changes } from '@salplabs/pegea/document'
import type { ResourceTransaction } from '@salplabs/ide-core/workspace'
import { writeClipboardText } from '@salplabs/ui'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { controlsDialog } from '~/workbench/panels/controlsDialog'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { Cell } from '~/utils/cell'
import { showMessage } from '~/utils/showMessage'
import { FlowCatalogs, type FlowCatalog } from './flowCatalogs'
import { flowNames, type ComponentNames } from './flowNames'
import type { FlowEditorCapabilities } from './flowContracts'
import { flowEditorViewState, withRecent, type FlowEditorViewState } from './flowEditorState'
import { flowMenu, type FlowMenuItem } from './flowMenu'
import type { PaletteSection } from './flowPalette'
import {
  addPalette,
  blockPalette,
  componentPalette,
  findPalette,
  questionPalette,
  stepPalette
} from './flowPalettes'
import { flowTheme } from './flowTheme'
import { watchGraphTheme } from '@salplabs/ui/graph-theme'

prepareGraphs()

export interface FlowPaneOptions {
  readonly filePath: string
  readonly source: DocumentResource
  readonly layout: DocumentResource
  readonly viewState?: Record<string, unknown>
  openSource?(): void
  saveState?(state: FlowEditorViewState): void
}

/** Where a card goes that should have its right or left pin at a point. */
const cardAt = ({ x, y }: Point, hasPinOnRight: boolean): Point => ({
  x: hasPinOnRight ? x - CARD_WIDTH : x,
  y: y - HEADER / 2
})

/** Which wire it is, whatever number it has. */
interface WireMark {
  readonly node: number
  /** The name of what it leads to. */
  readonly target: string
  readonly style: number
  /** Its place among those that look the same. */
  readonly index: number
}

/** Which row it is, wherever an edit moves it. */
interface RowMark {
  readonly node: number
  readonly index: number
  readonly label: string
  /** How many rows its card had. */
  readonly count: number
}

/** What floats over the canvas. There is never more than one, and it moves along with its card. */
export type FlowOverlay =
  | {
      readonly kind: 'palette'
      readonly title: string
      readonly x: number
      readonly y: number
      sections(query: string): PaletteSection[]
    }
  | {
      readonly kind: 'value'
      readonly node: number
      index: number
      readonly value: RowValue
    }
  | {
      readonly kind: 'form'
      readonly node: number
      index: number
      readonly pointer: string
      /** Starts with the list of what can be added. */
      readonly isAdding?: boolean
      /** It shows more than its row by now, so it can stay without it. */
      isWide?: boolean
    }

export interface FlowSelection {
  readonly count: number
  /** The only card that is selected. */
  readonly node: number
  readonly row: number
  readonly wire: number
  readonly summary: string
}

const NOTHING: FlowSelection = { count: 0, node: NONE, row: NONE, wire: NONE, summary: '' }

/** The size of a button in a header, and how far it is from the pin at the right, on the canvas. */
const BUTTON = 20
const BUTTON_INSET = 12
/** Between a button and the texts next to it. */
const BUTTON_GAP = 4
/** Between a card and a new one that is connected to it. */
const CARD_GAP = 60
/** CSS pixels that a finger may move during a tap, as in the view. */
const TAP_REACH = 4
const BLANK = '\u00a0'
/** From further away, nobody could hit them. */
const BUTTONS_SCALE = 0.5

/** A button in the header of a card, which adds something to a frame or an event, or edits a component. */
export const buttonOf = (node: number, isEdit: boolean): number => node * 2 + +isEdit

/** Undo must not take back what was moved in another file, whose cards share the layout file. */
const layoutOwners = new WeakMap<ResourceTransaction, string>()
/** Copies between files. The clipboard of the system has the same as text. */
let clipboard: FlowClip | null = null
let actionCount = 0

/** One open flow editor: what the canvas and its overlays can do to an entity and its layout. */
export class FlowPane implements Host {
  readonly flow: FlowDocument
  readonly actions: FlowActions
  readonly view: GraphView
  readonly catalogs: FlowCatalogs
  readonly minimap: Minimap

  readonly overlay = new Cell<FlowOverlay | null>(null)
  readonly selection = new Cell<FlowSelection>(NOTHING)
  readonly menuItems = new Cell<readonly (readonly FlowMenuItem[])[]>([])
  readonly state: Cell<FlowEditorViewState>
  readonly isReadonly = new Cell(false)
  readonly isBroken = new Cell(false)
  /** Why there is nothing to see: the entity has nothing yet, or the file has no entity. */
  readonly emptiness = new Cell<'entity' | 'file' | null>(null)
  readonly layoutError = new Cell<string | null>(null)
  readonly stats = new Cell('')
  readonly zoom = new Cell(100)
  /** The buttons in the headers on the screen, see {@link buttonOf}. */
  readonly buttons = new Cell<readonly number[]>([])
  /** Inside of the view, so that the wheel and the pointer do the same above a button. */
  readonly buttonLayer = document.createElement('div')

  private readonly layoutFile: FlowLayoutFile
  private readonly key: string
  /** The user has put something somewhere, so the places are worth a file. */
  private hasPlaces = false
  /** What the layout file said about this entity the last time. */
  private layoutSource = ''
  /** Wires get other numbers when their card is read again, so this says which one is selected. */
  private wireMark: WireMark | null = null
  private rowMark: RowMark | null = null
  private overlayMark: RowMark | null = null
  /** Steps with the arrow keys are one step for undo, until something else happens. */
  private nudged = ''
  private nudgeGroup = ''
  private isSavingLayout = false
  private isClosing = false
  private isDisposed = false
  private readonly stops: (() => void)[] = []
  private slots: FlowCatalog['slots'] = null
  /** What components are called now. */
  naming: ComponentNames
  private overlayElement: HTMLElement | null = null
  private readonly buttonElements: { button: number; element: HTMLElement }[] = []
  /** Those of this frame, which are used again so that moving the camera makes no garbage. */
  private readonly shownButtons: number[] = []
  /** Changes when cards could be called something else, for the names of their buttons. */
  private readonly named = new Cell(0)
  /** The button that a finger went down on. */
  private touched = NONE
  private touchedX = 0
  private touchedY = 0
  private font = ''
  private readonly ruler = document.createElement('canvas').getContext('2d')
  /** Of frames, by their node. Every frame that is drawn needs them, and measuring makes garbage. */
  private readonly nameWidths: (number | undefined)[] = []
  /** As wide as a button, in the font of the cards. */
  private blanks = ''
  private overlayWidth = 0
  private overlayHeight = 0
  private readonly overlaySize: ResizeObserver | undefined
  private matches: readonly number[] = []
  private match = -1

  constructor(private readonly options: FlowPaneOptions) {
    const { source, layout, filePath, viewState } = options
    this.key = normalizeDocumentPath(filePath).toLowerCase()
    this.state = new Cell(flowEditorViewState(viewState))
    this.layoutFile = new FlowLayoutFile(layout.document)
    const saved = this.layoutFile.read(this.key)
    this.naming = flowNames([], this.state.now.showsKeys)
    this.flow = new FlowDocument(source.document, saved ?? undefined, this.naming)
    this.actions = new FlowActions(this.flow)
    this.view = new GraphView(
      this.flow.graph,
      { label: row => this.flow.label(row), detail: row => this.detail(row) },
      this
    )
    this.catalogs = new FlowCatalogs(filePath, source.document, () => {
      const { tape } = this.flow
      const version = tape.count ? tape.named(0, 'format_version') : NONE
      return version === NONE ? undefined : tape.value(version)
    })
    const { element } = this.view
    element.setAttribute('role', 'application')
    element.setAttribute('aria-label', 'Flow graph')
    element.addEventListener('keydown', this.onKey)
    element.addEventListener(
      'pointerdown',
      () => {
        this.touched = NONE
        // What has been typed counts, as with every other way out.
        if (this.overlay.now?.kind === 'value') element.focus({ preventScroll: true })
        this.close(false)
      },
      { capture: true }
    )
    // The view can put another surface on top of what is there, for example that of the GPU.
    this.buttonLayer.style.cssText = 'position:absolute;left:0;top:0;z-index:1'
    element.append(this.buttonLayer)
    // A click on a button must not move its card. What it opens takes the focus from the canvas.
    this.buttonLayer.addEventListener('pointerdown', event => {
      if (event.pointerType !== 'touch') {
        if (event.button) return
        event.stopPropagation()
        element.focus({ preventScroll: true })
        return
      }
      // A finger can be one of two, so the view hears of it. It then gets the click as well.
      const { target } = event
      const touched = this.buttonElements.find(other => other.element.contains(target as Node))
      this.touched = touched && event.isPrimary ? touched.button : NONE
      this.touchedX = event.clientX
      this.touchedY = event.clientY
    })
    element.addEventListener('click', event => {
      const { touched } = this
      this.touched = NONE
      // A finger that has moved a card or the canvas can still end in a click.
      const way = Math.hypot(event.clientX - this.touchedX, event.clientY - this.touchedY)
      if (touched !== NONE && way < TAP_REACH && !this.buttonLayer.contains(event.target as Node))
        this.pressButton(touched)
    })
    this.buttonLayer.addEventListener('mousedown', event => event.preventDefault())
    this.buttonLayer.addEventListener('dblclick', event => event.stopPropagation())
    const theme = flowTheme(document.body)
    this.font = theme.font
    this.view.setTheme(theme)
    this.minimap = new Minimap(this.view, theme)
    this.view.isSnapping = this.state.now.isSnapping
    this.clearCorner()
    const { viewport } = this.state.now
    if (viewport) this.view.lookAt(viewport.x, viewport.y, viewport.scale)
    else this.view.shouldFit = true
    if (typeof ResizeObserver !== 'undefined')
      this.overlaySize = new ResizeObserver(([entry]) => {
        const { offsetWidth, offsetHeight } = entry!.target as HTMLElement
        this.overlayWidth = offsetWidth
        this.overlayHeight = offsetHeight
        this.placeOverlay()
      })
    document.fonts?.addEventListener('loadingdone', this.onFont)
    this.stops.push(
      () => document.fonts?.removeEventListener('loadingdone', this.onFont),
      watchGraphTheme(() => {
        const next = flowTheme(document.body)
        this.font = next.font
        this.onFont()
        this.view.setTheme(next)
        this.minimap.setTheme(next)
      }),
      this.flow.subscribe(this.onSource),
      this.layoutFile.subscribe(this.onLayout)
    )
    let known: FlowCatalog['components'] = []
    this.catalogs.catalog.onChange = ({ slots, components }) => {
      if (components !== known) {
        known = components
        this.rename()
      }
      if (!slots || slots === this.slots) return
      this.slots = slots
      this.flow.setTriggers(slots)
      this.view.invalidate()
    }
    this.readLayout()
    this.onSource()
    this.stops.push(watchGpuPreference(isWanted => void this.view.useGpu(isWanted)))
  }

  setReadonly(isReadonly: boolean): void {
    this.isReadonly.set(isReadonly)
    this.view.isReadonly = isReadonly || this.flow.isBroken
    // The next frame shows or hides the buttons in the headers.
    this.rewriteHeaders()
  }

  get canEdit(): boolean {
    return !this.isReadonly.now && !this.flow.isBroken && !this.isClosing
  }

  // Following the two files

  private readonly onSource = (): void => {
    const { flow, view } = this
    const { graph, isBroken } = flow
    this.isBroken.set(isBroken && !!flow.document.text.length)
    view.isReadonly = this.isReadonly.now || isBroken
    this.emptiness.set(
      graph.nodeCount ? null : isBroken || flow.entity === NONE ? 'file' : 'entity'
    )
    this.stats.set(`${graph.nodeCount} cards · ${graph.wireCount} wires`)
    // Pins, rows and wires can be others now.
    if (view.scene.wirePin !== NONE) view.cancel()
    view.scene.selectedWire = this.markedWire()
    view.scene.selectedRow = this.rowOf(this.rowMark)
    const overlay = this.overlay.now
    if (overlay?.kind === 'palette') this.close()
    else if (overlay && !isBroken) {
      const row = this.rowOf(this.overlayMark)
      const entry = row === NONE ? NONE : flow.entryOfRow(row)
      const isThere =
        entry !== NONE &&
        (overlay.kind === 'value' || overlay.isWide || flow.tape.pointer(entry) === overlay.pointer)
      if (!isThere) {
        // It stays where it is on the screen.
        if (overlay.kind === 'form' && overlay.isWide) this.overlayMark = null
        else this.close()
      } else {
        overlay.index = graph.indexOfRow(row)
        this.overlayMark = this.markRow(row)
      }
    }
    const { count, wire } = this.selection.now
    if (count || wire !== NONE) this.selected()
    this.named.set(this.named.now + 1)
    this.nameWidths.length = 0
    view.invalidate()
  }

  private readonly onLayout = (): void => {
    if (this.isSavingLayout) return
    // All entities share the file, and one that is broken for now says nothing about any of them.
    const { error } = this.layoutFile
    this.layoutError.set(error)
    if (error || this.layoutFile.sourceOf(this.key) === this.layoutSource) return
    this.readLayout()
    this.view.invalidate()
  }

  private readLayout(): void {
    const { flow, layoutFile, key } = this
    this.layoutError.set(layoutFile.error)
    const saved = layoutFile.read(key)
    if (saved) {
      flow.restore(saved)
      // The file can arrive after the entity, when everything was arranged already.
      if (!this.hasPlaces && !this.state.now.viewport) this.view.shouldFit = true
    } else if (this.hasPlaces) flow.arrange()
    this.hasPlaces = !!saved
    this.layoutSource = layoutFile.sourceOf(key)
  }

  /** Writes where the cards are. Without a step for undo, it only follows other edits. */
  private saveLayout(moved?: readonly number[], group = `flow-layout-${++actionCount}`): void {
    const { flow, layoutFile, key, options } = this
    const { layout } = options
    if (this.isReadonly.now || this.isClosing || layoutFile.error) return
    this.hasPlaces = true
    this.nudged = ''
    const changes =
      (moved && layoutFile.move(key, flow.placesOf(moved))) ??
      layoutFile.write(key, flow.positions())
    if (!changes.length) return
    this.isSavingLayout = true
    try {
      layout.document.edit({ changes, group })
    } finally {
      this.isSavingLayout = false
      this.layoutSource = layoutFile.sourceOf(key)
    }
    const transaction = layout.transactionEntries('undo').at(-1)
    if (transaction) layoutOwners.set(transaction, key)
  }

  /** Brings the layout file up to date with cards that were added, renamed or removed. */
  async flush(): Promise<void> {
    const { flow, layoutFile, key, options } = this
    const { layout } = options
    if (this.isReadonly.now || this.isClosing || !this.hasPlaces || flow.isBroken) return
    let places = flow.positions()
    let error: string | null = null
    // Other panes write their entries too, so this one looks at the file when it is its turn.
    const write = (): Changes => {
      if (!this.isDisposed) places = flow.positions()
      const file = this.isDisposed ? new FlowLayoutFile(layout.document) : layoutFile
      try {
        ;({ error } = file)
        return file.write(key, places)
      } finally {
        if (this.isDisposed) file.dispose()
      }
    }
    await layout.flushEdits()
    try {
      // Somebody who moves a card at this moment writes all places too, and goes first.
      for (let attempt = 0; attempt < 3; attempt++)
        // Undo goes back to what somebody did, and nobody did this.
        if (await layout.edit(write, { addHistory: false })) {
          if (error) throw new Error(error)
          return
        }
      throw new Error(layout.snapshot().editError ?? 'Could not save the places of the cards.')
    } finally {
      if (!this.isDisposed) this.layoutSource = layoutFile.sourceOf(key)
    }
  }

  repairLayout(): void {
    if (this.isReadonly.now) return
    const { document } = this.options.layout
    document.edit({
      changes: [{ from: 0, to: document.text.length, insert: document.text.create('') }]
    })
    this.saveLayout()
    this.layoutError.set(this.layoutFile.error)
  }

  // Edits

  /** Edits with the same group are one step for undo. New cards go to `place`. */
  apply(changes: Changes | null, group?: string, place = this.view.pointerPlace): boolean {
    if (!changes?.length || !this.canEdit) return false
    this.nudged = ''
    this.flow.nextPlace = place
    const isApplied = this.options.source.document.edit({ changes, group })
    this.flow.nextPlace = null
    return isApplied
  }

  nextGroup(): string {
    return `flow-${++actionCount}`
  }

  private latest(direction: 'undo' | 'redo'): DocumentResource | null {
    const { source, layout } = this.options
    const next = (resource: DocumentResource) => {
      const step = resource.transactionEntries(direction).at(direction === 'undo' ? -1 : 0)
      // Another file has dropped this step, so it can't be moved and blocks those behind it.
      return step?.isForgotten ? undefined : step
    }
    const mine = next(source)
    const other = next(layout)
    if (!other || layoutOwners.get(other) !== this.key) return mine ? source : null
    if (!mine) return layout
    const isLayout = direction === 'undo' ? other.order > mine.order : other.order < mine.order
    return isLayout ? layout : source
  }

  private canMoveHistory(direction: 'undo' | 'redo'): boolean {
    return !this.isReadonly.now && !!this.latest(direction)
  }

  private async moveHistory(direction: 'undo' | 'redo'): Promise<boolean> {
    const resource = this.latest(direction)
    if (!resource || this.isReadonly.now || this.isClosing) return false
    this.close()
    return resource[direction]()
  }

  connectPins(from: number, to: number, removes = false, group?: string): void {
    this.settle(this.actions.connect(from, to, { removes }), group)
  }

  /** Applies an edit, or asks what it still needs to know. */
  private settle(result: Changes | Question | null, group?: string): void {
    if (!result) return
    if ('kind' in result) this.ask(result)
    else this.apply(result, group)
  }

  private ask(question: Question): void {
    const { flow, catalogs } = this
    this.askedAt = this.view.pointerPlace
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
      if (answers.length === 1 && !this.actions.isSlotUsed(first!.component, first!.slot)) {
        this.answer(question, first!.component, first!.slot)
        return
      }
    }
    this.openOverlay({
      kind: 'palette',
      title: `What triggers ${question.event}?`,
      ...place,
      sections: query => questionPalette(this, question, answers, query)
    })
  }

  answer(question: Question, component: number, slot: EventSlot): void {
    const { actions, flow } = this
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
    const pointer = tape.pointer(flow.entryOfWire(replaces))
    const group = this.nextGroup()
    if (!this.apply(answer(), group)) return
    const old = tape.find(pointer)
    for (let wire = 0; old !== NONE && wire < graph.wireEnd; wire++)
      if (graph.isWire(wire) && flow.entryOfWire(wire) === old) {
        this.apply(actions.disconnect(wire), group)
        return
      }
  }

  /** Where the pointer was when a question came up. */
  private askedAt: Point = { x: 0, y: 0 }

  /** The wire that gets another start goes first, and both are one step for undo. */
  private settleQuestion({ replaces }: Question, answer: () => Changes | null): boolean {
    const group = this.nextGroup()
    if (replaces !== undefined) {
      // Validate before disconnecting. Afterwards the tape offsets may have changed.
      if (!answer()?.length || !this.apply(this.actions.disconnect(replaces), group)) return false
    }
    // A new event between the component and the group goes before the group.
    const { x, y } = this.askedAt
    return this.apply(answer(), group, cardAt({ x: x - CARD_GAP, y }, true))
  }

  /** The wires that look the same from both of their ends, in the order of the file. */
  private wiresLike({ node, target, style }: Omit<WireMark, 'index'>): number[] {
    const { flow } = this
    const { graph } = flow
    const wires: number[] = []
    for (let wire = 0; wire < graph.wireEnd; wire++) {
      if (!graph.isWire(wire) || graph.wireStyle(wire) !== style) continue
      const isFrom = graph.nodeOfRow(graph.wireFrom(wire) >> 1) === node
      if (isFrom && flow.label(graph.wireTo(wire) >> 1) === target) wires.push(wire)
    }
    return wires.sort((a, b) => flow.entryOfWire(a) - flow.entryOfWire(b))
  }

  private markWire(wire: number): void {
    const { flow } = this
    const { graph } = flow
    if (wire === NONE || !graph.isWire(wire)) {
      this.wireMark = null
      return
    }
    const mark = {
      node: graph.nodeOfRow(graph.wireFrom(wire) >> 1),
      target: flow.label(graph.wireTo(wire) >> 1),
      style: graph.wireStyle(wire)
    }
    this.wireMark = { ...mark, index: this.wiresLike(mark).indexOf(wire) }
  }

  private markedWire(): number {
    const { wireMark } = this
    return wireMark ? (this.wiresLike(wireMark)[wireMark.index] ?? NONE) : NONE
  }

  private markRow(row: number): RowMark | null {
    const { flow } = this
    const { graph } = flow
    if (row === NONE) return null
    const node = graph.nodeOfRow(row)
    const count = graph.rowCount[node]!
    return { node, index: graph.indexOfRow(row), label: flow.label(row), count }
  }

  /** The row that a mark stands for now, or {@link NONE} if nobody can tell. */
  private rowOf(mark: RowMark | null): number {
    const { flow } = this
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

  // What the view reports

  legalTypes(pin: number): number {
    return this.actions.legalTypes(pin)
  }

  canConnect(from: number, to: number): boolean {
    return this.actions.canConnect(from, to)
  }

  connect(from: number, to: number, event: PointerEvent): void {
    this.connectPins(from, to, event.altKey)
  }

  disconnect(wire: number): void {
    this.apply(this.actions.disconnect(wire))
  }

  disconnectPin(pin: number): void {
    this.apply(this.actions.disconnectAll(pin))
  }

  moveWire(wire: number, from: number, to: number): void {
    const { actions, flow } = this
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
    const group = this.nextGroup()
    if (!this.apply(actions.disconnect(wire), group) || !graph.isLive(node)) return
    const first = graph.firstRow[node]!
    for (let row = first; row < first + graph.rowCount[node]!; row++)
      if (graph.pinType(rightPin(row)) === type && flow.label(row) === label) {
        this.connectPins(rightPin(row), to, false, group)
        return
      }
  }

  dropWire(pin: number, x: number, y: number): void {
    this.add(pin, x, y)
  }

  moved(nodes: Int32Array, count: number, x: number, y: number): void {
    const { flow, view } = this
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
        const changes = this.actions.moveComponents(components, frame)
        if (!changes) showMessage('flow', 'This group already has that component')
        this.apply(changes)
      }
      for (const parent of frames) if (graph.isLive(parent)) flow.stack(parent)
      view.invalidate()
    }
    if (cards.length) this.saveLayout(cards)
  }

  selected(): void {
    const { flow, view } = this
    const { selectedWire: wire, selectedRow: row } = view.scene
    const nodes = flow.selected()
    const node = nodes.length === 1 ? nodes[0]! : NONE
    this.markWire(wire)
    this.rowMark = this.markRow(row)
    this.selection.set({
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

  /** A double click. */
  open(node: number, row: number, x: number, y: number): void {
    if (node === NONE) this.add(NONE, x, y)
    else if (row !== NONE) this.edit(row)
  }

  menu(_event: MouseEvent, node: number, pin: number, wire: number, x: number, y: number): void {
    const { graph } = this.flow
    if (node !== NONE && !graph.hasFlag(node, SELECTED)) this.select([node])
    else if (node === NONE && wire !== NONE) {
      this.select([])
      this.view.scene.selectedWire = wire
      this.selected()
    }
    this.close(false)
    this.menuItems.set(flowMenu(this, { node, pin, wire, x, y }))
  }

  rested(): void {
    const { x, y, scale } = this.view.scene
    this.zoom.set(Math.round(scale * 100))
    this.remember({ viewport: { x, y, scale } })
  }

  drawn(): void {
    // The first frame comes before the constructor has made it.
    this.minimap?.update()
    this.placeOverlay()
    this.placeButtons()
  }

  // Buttons in headers

  bindButton(button: number, element: HTMLElement): void {
    this.buttonElements.push({ button, element })
    this.placeButton(button, element)
  }

  releaseButton(element: HTMLElement): void {
    const at = this.buttonElements.findIndex(other => other.element === element)
    if (at >= 0) this.buttonElements.splice(at, 1)
  }

  /** Runs in every frame. Solid only hears of buttons that come or go. */
  private placeButtons(): void {
    const { view, flow, buttons, shownButtons: shown } = this
    const { scene } = view
    const { data, count } = scene.visible
    shown.length = 0
    if (scene.scale >= BUTTONS_SCALE && !flow.isBroken)
      for (let at = 0; at < count; at++) {
        const node = data[at]!
        const kind = this.buttonKind(node)
        if (!kind || (kind === 'add' && view.isReadonly)) continue
        if (this.canShowButton(node)) shown.push(buttonOf(node, kind === 'edit'))
      }
    const { now } = buttons
    if (shown.length !== now.length || shown.some((button, at) => button !== now[at]))
      buttons.set(shown.slice())
    for (const { button, element } of this.buttonElements) this.placeButton(button, element)
  }

  /** What the button of a card does. Components have a pencil, and what has parts has a plus. */
  private buttonKind(node: number): 'add' | 'edit' | null {
    const { graph } = this.flow
    const kind = kindOf(graph.look[node * 2]!)
    if (graph.hasFlag(node, FRAME) || kind === EVENT || kind === STEPS) return 'add'
    return kind === COMPONENT ? 'edit' : null
  }

  /** The middle of the button of a card, on the canvas. */
  private buttonX(node: number): number {
    const { box } = this.flow.graph
    return box[node * 4]! + box[node * 4 + 2]! - BUTTON_INSET - BUTTON / 2
  }

  /**
   * Whether the button of a frame is next to its name. Names are cut off before it, but they grow
   * when they are far away.
   */
  private hasButtonRoom(frame: number): boolean {
    const { flow, view } = this
    const { graph } = flow
    const end = graph.box[frame * 4 + 2]! - BUTTON_INSET - BUTTON
    const known = this.nameWidths[frame]
    const name = known ?? this.measure(flow.label(graph.firstRow[frame]!), 600)
    this.nameWidths[frame] = name
    const shown = Math.min(name, end - TEXT_INSET - BUTTON_GAP)
    return TEXT_INSET + shown * Math.max(1, 0.75 / view.scene.scale) <= end
  }

  private measure(text: string, weight: number): number {
    const { ruler, font } = this
    if (ruler) ruler.font = `${weight} ${FONT_SIZE}px ${font}`
    // Without a canvas, about as wide as most letters are.
    return ruler?.measureText(text).width ?? text.length * FONT_SIZE * 0.6
  }

  /** What a header says at its right. A button there has blanks below it, which move the text. */
  private detail(row: number): string {
    const { flow } = this
    const { graph } = flow
    const text = flow.detail(row)
    const node = graph.nodeOfRow(row)
    if (graph.indexOfRow(row)) return text
    const kind = this.buttonKind(node)
    if (!kind || (kind === 'add' && this.isReadonly.now)) return text
    const room = BUTTON_INSET + BUTTON + BUTTON_GAP - TEXT_INSET
    this.blanks ||= BLANK.repeat(Math.ceil(room / this.measure(BLANK, 400)))
    if (!text) return this.blanks
    // A text that is cut off by the view would lose the blanks first.
    const most = (graph.box[node * 4 + 2]! - TEXT_INSET * 2) * MOST_DETAIL
    const width = this.measure(text, 400)
    const rest = most - this.measure(this.blanks, 400)
    if (width <= rest) return text + this.blanks
    let kept = Math.floor((text.length * rest) / width)
    while (kept > 0 && this.measure(`${text.slice(0, kept)}…`, 400) > rest) kept--
    return `${text.slice(0, kept)}…${this.blanks}`
  }

  private readonly onFont = (): void => {
    this.nameWidths.length = 0
    this.blanks = ''
    this.rewriteHeaders()
  }

  private rewriteHeaders(): void {
    const { graph } = this.flow
    for (let at = 0; at < graph.nodeCount; at++) graph.rewrite(graph.order[at]!)
    this.view.invalidate()
  }

  private isKind(node: number, kind: number): boolean {
    return kindOf(this.flow.graph.look[node * 2]!) === kind
  }

  /** What a button does. A new card can have the number of one that is gone, so this can change. */
  buttonAction(button: number): string {
    const { value: version } = this.named
    if (button & 1) return 'Edit component'
    if (version >= 0 && this.isKind(button >> 1, STEPS)) return 'Add step'
    return version >= 0 && this.isKind(button >> 1, EVENT) ? 'Add response' : 'Add component'
  }

  /** What a button does and to which card, for those who can't see where it is. */
  buttonLabel(button: number): string {
    const action = this.buttonAction(button)
    const node = button >> 1
    const name = this.flow.graph.isLive(node) ? this.title(node) : ''
    return button & 1 ? `${action} ${name}` : `${action} to ${name}`
  }

  private buttonY(node: number): number {
    const { graph } = this.flow
    return this.rowY(graph.firstRow[node]!)
  }

  private rowY(row: number): number {
    return this.flow.graph.pinY(leftPin(row))
  }

  /** Buttons are above all cards, so those of a card behind another one must go. */
  private canShowButton(node: number): boolean {
    const { graph } = this.flow
    const top = nodeAt(graph, this.buttonX(node), this.buttonY(node), this.view.scene.visible)
    return top === node && (!graph.hasFlag(node, FRAME) || this.hasButtonRoom(node))
  }

  private placeButton(button: number, element: HTMLElement): void {
    const { scene } = this.view
    const node = button >> 1
    if (!this.flow.graph.isLive(node)) return
    const x = (this.buttonX(node) - BUTTON / 2 - scene.x) * scene.scale
    const y = (this.buttonY(node) - BUTTON / 2 - scene.y) * scene.scale
    element.style.transform = `translate(${x}px,${y}px) scale(${scene.scale})`
  }

  pressButton(button: number): void {
    const { graph } = this.flow
    const node = button >> 1
    if (!graph.isLive(node)) return
    this.select([node])
    if (button & 1) this.edit(graph.firstRow[node]!, true)
    else this.addToCard(node)
  }

  // What is selected

  select(nodes: readonly number[], row = NONE): void {
    const { view, flow } = this
    view.selectNone()
    view.scene.selectedWire = NONE
    for (const node of nodes) flow.graph.setFlag(node, SELECTED, true)
    view.scene.selectedRow = row
    this.selected()
    view.invalidate()
  }

  private kindName(node: number): string {
    const kind = kindOf(this.flow.graph.look[node * 2]!)
    return ['Components', 'Component', 'Component group', 'Event', 'Steps', 'Mentioned'][kind]!
  }

  /** Calls everything what the language server or the file calls it now. */
  private rename(): void {
    const { flow, view } = this
    const selected = this.rowOf(this.rowMark)
    const open = this.rowOf(this.overlayMark)
    this.naming = flowNames(this.catalogs.catalog.now.components, this.state.now.showsKeys)
    flow.setNames(this.naming)
    this.rowMark = this.markRow(selected)
    this.overlayMark = this.markRow(open)
    this.selected()
    this.named.set(this.named.now + 1)
    this.nameWidths.length = 0
    view.invalidate()
  }

  toggleKeys(): void {
    this.remember({ showsKeys: !this.state.now.showsKeys })
    this.rename()
  }

  title(node: number): string {
    const { flow } = this
    return flow.label(flow.graph.firstRow[node]!)
  }

  /** The name that a card has in the file, if what it shows is there. */
  keyOf(node: number): string {
    const { graph, tape } = this.flow
    const entry = graph.tag[node]!
    return entry === NONE || tape.key(entry) < 0 ? '' : tape.keyText(entry)
  }

  /** What a card can be found by, however it is called now. */
  wordsOf(node: number): string {
    const key = this.keyOf(node)
    const isComponent = kindOf(this.flow.graph.look[node * 2]!) === COMPONENT
    return isComponent ? `${key} ${this.naming.title(key)}`.toLowerCase() : ''
  }

  /** A card, and one of its rows if it is not the first one. */
  describePart(node: number, index: number): string {
    const { flow } = this
    const title = this.title(node)
    return index ? `${title} · ${flow.label(flow.graph.firstRow[node]! + index)}` : title
  }

  private describe(node: number, row: number): string {
    const { flow } = this
    const name = `${this.kindName(node)} ${this.title(node)}`
    if (row === NONE || !flow.graph.indexOfRow(row)) return name
    return `${name}: ${flow.label(row)} ${flow.detail(row)}`
  }

  private describeWire(wire: number): string {
    const { graph } = this.flow
    const from = graph.nodeOfRow(graph.wireFrom(wire) >> 1)
    const to = graph.nodeOfRow(graph.wireTo(wire) >> 1)
    const verb = ['triggers', 'adds', 'removes', 'continues with'][graph.wireStyle(wire)]!
    return `${this.title(from)} ${verb} ${this.title(to)}`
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

  selectAll(): void {
    const { graph } = this.flow
    this.select(Array.from(graph.order.subarray(0, graph.nodeCount)))
  }

  // Adding

  /** Opens the list of everything that fits at a pin, or on the canvas. */
  add(pin = NONE, x?: number, y?: number): void {
    if (!this.canEdit) return
    const place = x === undefined ? this.view.pointerPlace : { x, y: y! }
    const { graph } = this.flow
    this.openOverlay({
      kind: 'palette',
      title:
        pin === NONE
          ? 'Add'
          : graph.hasFlag(graph.nodeOfRow(pin >> 1), FRAME)
            ? 'Add or connect'
            : PIN_NAMES[graph.pinType(pin)]!,
      ...place,
      sections: query => addPalette(this, pin, place, query)
    })
  }

  /** Where a list opens that belongs to a row, which is below the button in a header. */
  private belowRow(row: number): Point {
    const node = this.flow.graph.nodeOfRow(row)
    return { x: this.buttonX(node) - BUTTON / 2, y: this.rowY(row) + BUTTON / 2 + 4 }
  }

  /** Opens the list of what a card with a plus can get. */
  private addToCard(node: number): void {
    const { firstRow } = this.flow.graph
    if (this.isKind(node, EVENT)) this.addToBlock(firstRow[node]!)
    else if (this.isKind(node, STEPS)) this.addToSteps(node)
    else this.addToFrame(node)
  }

  /** Opens the list of the components that a frame does not have yet, at a place or below its button. */
  addToFrame(frame: number, place = this.belowRow(this.flow.graph.firstRow[frame]!)): void {
    if (!this.canEdit) return
    this.openOverlay({
      kind: 'palette',
      title: `Add to ${this.title(frame)}`,
      ...place,
      sections: query => componentPalette(this, frame, place, query)
    })
  }

  /** Opens the list of what the event or step of a row can do. */
  addToBlock(row: number, place?: Point): void {
    const block = this.actions.blockRow(row)
    if (!this.canEdit || block === NONE) return
    const { graph } = this.flow
    this.openOverlay({
      kind: 'palette',
      title: `Add to ${this.describePart(graph.nodeOfRow(block), graph.indexOfRow(block))}`,
      ...(place ?? this.belowRow(block)),
      sections: query => blockPalette(this, block, query)
    })
  }

  /** Opens the list of what a new step can do. */
  private addToSteps(node: number): void {
    if (!this.canEdit) return
    this.openOverlay({
      kind: 'palette',
      title: `Add to ${this.title(node)}`,
      ...this.belowRow(this.flow.graph.firstRow[node]!),
      sections: query => stepPalette(this, node, query)
    })
  }

  find(): void {
    const { scene } = this.view
    this.openOverlay({
      kind: 'palette',
      title: 'Find a card',
      x: scene.x + (scene.width / 2 - 170) / scene.scale,
      y: scene.y + 48 / scene.scale,
      sections: query => {
        const { sections, nodes } = findPalette(this, query)
        this.matches = nodes
        this.match = -1
        return sections
      }
    })
  }

  findNext(): void {
    const nodes = this.matches.filter(node => this.flow.graph.isLive(node))
    if (!nodes.length) {
      this.find()
      return
    }
    this.match = (this.match + 1) % nodes.length
    this.show(nodes[this.match]!)
  }

  /** Adds an event or a group and has its name typed, unless it has one already. */
  addNamed(
    section: 'events' | 'component_groups',
    name: string | null,
    place: Point,
    pin = NONE,
    removes = false
  ): void {
    const { flow, actions } = this
    const { graph, tape } = flow
    const isGroup = section === 'component_groups'
    const identifier = tape.find('/minecraft:entity/description/identifier')
    const space = (identifier === NONE ? null : tape.string(identifier))?.split(':')[0] || 'demo'
    const free = name ?? actions.freeName(section, `${space}:${isGroup ? 'group' : 'event'}`)
    const group = this.nextGroup()
    const isAdded = this.apply(
      actions.addMember(section, free, {}),
      group,
      pin === NONE ? place : cardAt(place, !isRight(pin))
    )
    const node = flow.cardOf(free, isGroup)
    if (!isAdded || node === NONE) {
      showMessage('flow', `There is a ${isGroup ? 'group' : 'event'} with this name already`)
      return
    }
    this.hasPlaces = true
    if (pin !== NONE) {
      const header = graph.firstRow[node]!
      if (pin & 1) this.connectPins(pin, leftPin(header), removes, group)
      else this.connectPins(rightPin(header), pin, removes, group)
    }
    this.select([node])
    if (!name) this.edit(graph.firstRow[node]!)
  }

  /** The frame that a component goes to: at a place, or the selected one. */
  frameFor(place: Point): number {
    const frame = this.view.frameAt(place.x, place.y)
    if (frame !== NONE) return frame
    const { graph } = this.flow
    const [node] = this.flow.selected()
    if (node === undefined) return NONE
    const owner = graph.parent[node] === NONE ? node : graph.parent[node]!
    return graph.hasFlag(owner, FRAME) ? owner : NONE
  }

  /** Adds a component to a frame, or to the components that the entity always has. */
  addComponent(name: string, value: unknown, place: Point, owner = NONE): void {
    const { flow, actions } = this
    const frame = owner === NONE ? this.frameFor(place) : owner
    if (frame !== NONE && flow.tape.kind(flow.entryOf(frame)) !== OBJECT) {
      showMessage(
        'flow',
        `${this.title(frame)} can't have components`,
        'info',
        'It is not an object in the file.'
      )
      return
    }
    const changes =
      frame === NONE
        ? actions.addMember('components', name, value)
        : actions.addComponent(frame, name, value)
    const isAdded = this.apply(changes, undefined, place)
    this.addedComponent(frame, name, isAdded)
    if (!isAdded) showMessage('flow', 'This component is there already')
  }

  /** Adds a component that triggers an event. */
  addTrigger(question: Question, name: string, slot: EventSlot, value: unknown): void {
    if (!this.actions.canAddTrigger(question.node, name)) return
    const added = this.settleQuestion(question, () =>
      this.actions.answerWithNew(question, name, slot, value)
    )
    if (added) this.addedComponent(question.node, name)
  }

  /** Remembers a component, and shows its card. */
  private addedComponent(owner: number, name: string, isNew = true): void {
    const { graph } = this.flow
    this.remember({ recent: withRecent(this.state.now.recent, name) })
    const frame = owner === NONE ? this.defaultFrame() : owner
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = graph.order[at]!
      if (graph.parent[node] !== frame || this.keyOf(node) !== name) continue
      // No step of its own for undo. The layout file follows when the entity is saved.
      if (isNew && graph.visibleNode(node) !== node) this.flow.setCollapsed(frame, false)
      this.show(node, false)
      return
    }
  }

  private defaultFrame(): number {
    const { graph } = this.flow
    for (let at = 0; at < graph.nodeCount; at++)
      if (kindOf(graph.look[graph.order[at]! * 2]!) === DEFAULTS) return graph.order[at]!
    return NONE
  }

  /** The step or event that a response would be added to: at the pin, or what is selected. */
  blockRow(pin = NONE): number {
    const { flow, actions } = this
    const { graph } = flow
    if (pin !== NONE) return graph.pinType(pin) === RESPOND ? pin >> 1 : NONE
    const [node] = flow.selected()
    if (node === undefined) return NONE
    const { selectedRow } = this.view.scene
    return actions.blockRow(selectedRow === NONE ? graph.firstRow[node]! : selectedRow)
  }

  addResponse(row: number, name: string, value: unknown): void {
    const { flow, actions } = this
    const { graph } = flow
    const node = graph.nodeOfRow(row)
    const index = graph.indexOfRow(actions.blockRow(row))
    if (!this.apply(actions.addResponse(row, name, value))) {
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
    if (!this.apply(this.actions.addStep(node, responses))) return
    const { graph } = this.flow
    const last = graph.firstRow[node]! + graph.rowCount[node]! - 1
    this.addedRow(last)
  }

  /** Selects a new row, and asks for its value or for the group that it adds or removes. */
  private addedRow(row: number): void {
    const { graph } = this.flow
    this.select([graph.nodeOfRow(row)], row)
    const pin = rightPin(row)
    const type = graph.pinType(pin)
    if (!type) this.edit(row)
    else if ((type === ADD_LINK || type === REMOVE_LINK) && graph.firstWire[pin] === NONE)
      this.add(pin, graph.pinX(pin) + CARD_GAP, graph.pinY(pin))
  }

  toggleFavorite(name: string): void {
    const { favorites } = this.state.now
    this.remember({
      favorites: favorites.includes(name)
        ? favorites.filter(other => other !== name)
        : [...favorites, name]
    })
  }

  // Editing on a card

  /** Edits a row where it is: its value if it is a simple one, or else everything below it. */
  edit(row: number, isForm = false, isAdding = false): void {
    const { flow, actions } = this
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
    if (value && this.canEdit) {
      if (value.kind === 'boolean') this.apply(actions.setValue(row, !value.value))
      else this.openOverlay({ kind: 'value', node, index, value })
      return
    }
    const entry = flow.entryOfRow(row)
    if (entry === NONE || (kind === DEFAULTS && !index)) return
    const pointer = tape.pointer(entry)
    this.openOverlay({ kind: 'form', node, index, pointer, isAdding })
  }

  private canAddInside(node: number): boolean {
    return node !== NONE && kindOf(this.flow.graph.look[node * 2]!) !== MENTIONED
  }

  /** Opens the list of what can be added to the selected card, which a component has in its form. */
  addInside(): void {
    const { flow, view } = this
    const { node } = this.selection.now
    if (!this.canEdit || !this.canAddInside(node)) return
    const { selectedRow } = view.scene
    if (this.buttonKind(node) === 'add') {
      if (selectedRow !== NONE && this.isKind(node, STEPS)) this.addToBlock(selectedRow)
      else this.addToCard(node)
      return
    }
    // There is nothing inside of a simple value, so what is new goes next to it.
    const isGroup = selectedRow !== NONE && flow.tape.kind(flow.entryOfRow(selectedRow)) <= ARRAY
    this.edit(isGroup ? selectedRow : flow.graph.firstRow[node]!, true, true)
  }

  /** Adds an event or a group that so far is only mentioned. */
  private define(node: number): void {
    const { flow } = this
    const { graph } = flow
    const isEvent = graph.pinType(leftPin(graph.firstRow[node]!)) === EVENT_IN
    if (flow.isElsewhere(node)) {
      showMessage('flow', 'This event belongs to another entity')
      return
    }
    const [x, y] = graph.box.subarray(node * 4, node * 4 + 2) as unknown as [number, number]
    this.addNamed(isEvent ? 'events' : 'component_groups', this.title(node), { x, y })
  }

  /** Edits what is selected, and with Enter first goes into the card. */
  editSelection(isEntering: boolean): void {
    const { flow, view } = this
    const { graph } = flow
    const nodes = flow.selected()
    if (nodes.length !== 1) return
    const [node] = nodes as [number]
    const { selectedRow } = view.scene
    const first = graph.firstRow[node]!
    if (selectedRow !== NONE) this.edit(selectedRow)
    else if (isEntering && graph.rowCount[node]! > 1) this.select(nodes, first + 1)
    else this.edit(first)
  }

  /** Returns false if the value cannot be used, so that it stays open. */
  commitValue(value: string | number | boolean): boolean {
    const overlay = this.overlay.now
    if (overlay?.kind !== 'value') return true
    const { graph } = this.flow
    const row = graph.firstRow[overlay.node]! + overlay.index
    if (value === overlay.value.value) return true
    const isDone = this.apply(this.actions.setValue(row, value))
    if (!isDone)
      showMessage(
        'flow',
        overlay.value.kind === 'name' ? 'This name is taken' : 'This needs a value'
      )
    return isDone
  }

  /** Goes on to the next value of the card, like in a table. */
  editNext(step: 1 | -1): void {
    const overlay = this.overlay.now
    if (overlay?.kind !== 'value') return
    const { flow, actions } = this
    const { graph } = flow
    for (
      let index = overlay.index + step;
      index >= 0 && index < graph.rowCount[overlay.node]!;
      index += step
    ) {
      const row = graph.firstRow[overlay.node]! + index
      const value = actions.valueOf(row)
      if (!value || value.kind === 'boolean') continue
      this.select([overlay.node], index ? row : NONE)
      this.openOverlay({ kind: 'value', node: overlay.node, index, value })
      return
    }
    this.close()
  }

  /** What can be typed in a row: names of this file, or what the language server knows. */
  async suggestions(overlay: FlowOverlay): Promise<string[]> {
    if (overlay.kind !== 'value') return []
    const { flow, catalogs } = this
    const { graph, tape } = flow
    const { kind } = overlay.value
    if (kind === 'event')
      return [...new Set([...this.names(EVENT), ...catalogs.catalog.now.events])]
    if (kind !== 'text') return []
    const entry = flow.entryOfRow(graph.firstRow[overlay.node]! + overlay.index)
    const { items } = await catalogs.options(tape.start(entry) + 1)
    return items.flatMap(({ value }) => (typeof value === 'string' ? [value] : []))
  }

  /** The names of all events or groups that this file defines. */
  names(kind: typeof EVENT | typeof GROUP): string[] {
    const { graph } = this.flow
    const names: string[] = []
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = graph.order[at]!
      if (kindOf(graph.look[node * 2]!) === kind) names.push(this.title(node))
    }
    return names.sort()
  }

  // Overlays

  openOverlay(overlay: FlowOverlay): void {
    const { firstRow } = this.flow.graph
    this.overlayMark =
      overlay.kind === 'palette' ? null : this.markRow(firstRow[overlay.node]! + overlay.index)
    this.overlay.set(overlay)
    this.view.invalidate()
  }

  /** Closes what floats over the canvas, and gives the keyboard back to it. */
  close(hasFocus = true): boolean {
    if (!this.overlay.now) return false
    this.overlay.set(null)
    if (hasFocus) this.view.element.focus({ preventScroll: true })
    return true
  }

  /** Closes a value, unless something else has been opened already. */
  closeValue(overlay: FlowOverlay): void {
    if (this.overlay.now === overlay) this.close(false)
  }

  bindOverlay(element: HTMLElement): void {
    if (this.overlayElement) this.releaseOverlay(this.overlayElement)
    this.overlayElement = element
    this.overlaySize?.observe(element)
    this.placeOverlay()
  }

  /** The next overlay can be there before the last one is gone. */
  releaseOverlay(element: HTMLElement): void {
    this.overlaySize?.unobserve(element)
    if (this.overlayElement === element) this.overlayElement = null
  }

  /** Runs in every frame, so that overlays stay at their cards while the camera moves. */
  private placeOverlay(): void {
    const { overlayElement: element, view, flow } = this
    const overlay = this.overlay.now
    if (!element || !overlay) return
    const { scene } = view
    const { graph } = flow
    if (overlay.kind === 'palette') {
      this.putOverlay((overlay.x - scene.x) * scene.scale, (overlay.y - scene.y) * scene.scale)
      return
    }
    if (!this.overlayMark) return
    const node = graph.visibleNode(overlay.node) * 4
    const pin = leftPin(graph.firstRow[overlay.node]! + overlay.index)
    const left = (graph.box[node]! - scene.x) * scene.scale
    const middle = (graph.pinY(pin) - scene.y) * scene.scale
    const width = graph.box[node + 2]! * scene.scale
    if (overlay.kind === 'value') {
      // Typing has to be readable, however far away the card is.
      const scale = Math.max(scene.scale, 0.8)
      element.style.width = `${graph.box[node + 2]! - 16}px`
      element.style.transform = `translate(${left + 8 * scene.scale}px, ${middle - (ROW / 2) * scale}px) scale(${scale})`
      return
    }
    const right = left + width + 12
    const isLeft = right + this.overlayWidth > scene.width - 8 && left - 12 > this.overlayWidth
    this.putOverlay(isLeft ? left - 12 - this.overlayWidth : right, middle - 20)
  }

  private putOverlay(x: number, y: number): void {
    const { scene } = this.view
    const left = Math.max(8, Math.min(x, scene.width - this.overlayWidth - 8))
    const top = Math.max(8, Math.min(y, scene.height - this.overlayHeight - 8))
    this.overlayElement!.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
  }

  private remember(part: Partial<FlowEditorViewState>): void {
    if (this.isClosing) return
    this.state.set({ ...this.state.now, ...part })
    this.options.saveState?.(this.state.now)
  }

  // Commands

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.target !== this.view.element || event.defaultPrevented) return
    const { view } = this
    const hasModifier = event.ctrlKey || event.metaKey || event.altKey
    if (event.key === 'Escape') {
      if (view.cancel() || this.close()) return
      const { scene } = view
      const nodes = this.flow.selected()
      // Leaves the row first, and then the card.
      this.select(scene.selectedRow === NONE ? [] : nodes)
    } else if (event.key === ' ' && !hasModifier) this.add()
    else if (event.key === 'Enter' && !hasModifier) this.editSelection(true)
    else if (event.key === 'F2') this.editSelection(false)
    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) this.openMenu()
    else return
    event.preventDefault()
  }

  /** Opens the menu of what is selected with the keyboard. */
  private openMenu(): void {
    const { view, flow } = this
    const { scene, element } = view
    const [node] = flow.selected()
    const rect = element.getBoundingClientRect()
    const box = node === undefined ? null : flow.graph.box.subarray(node * 4, node * 4 + 2)
    element.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + (box ? (box[0]! + 20 - scene.x) * scene.scale : rect.width / 2),
        clientY: rect.top + (box ? (box[1]! + 10 - scene.y) * scene.scale : rect.height / 2)
      })
    )
  }

  get canDelete(): boolean {
    const { count, wire } = this.selection.value
    return !this.isReadonly.value && (count > 0 || wire !== NONE)
  }

  deleteSelection(): void {
    const { flow, view, actions } = this
    const { selectedWire, selectedRow } = view.scene
    if (selectedWire !== NONE) {
      const changes = actions.disconnect(selectedWire)
      if (!changes || !this.canEdit) return
      // Its number belongs to another one as soon as it is gone.
      view.scene.selectedWire = NONE
      this.wireMark = null
      this.apply(changes)
    } else if (selectedRow !== NONE) {
      const entry = flow.entryOfRow(selectedRow)
      const node = flow.graph.nodeOfRow(selectedRow)
      // The last row of a long component stands for all that has no row.
      if (entry === flow.entryOf(node)) return
      const index = flow.graph.indexOfRow(selectedRow)
      if (this.apply(actions.removeEntries([entry])) && flow.graph.isLive(node)) {
        // The next Delete is for the next row, and never for the whole card.
        const at = Math.min(index, flow.graph.rowCount[node]! - 1)
        this.select(at > 0 ? [node] : [], at > 0 ? flow.graph.firstRow[node]! + at : NONE)
      }
    } else this.apply(actions.remove(flow.selected()))
    this.selected()
  }

  copy(): boolean {
    const clip = this.actions.copy(this.flow.selected())
    if (!clip) return false
    clipboard = clip
    void writeClipboardText(JSON.stringify(clip, null, 2)).catch(() => undefined)
    return true
  }

  paste(clip = clipboard, place = this.view.pointerPlace): boolean {
    if (!clip) return false
    const { flow, actions, view } = this
    const { graph } = flow
    const [node] = flow.selected()
    const parent = node === undefined ? NONE : graph.parent[node]!
    const owner = parent === NONE ? (node ?? NONE) : parent
    const under = view.frameAt(place.x, place.y)
    const frame =
      under !== NONE ? under : owner !== NONE && graph.hasFlag(owner, FRAME) ? owner : NONE
    const before = new Set(graph.order.subarray(0, graph.nodeCount))
    if (!this.apply(actions.paste(clip, frame), undefined, place)) {
      if (this.canEdit) showMessage('flow', 'This group already has these components')
      return false
    }
    this.hasPlaces = true
    this.select(
      Array.from(graph.order.subarray(0, graph.nodeCount)).filter(
        other => !before.has(other) && kindOf(graph.look[other * 2]!) !== MENTIONED
      )
    )
    return true
  }

  duplicate(): void {
    const { flow, actions } = this
    const nodes = flow.selected()
    const clip = actions.copy(nodes)
    if (!clip) return
    const { box } = flow.graph
    const [node] = nodes as [number]
    this.paste(clip, { x: box[node * 4]! + 40, y: box[node * 4 + 1]! + box[node * 4 + 3]! + 20 })
  }

  arrange(): void {
    if (!this.canEdit) return
    this.flow.arrange()
    this.saveLayout()
    this.view.fit()
  }

  align(alignment: FlowAlignment): void {
    if (!this.canEdit || !align(this.flow, alignment)) return
    this.saveLayout()
    this.view.invalidate()
  }

  nudge(dx: number, dy: number): void {
    const { flow, view } = this
    const nodes = movable(flow)
    if (!this.canEdit || !nodes.length) return
    const { box } = flow.graph
    for (const node of nodes) move(flow, node, box[node * 4]! + dx, box[node * 4 + 1]! + dy)
    const key = nodes.join()
    if (key !== this.nudged) this.nudgeGroup = this.nextGroup()
    this.saveLayout(nodes, this.nudgeGroup)
    this.nudged = key
    view.invalidate()
  }

  private selectedFrames(): number[] {
    const { flow } = this
    const { graph } = flow
    const frames = flow
      .selected()
      .map(node => (graph.parent[node] === NONE ? node : graph.parent[node]!))
      .filter(node => graph.hasFlag(node, FRAME))
    return [...new Set(frames)]
  }

  /** Collapses the groups around what is selected, or expands them if all are collapsed. */
  toggleCollapsed(frames = this.selectedFrames()): void {
    const { flow, view } = this
    if (!this.canEdit || !frames.length) return
    const isCollapsed = !frames.every(frame => flow.graph.hasFlag(frame, COLLAPSED))
    for (const frame of frames) flow.setCollapsed(frame, isCollapsed)
    this.saveLayout()
    view.invalidate()
  }

  expandAll(): void {
    const { graph } = this.flow
    const frames = Array.from(graph.order.subarray(0, graph.nodeCount)).filter(node =>
      graph.hasFlag(node, COLLAPSED)
    )
    this.toggleCollapsed(frames)
  }

  toggleMinimap(): void {
    this.remember({ hasMinimap: !this.state.now.hasMinimap })
    this.clearCorner()
  }

  /** Keeps cards from under the minimap when all of them are shown. */
  private clearCorner(): void {
    const { hasMinimap } = this.state.now
    this.view.corner = hasMinimap ? { width: 200, height: 160 } : { width: 0, height: 0 }
  }

  toggleSnapping(): void {
    this.view.isSnapping = !this.view.isSnapping
    this.remember({ isSnapping: this.view.isSnapping })
  }

  zoomBy(factor: number): void {
    const { view } = this
    view.zoom(factor, view.scene.width / 2, view.scene.height / 2)
  }

  openSource(): void {
    this.options.openSource?.()
  }

  async revert(): Promise<boolean> {
    const { source, layout } = this.options
    const places = this.layoutFile.sourceOf(this.key)
    if (this.isReadonly.now || !(await source.revert())) return false
    // Somebody moved a card in the meantime, which is a newer edit.
    if (this.layoutFile.sourceOf(this.key) !== places) return false
    // Other files keep the places that nobody has saved yet.
    const disk = layout.observedDisk() ?? ''
    const saved = new FlowLayoutFile(new EditorDocument(disk.replace(/\r\n?/g, '\n')))
    const { document } = layout
    if (!saved.error && !this.layoutFile.error)
      document.edit({ changes: this.layoutFile.write(this.key, saved.read(this.key)) })
    saved.dispose()
    if (layout.snapshot().source === disk) layout.markClean(layout.observedDisk())
    return true
  }

  private readonly capabilities: FlowEditorCapabilities = {
    openSource: () => this.openSource(),
    find: () => this.find(),
    findNext: () => this.findNext(),
    showShortcuts: () => controlsDialog.set(true),
    selectAll: () => this.selectAll(),
    fitView: () => this.view.fit(),
    focusSelection: () => this.view.fit(true),
    arrange: () => this.arrange(),
    expandAll: () => this.expandAll(),
    toggleCollapsed: () => this.toggleCollapsed(),
    zoomIn: () => this.zoomBy(1.25),
    zoomOut: () => this.zoomBy(0.8),
    resetZoom: () => this.zoomBy(1 / this.view.scene.scale),
    hasMinimap: () => this.state.value.hasMinimap,
    isSnapping: () => this.state.value.isSnapping,
    toggleMinimap: () => this.toggleMinimap(),
    toggleSnapping: () => this.toggleSnapping(),
    showsKeys: () => this.state.value.showsKeys,
    toggleKeys: () => this.toggleKeys(),
    add: () => this.add(),
    addInside: () => this.addInside(),
    addEvent: () => this.addNamed('events', null, this.view.pointerPlace),
    addGroup: () => this.addNamed('component_groups', null, this.view.pointerPlace),
    align: alignment => this.align(alignment),
    nudge: (x, y) => this.nudge(x, y),
    navigate: direction => this.navigate(direction),
    deleteSelection: () => this.deleteSelection(),
    duplicate: () => this.duplicate(),
    copy: () => void this.copy(),
    paste: () => void this.paste(),
    canEdit: () => !this.isReadonly.value,
    canAddInside: () => !this.isReadonly.value && this.canAddInside(this.selection.value.node),
    canAlign: () => !this.isReadonly.value && this.selection.value.count > 1,
    canDelete: () => this.canDelete,
    hasSelection: () => this.selection.value.count > 0
  }

  readonly handle: EditorPaneHandle = {
    capabilities: { flow: this.capabilities },
    beforeClose: () => {
      this.isClosing = true
      this.catalogs.dispose()
    },
    flush: () => this.flush(),
    persistTransientState: () => this.flush(),
    undo: () => this.moveHistory('undo'),
    redo: () => this.moveHistory('redo'),
    canUndo: () => this.canMoveHistory('undo'),
    canRedo: () => this.canMoveHistory('redo'),
    copySelection: async () => this.copy(),
    pasteClipboard: async () => this.paste(),
    canCopySelection: () => this.selection.value.count > 0,
    canPasteClipboard: () => !this.isReadonly.value,
    revert: () => this.revert(),
    focusEditor: () => this.view.element.focus({ preventScroll: true })
  }

  dispose(): void {
    this.isClosing = this.isDisposed = true
    for (const stop of this.stops) stop()
    this.overlaySize?.disconnect()
    this.catalogs.dispose()
    this.minimap.dispose()
    this.view.dispose()
    this.layoutFile.dispose()
    this.flow.dispose()
  }
}
