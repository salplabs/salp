import { FlowDocument, FlowLayoutFile, type FlowNames, type Point } from '@salplabs/editor-flow'
import { EditorDocument, type Changes } from '@salplabs/pegea/document'
import type { ResourceTransaction } from '@salplabs/ide-core/workspace'
import { Cell } from '~/shared/cell'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { DocumentResource } from '~/workbench/resources/editorResources'

/** Undo must not take back what was moved in another file, whose cards share the layout file. */
const layoutOwners = new WeakMap<ResourceTransaction, string>()
let actionCount = 0

/** Edits with the same group are one step for undo. */
export const nextGroup = (): string => `flow-${++actionCount}`

/** An entity and the layout file with the places of its cards: edits, undo, saving and reverting. */
export class FlowFiles {
  readonly flow: FlowDocument
  readonly isReadonly = new Cell(false)
  /** Why places can't be saved. */
  readonly layoutError = new Cell<string | null>(null)
  /** The user has put something somewhere, so the places are worth a file. */
  hasPlaces = false
  isClosing = false
  /** Runs when the layout file has put the cards somewhere, `isFirst` if they had no places before. */
  onPlaces: ((isFirst: boolean) => void) | undefined

  private readonly layoutFile: FlowLayoutFile
  private readonly key: string
  /** What the layout file said about this entity the last time. */
  private layoutSource = ''
  /** Steps with the arrow keys are one step for undo, until something else happens. */
  private nudged = ''
  private nudgeGroup = ''
  private isSavingLayout = false
  private isDisposed = false
  private readonly stop: () => void

  constructor(
    private readonly source: DocumentResource,
    private readonly layout: DocumentResource,
    filePath: string,
    names: FlowNames
  ) {
    this.key = normalizeDocumentPath(filePath).toLowerCase()
    this.layoutFile = new FlowLayoutFile(layout.document)
    const saved = this.layoutFile.read(this.key)
    this.flow = new FlowDocument(source.document, saved ?? undefined, names)
    this.stop = this.layoutFile.subscribe(this.onLayout)
  }

  get canEdit(): boolean {
    return !this.isReadonly.now && !this.flow.isBroken && !this.isClosing
  }

  /** Changes the entity. New cards go to `place`. */
  edit(changes: Changes | null, group: string | undefined, place: Point): boolean {
    if (!changes?.length || !this.canEdit) return false
    this.nudged = ''
    this.flow.layout.nextPlace = place
    const isApplied = this.source.document.edit({ changes, group })
    this.flow.layout.nextPlace = null
    return isApplied
  }

  // Places

  private readonly onLayout = (): void => {
    if (this.isSavingLayout) return
    // All entities share the file, and one that is broken for now says nothing about any of them.
    const { error } = this.layoutFile
    this.layoutError.set(error)
    if (error || this.layoutFile.sourceOf(this.key) === this.layoutSource) return
    this.readLayout()
  }

  readLayout(): void {
    const { flow, layoutFile, key, hasPlaces } = this
    this.layoutError.set(layoutFile.error)
    const saved = layoutFile.read(key)
    if (saved) flow.layout.restore(saved)
    else if (hasPlaces) flow.layout.arrange()
    this.hasPlaces = !!saved
    this.layoutSource = layoutFile.sourceOf(key)
    this.onPlaces?.(!!saved && !hasPlaces)
  }

  /** Writes where the cards are. Without a step for undo, it only follows other edits. */
  saveLayout(moved?: readonly number[], group = `flow-layout-${++actionCount}`): void {
    const { flow, layout, layoutFile, key } = this
    if (this.isReadonly.now || this.isClosing || layoutFile.error) return
    this.hasPlaces = true
    this.nudged = ''
    const changes =
      (moved && layoutFile.move(key, flow.layout.placesOf(moved))) ??
      layoutFile.write(key, flow.layout.positions())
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

  /** Saves a step with the arrow keys. */
  saveNudge(nodes: readonly number[]): void {
    const nudged = nodes.join()
    if (nudged !== this.nudged) this.nudgeGroup = nextGroup()
    this.saveLayout(nodes, this.nudgeGroup)
    this.nudged = nudged
  }

  get hasPendingPlaces(): boolean {
    return (
      this.canEdit &&
      this.hasPlaces &&
      this.layoutFile.write(this.key, this.flow.layout.positions()).length > 0
    )
  }

  /** Brings the layout file up to date with cards that were added, renamed or removed. */
  async flush(): Promise<void> {
    const { flow, layout, layoutFile, key } = this
    if (!this.canEdit || !this.hasPlaces) return
    let places = flow.layout.positions()
    let error: string | null = null
    // Other panes write their entries too, so this one looks at the file when it is its turn.
    const write = (): Changes => {
      if (!this.isDisposed) places = flow.layout.positions()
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
    const { document } = this.layout
    document.edit({
      changes: [{ from: 0, to: document.text.length, insert: document.text.create('') }]
    })
    this.saveLayout()
    this.layoutError.set(this.layoutFile.error)
  }

  // Undo

  /** The file that has the step to take back or repeat next, if it may be. */
  latest(direction: 'undo' | 'redo'): DocumentResource | null {
    if (this.isReadonly.now) return null
    const { source, layout } = this
    const next = (resource: DocumentResource) =>
      resource.transactionEntries(direction).at(direction === 'undo' ? -1 : 0)
    const mine = next(source)
    const other = next(layout)
    if (!other || layoutOwners.get(other) !== this.key) return mine ? source : null
    if (!mine) return layout
    const isLayout = direction === 'undo' ? other.order > mine.order : other.order < mine.order
    return isLayout ? layout : source
  }

  /** Goes back to the saved entity and the saved places of its cards. */
  async revert(view: { readonly isDragging: boolean }): Promise<boolean> {
    const { source, layout } = this
    const places = this.layoutFile.sourceOf(this.key)
    if (this.isReadonly.now || !(await source.revert())) return false
    // The layout file sees a drag only when the pointer is released.
    if (view.isDragging || this.layoutFile.sourceOf(this.key) !== places) return false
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

  dispose(): void {
    this.isClosing = this.isDisposed = true
    this.stop()
    this.layoutFile.dispose()
    this.flow.dispose()
  }
}
