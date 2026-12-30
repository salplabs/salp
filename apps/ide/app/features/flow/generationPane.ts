import { inGenerationPack } from './flowFileOpeners'
import { GraphView, Minimap, type Host } from '@salpland/catena'
import { NONE, pinRow } from '@salpland/catena/graph'
import {
  GenerationDocument,
  GenerationGraph,
  generationOrder,
  FlowLayoutFile,
  type GenerationRow,
  type GenerationCard,
  type GenerationFile
} from '@salpland/editor-flow'
import { EditorDocument } from '@salpland/pegea/document'
import { watchGraphTheme } from '@salpland/ui/graph-theme'
import { Cell } from '~/utils/cell'
import { watchGpuPreference } from '~/utils/idePreferences'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { FlowServer } from './flowCatalogs'
import type { FlowResource, GenerationServices } from './flowEditorResource'
import type { FlowPaneOptions } from './flowPane'
import { latestFlowEdit, layoutOwners } from './flowHistory'
import { flowTheme } from './flowTheme'

type Options = FlowPaneOptions & {
  overview?: boolean
  resource: FlowResource
  services: GenerationServices
  openRelated(path: string): void
}
type Focus = { path: string; model: GenerationDocument; pointer: string; row?: GenerationRow }
type Source = DocumentResource<unknown>

export class GenerationPane implements Host {
  readonly network = new GenerationGraph()
  readonly view = new GraphView(this.network.graph, this)
  readonly minimap: Minimap
  readonly files = new Map<string, GenerationCard>()
  readonly overview = new Cell<GenerationFile[]>([])
  readonly focus: Cell<Focus>
  readonly server = new Cell<FlowServer>({})
  readonly isReadonly = new Cell(false)
  readonly message = new Cell('')
  readonly loading = new Cell(false)
  readonly invalid = new Cell(false)
  readonly layout: FlowLayoutFile
  readonly layoutError = new Cell<string | null>(null)
  private readonly models = new Map<string, GenerationDocument>()
  private readonly sources = new Map<string, Source>()
  private readonly stops: (() => void)[] = []
  private readonly key: string
  private readonly root: string
  private closed = false
  private selection = 0
  private scan = 0
  private timer?: ReturnType<typeof setTimeout>
  private anchor: string

  constructor(readonly options: Options) {
    const { filePath, source, services } = options
    this.key = filePath.toLowerCase()
    this.root = filePath.slice(0, filePath.search(/(?:^|\/)(?:features|feature_rules)\//i))
    this.anchor = filePath
    this.layout = new FlowLayoutFile(options.layout.document)
    const model = this.track(filePath, source)
    this.focus = new Cell<Focus>({ path: filePath, model, pointer: model.card?.pointer ?? '' })
    const theme = flowTheme(document.body)
    this.view.setTheme(theme)
    this.view.element.setAttribute('aria-label', 'World generation graph')
    this.minimap = new Minimap(this.view, theme)
    this.stops.push(
      watchGraphTheme(() => {
        const theme = flowTheme(document.body)
        this.view.setTheme(theme)
        this.minimap.setTheme(theme)
      }),
      watchGpuPreference(value => void this.view.useGpu(value)),
      this.layout.subscribe(() => this.draw())
    )
    if (services.subscribeProjectChanges)
      this.stops.push(
        services.subscribeProjectChanges(path => {
          if (!inGenerationPack(path, this.root) || this.models.has(path)) return
          clearTimeout(this.timer)
          this.timer = setTimeout(() => void this.refresh(), 180)
        })
      )
    this.view.shouldFit = true
    this.update()
    void this.refresh()
  }

  private track(path: string, source: Source) {
    const model = new GenerationDocument(source.document, () => {
      if (this.closed) return
      if (model.card) this.files.set(path, model.card)
      else this.files.delete(path)
      this.update()
    })
    this.models.set(path, model)
    this.sources.set(path, source)
    if (model.card) this.files.set(path, model.card)
    else this.files.delete(path)
    return model
  }

  async refresh() {
    const { listFiles, readText } = this.options.services
    if (this.closed || !listFiles || !readText) return
    const scan = ++this.scan
    this.loading.set(true)
    try {
      const paths = (await listFiles()).filter(
        path => inGenerationPack(path, this.root) && !this.models.has(path)
      )
      const results = new Map<string, GenerationCard>()
      let skipped = 0
      // Limit concurrent reads on both the browser and the desktop host.
      while (paths.length && scan === this.scan) {
        await Promise.all(
          paths.splice(-8).map(async path => {
            try {
              const text = await readText(path)
              if (scan !== this.scan) return
              const doc = new GenerationDocument(new EditorDocument(text))
              if (doc.card) results.set(path, doc.card)
              else skipped++
              doc.dispose()
            } catch {
              skipped++
            }
          })
        )
      }
      if (scan !== this.scan) return
      this.files.clear()
      for (const [path, card] of results) if (!this.models.has(path)) this.files.set(path, card)
      for (const [path, model] of this.models) if (model.card) this.files.set(path, model.card)
      this.message.set(
        skipped ? skipped + ' files could not be read as world generation definitions.' : ''
      )
      this.update()
      if (scan === 1) this.view.shouldFit = true
      this.view.invalidate()
    } catch {
      if (scan === this.scan) this.message.set('Could not list pack files. Try Refresh.')
    } finally {
      if (scan === this.scan) this.loading.set(false)
    }
  }

  private update() {
    this.network.index(this.files)
    this.overview.set(
      Array.from(this.files, ([path, card]) => ({ path, card })).sort((a, b) =>
        generationOrder(a.card, b.card)
      )
    )
    this.invalid.set(!this.focus.now.model.card)
    this.view.isReadonly = this.isReadonly.now || this.invalid.now
    if (!this.invalid.now) this.draw()
  }

  private draw() {
    this.layoutError.set(this.layout.error)
    if (this.invalid.now) return
    if (!this.files.has(this.anchor)) this.anchor = this.focus.now.path
    this.network.draw(
      this.files,
      this.anchor,
      this.layout.read(this.key)?.places,
      this.focus.now.path
    )
    if (this.files.has(this.focus.now.path) && !this.network.nodes.has(this.focus.now.path)) {
      this.anchor = this.focus.now.path
      this.network.draw(
        this.files,
        this.anchor,
        this.layout.read(this.key)?.places,
        this.focus.now.path
      )
      this.view.shouldFit = true
    }
    this.view.invalidate()
  }

  setReadonly(value: boolean) {
    this.isReadonly.set(value)
    this.view.isReadonly = value || this.invalid.now
  }

  async select(path: string, row?: GenerationRow) {
    const token = ++this.selection
    if (!this.files.has(path) || this.closed) return
    try {
      let model = this.models.get(path)
      if (!model) {
        const source = this.options.resource.retainSource(path)
        await source.flush()
        if (this.closed || token !== this.selection) return
        if (source.snapshot().sourceError || !source.document.text.length) throw new Error()
        model = this.track(path, source)
      }
      const card = model.card
      const current = card?.rows.find(
        item => item.pointer === row?.pointer && item.target === row?.target
      )
      const parent = current?.pointer.slice(0, current.pointer.lastIndexOf('/'))
      const pointer = current?.pointer.endsWith('/conditions')
        ? current.pointer
        : parent || card?.pointer || ''
      this.focus.set({
        path,
        model,
        pointer: model.tape.find(pointer) === NONE ? (card?.pointer ?? '') : pointer,
        row: current
      })
      if (!this.network.nodes.has(path)) {
        this.anchor = path
        this.view.shouldFit = true
      }
      this.update()
    } catch {
      if (!this.closed && token === this.selection) this.message.set('Could not open ' + path)
    }
  }

  open(node: number, row: number) {
    const path = this.network.paths.get(node)
    if (!path) return
    const at = row === NONE ? 0 : this.network.graph.indexOfRow(row)
    void this.select(path, row === NONE ? undefined : this.files.get(path)?.rows[at - 1])
  }
  private owner(pin: number) {
    return this.network.paths.get(this.network.graph.nodeOfRow(pinRow(pin)))
  }
  legalTypes(pin: number) {
    if (this.view.isReadonly) return 0
    return this.network.legalTypes(pin, this.focus.now.path)
  }
  canConnect(from: number, to: number) {
    return !!this.legalTypes(from) && !!this.legalTypes(to) && this.owner(from) !== this.owner(to)
  }
  connect(from: number, to: number) {
    if (!this.canConnect(from, to)) return
    this.change(this.network.links.get(from)!, this.network.choices.get(to)!)
  }
  dropWire(pin: number) {
    const path = this.owner(pin)
    if (path && this.network.links.has(pin)) void this.select(path, this.network.links.get(pin))
  }
  change(row: GenerationRow, action: string | -1 | 1) {
    const { model, path } = this.focus.now
    if (this.closed || this.view.isReadonly) return
    if (!model.edit(row, action)) {
      this.message.set('Cannot apply this change. Select the row again or edit its source.')
      return
    }
    this.message.set('')
    void this.select(path)
  }

  moved(nodes: Int32Array, count: number) {
    if (this.view.isReadonly || this.layout.error) return
    const saved = this.layout.read(this.key)
    const places = new Map(saved?.places)
    const { graph, paths } = this.network
    for (let i = 0; i < count; i++) {
      const n = nodes[i]!
      const path = paths.get(n)
      if (path) places.set(path, [graph.box[n * 4]!, graph.box[n * 4 + 1]!])
    }
    const changes = this.layout.write(this.key, {
      places,
      drafts: saved?.drafts ?? [],
      collapsed: saved?.collapsed ?? new Set()
    })
    const layout = this.options.layout
    if (changes.length && layout.document.edit({ changes })) {
      const entry = layout.transactionEntries('undo').at(-1)
      if (entry) layoutOwners.set(entry, this.key)
    }
  }

  private latest(direction: 'undo' | 'redo') {
    if (this.isReadonly.now || this.closed) return
    const undo = direction === 'undo'
    let best: Source | undefined
    let order = undo ? -Infinity : Infinity
    for (const source of this.sources.values()) {
      const resource = latestFlowEdit({ source, layout: this.options.layout }, this.key, direction)
      const entry = resource?.transactionEntries(direction).at(undo ? -1 : 0)
      if (resource && entry && (undo ? entry.order > order : entry.order < order)) {
        best = resource
        order = entry.order
      }
    }
    return best
  }
  readonly handle: EditorPaneHandle = {
    canUndo: () => !!this.latest('undo'),
    canRedo: () => !!this.latest('redo'),
    undo: () => void this.latest('undo')?.undo(),
    redo: () => void this.latest('redo')?.redo(),
    focusEditor: () => this.view.element.focus(),
    revert: async () =>
      this.isReadonly.now ? false : this.sources.get(this.focus.now.path)!.revert()
  }
  dispose() {
    this.closed = true
    this.scan++
    this.selection++
    clearTimeout(this.timer)
    for (const stop of this.stops) stop()
    for (const model of this.models.values()) model.dispose()
    this.layout.dispose()
    this.minimap.dispose()
    this.view.dispose()
  }
}
