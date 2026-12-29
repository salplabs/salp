import type { Language } from '../language/language'
import type { Text } from '../text/text'
import { mapPosition, type Changes } from './changes'
import { EditorDocument, type DocumentEdit, type Update } from './document'
import {
  clampSelection,
  createSelection,
  sameSelection,
  singleSelection,
  type Selection
} from './selection'

export interface Edit extends DocumentEdit {
  /** Apply only the specified changes, without mirroring them to linked ranges. */
  readonly exact?: boolean
  /** Positions in the new text. Without it, the selection moves with the text around it. */
  readonly selection?: Selection
}

const MOST_EARLIER_SELECTIONS = 50

/** A document along with the selection of one editor, without any view. */
export class EditorModel {
  extendEdit?: (edit: Edit) => Edit
  private currentSelection = singleSelection(0)
  /** What the selection becomes with the edit that is under way. */
  private nextSelection: Selection | undefined
  /** Where the carets were since the last edit, to go back to. */
  private earlier: Selection[] = []
  private readonly listeners = new Set<(update: Update) => void>()
  private readonly unsubscribe: () => void

  constructor(readonly document = new EditorDocument()) {
    this.unsubscribe = document.subscribe(update => this.updated(update))
  }

  get text(): Text {
    return this.document.text
  }

  get language(): Language {
    return this.document.language
  }

  get selection(): Selection {
    return this.currentSelection
  }

  /**
   * Listeners run synchronously, after the text or selection has changed. Only an update with
   * changes is about the text.
   */
  subscribe(listener: (update: Update) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Returns false if the application refuses edits at the moment. */
  edit(edit: Edit): boolean {
    if (!edit.changes.length) {
      if (edit.selection) this.select(edit.selection)
      return true
    }
    if (this.extendEdit && !edit.exact) edit = this.extendEdit(edit)
    this.nextSelection = edit.selection
    try {
      return this.document.edit({ ...edit, selection: this.currentSelection })
    } finally {
      this.nextSelection = undefined
    }
  }

  select(selection: Selection): void {
    if (sameSelection(selection, this.currentSelection)) return
    // Moving the caret ends the undo step that typing was extending.
    this.document.history.close()
    if (this.earlier.length === MOST_EARLIER_SELECTIONS) this.earlier.shift()
    this.earlier.push(this.currentSelection)
    this.setSelection(selection)
  }

  /** Goes back to where the carets were before they moved. */
  undoSelection(): boolean {
    const selection = this.earlier.pop()
    if (selection) this.setSelection(selection)
    return !!selection
  }

  undo(): boolean {
    return this.restore(this.document.history.undo(this.document, this.currentSelection))
  }

  redo(): boolean {
    return this.restore(this.document.history.redo(this.document, this.currentSelection))
  }

  dispose(): void {
    this.unsubscribe()
    this.listeners.clear()
  }

  private restore(selection: Selection | null): boolean {
    if (selection) this.setSelection(clampSelection(selection, this.text.length))
    return !!selection
  }

  private setSelection(selection: Selection): void {
    this.currentSelection = selection
    const { text } = this
    this.notify({ before: text, after: text, changes: [] })
  }

  private updated(update: Update): void {
    if (update.changes.length) {
      if (this.earlier.length) this.earlier = []
      this.currentSelection =
        this.nextSelection ?? mapSelection(this.currentSelection, update.changes)
    }
    this.notify(update)
  }

  private notify(update: Update): void {
    this.listeners.forEach(listener => listener(update))
  }
}

const mapSelection = ({ ranges, main }: Selection, changes: Changes): Selection =>
  createSelection(
    ranges.map(({ anchor, head }) => ({
      anchor: mapPosition(anchor, changes, -1),
      head: mapPosition(head, changes, -1)
    })),
    main
  )
