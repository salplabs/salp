import { prepareGraphs } from '~/features/shared/graphPreparation'
import { watchGpuPreference } from '~/settings/idePreferences'
import { NONE, SELECTED } from '@salplabs/catena/graph'
import { GraphView, Minimap, type Host } from '@salplabs/catena'
import { FlowActions, FlowDocument } from '@salplabs/editor-flow'
import type { Changes } from '@salplabs/pegea/document'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import { controlsDialog } from '~/workbench/editorPanels/controlsDialog'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { Cell } from '~/shared/cell'
import { watchGraphTheme } from '@salplabs/ui/graph-theme'
import { FlowAdding } from './flowAdding'
import { FlowArranging } from './flowArranging'
import { FlowCatalogs, type FlowCatalog } from './flowCatalogs'
import { FlowClipboard } from './flowClipboard'
import { FlowConnecting } from './flowConnecting'
import type { FlowEditorCapabilities } from './flowContracts'
import { FlowEditing } from './flowEditing'
import { flowEditorViewState, type FlowEditorViewState } from './flowEditorState'
import { FlowFiles } from './flowFiles'
import { FlowHeaderButtons } from './flowHeaderButtons'
import { flowMenu, type FlowMenuItem } from './flowMenu'
import { flowNames, type ComponentNames } from './flowNames'
import { FlowOverlays } from './flowOverlays'
import { FlowSearch } from './flowSearch'
import { FlowSelection } from './flowSelection'
import { flowTheme } from './flowTheme'

prepareGraphs()

export interface FlowPaneOptions {
  readonly filePath: string
  readonly source: DocumentResource
  readonly layout: DocumentResource
  readonly viewState?: Record<string, unknown>
  openSource?(): void
  saveState?(state: FlowEditorViewState): void
}

/**
 * One open flow editor. It connects its parts: what the canvas reports goes to them, and a change of
 * the text reaches each of them.
 */
export class FlowPane implements Host {
  readonly files: FlowFiles
  readonly flow: FlowDocument
  readonly actions: FlowActions
  readonly view: GraphView
  readonly selection: FlowSelection
  readonly overlays: FlowOverlays
  readonly buttons: FlowHeaderButtons
  readonly catalogs: FlowCatalogs
  readonly connecting = new FlowConnecting(this)
  readonly adding = new FlowAdding(this)
  readonly editing = new FlowEditing(this)
  readonly arranging = new FlowArranging(this)
  readonly clipboard = new FlowClipboard(this)
  readonly search = new FlowSearch(this)
  readonly minimap: Minimap

  readonly menuItems = new Cell<readonly (readonly FlowMenuItem[])[]>([])
  readonly state: Cell<FlowEditorViewState>
  readonly isBroken = new Cell(false)
  /** Why there is nothing to see: the entity has nothing yet, or the file has no entity. */
  readonly emptiness = new Cell<'entity' | 'file' | null>(null)
  readonly stats = new Cell('')
  readonly zoom = new Cell(100)

  private readonly stops: (() => void)[] = []
  private slots: FlowCatalog['slots'] = null
  /** What components are called now. */
  naming: ComponentNames

  constructor(private readonly options: FlowPaneOptions) {
    const { source, layout, filePath, viewState } = options
    this.state = new Cell(flowEditorViewState(viewState))
    this.naming = flowNames([], this.state.now.showsKeys)
    this.files = new FlowFiles(source, layout, filePath, this.naming)
    this.flow = this.files.flow
    this.actions = new FlowActions(this.flow)
    this.view = new GraphView(
      this.flow.graph,
      { label: row => this.flow.label(row), detail: row => this.buttons.detail(row) },
      this
    )
    this.selection = new FlowSelection(this.flow, this.view)
    this.overlays = new FlowOverlays(this.flow, this.view)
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
        // What has been typed counts, as with every other way out.
        if (this.overlays.current.now?.kind === 'value') element.focus({ preventScroll: true })
        this.overlays.close(false)
      },
      { capture: true }
    )
    const theme = flowTheme(document.body)
    this.buttons = new FlowHeaderButtons(
      this.flow,
      this.view,
      this.files.isReadonly,
      theme.font,
      button => this.pressButton(button)
    )
    this.view.setTheme(theme)
    this.minimap = new Minimap(this.view, theme)
    this.view.isSnapping = this.state.now.isSnapping
    this.clearCorner()
    const { viewport } = this.state.now
    if (viewport) this.view.lookAt(viewport.x, viewport.y, viewport.scale)
    else this.view.shouldFit = true
    document.fonts?.addEventListener('loadingdone', this.buttons.measureAgain)
    this.stops.push(
      () => document.fonts?.removeEventListener('loadingdone', this.buttons.measureAgain),
      watchGraphTheme(() => {
        const next = flowTheme(document.body)
        this.buttons.setFont(next.font)
        this.view.setTheme(next)
        this.minimap.setTheme(next)
      }),
      this.flow.subscribe(this.onSource)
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
    this.files.onPlaces = isFirst => {
      // The file can arrive after the entity, when everything was arranged already.
      if (isFirst && !this.state.now.viewport) this.view.shouldFit = true
      this.view.invalidate()
    }
    this.files.readLayout()
    this.onSource()
    this.stops.push(watchGpuPreference(isWanted => void this.view.useGpu(isWanted)))
  }

  setReadonly(isReadonly: boolean): void {
    this.files.isReadonly.set(isReadonly)
    this.view.isReadonly = isReadonly || this.flow.isBroken
    this.buttons.rewrite()
  }

  // Following the two files

  private readonly onSource = (): void => {
    const { flow, view } = this
    const { graph, isBroken } = flow
    this.isBroken.set(isBroken && !!flow.document.text.length)
    view.isReadonly = this.files.isReadonly.now || isBroken
    this.emptiness.set(
      graph.nodeCount ? null : isBroken || flow.entity === NONE ? 'file' : 'entity'
    )
    this.stats.set(`${graph.nodeCount} cards · ${graph.wireCount} wires`)
    // Pins, rows and wires can be others now.
    if (view.scene.wirePin !== NONE) view.cancel()
    this.selection.follow()
    this.overlays.follow()
    this.buttons.rename()
    view.invalidate()
  }

  // Edits

  /** Edits with the same group are one step for undo. New cards go to `place`. */
  apply(changes: Changes | null, group?: string, place = this.view.pointerPlace): boolean {
    return this.files.edit(changes, group, place)
  }

  private async moveHistory(direction: 'undo' | 'redo'): Promise<boolean> {
    const resource = this.files.latest(direction)
    if (!resource || this.files.isClosing) return false
    this.overlays.close()
    return resource[direction]()
  }

  // What the view reports

  legalTypes(pin: number): number {
    return this.actions.legalTypes(pin)
  }

  canConnect(from: number, to: number): boolean {
    return this.actions.canConnect(from, to)
  }

  connect(from: number, to: number, event: PointerEvent): void {
    this.connecting.connect(from, to, event.altKey)
  }

  moveWire(wire: number, from: number, to: number): void {
    this.connecting.moveWire(wire, from, to)
  }

  moved(nodes: Int32Array, count: number, x: number, y: number): void {
    this.arranging.moved(nodes, count, x, y)
  }

  disconnect(wire: number): void {
    this.apply(this.actions.disconnect(wire))
  }

  disconnectPin(pin: number): void {
    this.apply(this.actions.disconnectAll(pin))
  }

  dropWire(pin: number, x: number, y: number): void {
    this.adding.add(pin, x, y)
  }

  selected(): void {
    this.selection.refresh()
  }

  /** A double click. */
  open(node: number, row: number, x: number, y: number): void {
    if (node === NONE) this.adding.add(NONE, x, y)
    else if (row !== NONE) this.editing.edit(row)
  }

  menu(_event: MouseEvent, node: number, pin: number, wire: number, x: number, y: number): void {
    const { graph } = this.flow
    if (node !== NONE && !graph.hasFlag(node, SELECTED)) this.selection.select([node])
    else if (node === NONE && wire !== NONE) {
      this.selection.select([])
      this.view.scene.selectedWire = wire
      this.selection.refresh()
    }
    this.overlays.close(false)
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
    this.overlays.place()
    this.buttons.place()
  }

  pressButton(button: number): void {
    const { graph } = this.flow
    const node = button >> 1
    if (!graph.isLive(node)) return
    this.selection.select([node])
    if (button & 1) this.editing.edit(graph.firstRow[node]!, true)
    else this.adding.addToCard(node)
  }

  // What the editor remembers

  remember(part: Partial<FlowEditorViewState>): void {
    if (this.files.isClosing) return
    this.state.set({ ...this.state.now, ...part })
    this.options.saveState?.(this.state.now)
  }

  toggleKeys(): void {
    this.remember({ showsKeys: !this.state.now.showsKeys })
    this.rename()
  }

  /** Calls everything what the language server or the file calls it now. */
  private rename(): void {
    this.naming = flowNames(this.catalogs.catalog.now.components, this.state.now.showsKeys)
    this.overlays.keepRow(() => this.flow.setNames(this.naming))
    this.selection.refresh()
    this.buttons.rename()
    this.view.invalidate()
  }

  toggleFavorite(name: string): void {
    const { favorites } = this.state.now
    this.remember({
      favorites: favorites.includes(name)
        ? favorites.filter(other => other !== name)
        : [...favorites, name]
    })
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

  // Commands

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.target !== this.view.element || event.defaultPrevented) return
    const { view } = this
    const hasModifier = event.ctrlKey || event.metaKey || event.altKey
    if (event.key === 'Escape') {
      if (view.cancel() || this.overlays.close()) return
      const { scene } = view
      const nodes = this.flow.selected()
      // Leaves the row first, and then the card.
      this.selection.select(scene.selectedRow === NONE ? [] : nodes)
    } else if (event.key === ' ' && !hasModifier) this.adding.add()
    else if (event.key === 'Enter' && !hasModifier) this.editing.editSelection(true)
    else if (event.key === 'F2') this.editing.editSelection(false)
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
    const { count, wire } = this.selection.current.value
    return !this.files.isReadonly.value && (count > 0 || wire !== NONE)
  }

  zoomBy(factor: number): void {
    const { view } = this
    view.zoom(factor, view.scene.width / 2, view.scene.height / 2)
  }

  openSource(): void {
    this.options.openSource?.()
  }

  private readonly capabilities: FlowEditorCapabilities = {
    openSource: () => this.openSource(),
    find: () => this.search.find(),
    findNext: () => this.search.findNext(),
    showShortcuts: () => controlsDialog.set(true),
    selectAll: () => this.selection.selectAll(),
    fitView: () => this.view.fit(),
    focusSelection: () => this.view.fit(true),
    arrange: () => this.arranging.arrange(),
    expandAll: () => this.arranging.expandAll(),
    toggleCollapsed: () => this.arranging.toggleCollapsed(),
    zoomIn: () => this.zoomBy(1.25),
    zoomOut: () => this.zoomBy(0.8),
    resetZoom: () => this.zoomBy(1 / this.view.scene.scale),
    hasMinimap: () => this.state.value.hasMinimap,
    isSnapping: () => this.state.value.isSnapping,
    toggleMinimap: () => this.toggleMinimap(),
    toggleSnapping: () => this.toggleSnapping(),
    showsKeys: () => this.state.value.showsKeys,
    toggleKeys: () => this.toggleKeys(),
    add: () => this.adding.add(),
    addInside: () => this.adding.addInside(),
    addEvent: () => this.adding.addNamed('events', null, this.view.pointerPlace),
    addGroup: () => this.adding.addNamed('component_groups', null, this.view.pointerPlace),
    align: alignment => this.arranging.align(alignment),
    nudge: (x, y) => this.arranging.nudge(x, y),
    navigate: direction => this.selection.navigate(direction),
    deleteSelection: () => this.editing.deleteSelection(),
    duplicate: () => this.clipboard.duplicate(),
    copy: () => void this.clipboard.copy(),
    paste: () => void this.clipboard.paste(),
    canEdit: () => !this.files.isReadonly.value,
    canAddInside: () =>
      !this.files.isReadonly.value && this.adding.canAddInside(this.selection.current.value.node),
    canAlign: () => !this.files.isReadonly.value && this.selection.current.value.count > 1,
    canDelete: () => this.canDelete,
    hasSelection: () => this.selection.current.value.count > 0
  }

  readonly handle: EditorPaneHandle = {
    capabilities: { flow: this.capabilities },
    beforeClose: () => {
      this.files.isClosing = true
      this.catalogs.dispose()
    },
    hasPendingEdits: () => this.files.hasPendingPlaces,
    flush: () => this.files.flush(),
    persistTransientState: () => this.files.flush(),
    undo: () => this.moveHistory('undo'),
    redo: () => this.moveHistory('redo'),
    canUndo: () => !!this.files.latest('undo'),
    canRedo: () => !!this.files.latest('redo'),
    copySelection: async () => this.clipboard.copy(),
    pasteClipboard: async () => this.clipboard.paste(),
    canCopySelection: () => this.selection.current.value.count > 0,
    canPasteClipboard: () => !this.files.isReadonly.value,
    revert: () => this.files.revert(this.view),
    focusEditor: () => this.view.element.focus({ preventScroll: true })
  }

  dispose(): void {
    this.files.isClosing = true
    for (const stop of this.stops) stop()
    this.overlays.dispose()
    this.catalogs.dispose()
    this.minimap.dispose()
    this.view.dispose()
    this.files.dispose()
  }
}
