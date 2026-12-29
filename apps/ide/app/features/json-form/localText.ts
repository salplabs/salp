import { changesTo, EditorDocument } from '@salpland/pegea/document'

/** The text of a form for something that is no file of its own, such as a part of a particle. */
export class LocalText {
  readonly document: EditorDocument
  onEdit: ((source: string) => void) | undefined
  private isSyncing = false
  private readonly stop: () => void

  constructor(source: string) {
    this.document = new EditorDocument(source)
    this.stop = this.document.subscribe(({ changes }) => {
      if (changes.length && !this.isSyncing) this.onEdit?.(this.document.text.toString())
    })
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
    this.stop()
    this.onEdit = undefined
  }
}
