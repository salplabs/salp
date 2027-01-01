import {
  changesTo,
  EditorDocument,
  plainText,
  type Changes,
  type LineEnding
} from '@salplabs/pegea/document'
import type { DocumentHistory } from '~/workbench/editor/documentHistory'
import { readSource, SourceText } from '~/workbench/editor/sourceText'
import { ParsedValue } from './parsedValue'

export type ChangesOf = (text: EditorDocument['text'], next: string) => Changes

/**
 * The text of an open file with its line ending and its JSON. Editors change `document` directly,
 * and everything else goes through `write` or `replace`.
 */
export class DocumentText {
  readonly document: EditorDocument
  readonly parsed: ParsedValue
  /** Changes with every edit. 0 is a file that wasn't loaded yet. */
  revision = 0
  /** Follows `document` in the same call. */
  source: SourceText
  private isWriting = false
  // What all changes since the last preview have in common with the text that it has.
  private unchangedStart = Infinity
  private unchangedEnd = Infinity
  private preview: { version: number; length: number }

  constructor(
    initialSource: string,
    history: DocumentHistory,
    events: {
      canEdit(): boolean
      /** An editor changed the text. Runs while a key is handled. */
      edited(): void
    }
  ) {
    const { normalized, ending } = readSource(initialSource)
    this.document = new EditorDocument(normalized, plainText, history)
    this.parsed = new ParsedValue(this.document)
    this.source = new SourceText(this.document.text, ending, initialSource)
    this.preview = { version: 0, length: this.document.text.length }
    this.document.canEdit = () => !this.isWriting && events.canEdit()
    this.document.subscribe(({ before, after, changes }) => {
      if (changes.length) {
        this.unchangedStart = Math.min(this.unchangedStart, changes[0]!.from)
        this.unchangedEnd = Math.min(
          this.unchangedEnd,
          before.length - changes[changes.length - 1]!.to
        )
      }
      if (this.isWriting) return
      if (!changes.length) {
        // Another language only describes the same characters differently.
        if (after !== this.source.text) this.source = this.source.withText(after)
        return
      }
      this.source = new SourceText(after, this.source.ending)
      this.revision++
      events.edited()
    })
  }

  /** Changes the text without treating it as the edit of a user. */
  write(ending: LineEnding, apply: () => void, source?: string): void {
    this.isWriting = true
    try {
      apply()
    } finally {
      this.isWriting = false
      this.source = new SourceText(this.document.text, ending, source)
      this.revision++
      this.parsed.invalidate()
    }
  }

  /** Replaces the text. Views keep their place, because only the difference changes. */
  replace(
    source: string,
    record?: (changes: Changes) => void,
    changesOf: ChangesOf = changesTo
  ): void {
    const { normalized, ending } = readSource(source)
    const changes = changesOf(this.document.text, normalized)
    if (changes.length || ending !== this.source.ending) record?.(changes)
    this.write(ending, () => this.document.apply(changes), source)
  }

  /** The text for a preview, with what changed since the last call. */
  previewSnapshot() {
    const { revision, source } = this
    const { text } = source
    const { version } = this.document
    const sourceEdit =
      this.unchangedStart === Infinity
        ? undefined
        : {
            base: this.preview.version,
            from: this.unchangedStart,
            to: this.preview.length - this.unchangedEnd,
            added: text.length - this.unchangedStart - this.unchangedEnd
          }
    this.preview = { version, length: text.length }
    this.unchangedStart = this.unchangedEnd = Infinity
    return {
      revision,
      text,
      version,
      sourceEdit,
      get source() {
        return source.toString()
      }
    }
  }
}
