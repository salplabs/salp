import type { FormDocument } from '@salplabs/editor-json-form'
import { changesTo, EditorDocument } from '@salplabs/pegea/document'

/** The text of a form for something that is no file of its own, such as a part of a particle. */
export class LocalText {
  readonly document: EditorDocument
  private isSyncing = false
  private isEdited = false
  private readonly stops: (() => void)[] = []

  constructor(source: string) {
    this.document = new EditorDocument(source)
    this.stops.push(
      this.document.subscribe(({ changes }) => {
        if (changes.length && !this.isSyncing) this.isEdited = true
      })
    )
  }

  /** Tells what somebody has done in the form, once the form itself knows it. */
  watch(form: FormDocument, onEdit: () => void): void {
    this.stops.push(
      form.subscribe(() => {
        if (!this.isEdited) return
        this.isEdited = false
        onEdit()
      })
    )
  }

  /** Takes over what has changed elsewhere, which is nothing that this form can undo. */
  sync(source: string): void {
    const changes = changesTo(this.document.text, source)
    if (!changes.length) return
    this.isSyncing = true
    this.document.apply(changes)
    this.isSyncing = false
  }

  dispose(): void {
    for (const stop of this.stops) stop()
  }
}
