import {
  mapPosition,
  type Change,
  type EditorDocument,
  type MarkSet,
  type Text,
  type Update
} from '@salpland/code-editor/document'
import type * as lsp from 'vscode-languageserver-protocol'
import type { LspConnection } from './connection'
import { offsetOf, positionOf } from './positions'

/** Edits that are kept so that an answer about an older text can still be used. */
const LONGEST_LOG = 64
/** An edit in many places is sent as one, unless that repeats more text than this per place. */
const TEXT_PER_CHANGE = 128
const FEW_CHANGES = 16

/**
 * A file that the server gets every edit of. The version it knows is the one of the document, so
 * an answer says by itself which text it is about.
 */
export class OpenDocument {
  /** How many users keep it open. */
  users = 1
  private pending: lsp.TextDocumentContentChangeEvent[] = []
  /** Where the text of the last pending change ends, if typing on can extend it, or -1. */
  private typedTo = -1
  /** The last edits. The newest leads to the current version. */
  private log: Update[] = []
  private readonly unsubscribe: () => void

  constructor(
    private readonly owner: LspDocuments,
    readonly uri: string,
    readonly languageId: string,
    readonly document: EditorDocument
  ) {
    this.unsubscribe = document.subscribe(this.updated)
  }

  /** The text that an answer is about, or null if it is too old to be of use. */
  textAt(version: number): Text | null {
    const age = this.document.version - version
    if (age === 0) return this.document.text
    return this.log[this.log.length - age]?.before ?? null
  }

  /** Where a position in the text of a version is now, or -1 if that is unknown. */
  offsetAt(version: number, position: lsp.Position, side: -1 | 1 = 1): number {
    const text = this.textAt(version)
    if (!text) return -1
    let offset = offsetOf(text, position)
    for (let index = this.firstSince(version); index < this.log.length; index++)
      offset = mapPosition(offset, this.log[index]!.changes, side)
    return offset
  }

  /** Moves marks that were made for the text of a version to where they are now. */
  catchUp(version: number, marks: MarkSet): void {
    for (let index = this.firstSince(version); index < this.log.length; index++)
      marks.apply(this.log[index]!.changes)
  }

  /** Forgets the edits that led to a version, once nothing older is going to be answered. */
  forgetBefore(version: number): void {
    const first = this.firstSince(version)
    if (first > 0) this.log.splice(0, first)
  }

  /** @internal */
  open(connection: LspConnection): void {
    this.pending = []
    this.typedTo = -1
    this.log = []
    const { uri, languageId, document } = this
    connection.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: document.version, text: document.text.toString() }
    })
  }

  /** @internal */
  flush(connection: LspConnection): void {
    if (!this.pending.length) return
    connection.notify('textDocument/didChange', {
      textDocument: { uri: this.uri, version: this.document.version },
      contentChanges: this.pending
    })
    this.pending = []
    this.typedTo = -1
  }

  /** @internal */
  dispose(): void {
    this.unsubscribe()
    this.pending = []
    this.log = []
  }

  private firstSince(version: number): number {
    return Math.max(0, this.log.length - (this.document.version - version))
  }

  private readonly updated = (update: Update): void => {
    const { before, after, changes } = update
    if (!changes.length || !this.owner.connection.isReady) return
    this.log.push(update)
    if (this.log.length > LONGEST_LOG) this.log.shift()
    if (!this.pending.length) this.owner.changed(this)

    const first = changes[0]!
    if (changes.length > 1) {
      this.typedTo = -1
      const last = changes.at(-1)!
      if (
        changes.length > FEW_CHANGES &&
        last.to - first.from < changes.length * TEXT_PER_CHANGE
      ) {
        const to = last.to + after.length - before.length
        this.push(before, first.from, last.to, after.slice(first.from, to))
      }
      // From the last to the first, so that each is where it was before the edit.
      else
        for (let index = changes.length - 1; index >= 0; index--)
          this.pushChange(before, changes[index]!)
      return
    }
    const isTyped = first.from === first.to
    if (isTyped && first.from === this.typedTo) {
      const last = this.pending.at(-1)!
      this.pending[this.pending.length - 1] = {
        ...last,
        text: last.text + first.insert.toString()
      }
    } else this.pushChange(before, first)
    this.typedTo = first.from + first.insert.length
  }

  private pushChange(before: Text, { from, to, insert }: Change): void {
    this.push(before, from, to, insert.toString())
  }

  private push(before: Text, from: number, to: number, text: string): void {
    const start = positionOf(before, from)
    const range = { start, end: from === to ? start : positionOf(before, to) }
    this.pending.push({ range, text })
  }
}

/** The files that the server knows from here, and not from the disk. */
export class LspDocuments {
  private readonly open = new Map<string, OpenDocument>()
  private readonly dirty: OpenDocument[] = []
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(readonly connection: LspConnection) {
    connection.beforeRequest = this.flush
    connection.onReady = () => {
      this.dirty.length = 0
      for (const document of this.open.values()) document.open(connection)
    }
  }

  get(uri: string): OpenDocument | undefined {
    return this.open.get(uri)
  }

  values(): Iterable<OpenDocument> {
    return this.open.values()
  }

  /** Opens a file, or adds a user to it. Everyone has to use the same document. */
  acquire(uri: string, languageId: string, document: EditorDocument): OpenDocument {
    const known = this.open.get(uri)
    if (known?.document === document && known.languageId === languageId) {
      known.users++
      return known
    }
    if (known) this.close(known)
    const opened = new OpenDocument(this, uri, languageId, document)
    this.open.set(uri, opened)
    opened.open(this.connection)
    return opened
  }

  release(document: OpenDocument): void {
    if (--document.users === 0 && this.open.get(document.uri) === document) this.close(document)
  }

  /** Sends the edits that the server does not have yet. Every request does this first. */
  readonly flush = (): void => {
    clearTimeout(this.timer)
    this.timer = undefined
    for (const document of this.dirty) document.flush(this.connection)
    this.dirty.length = 0
  }

  /** @internal Edits leave once the key that made them has been handled. */
  changed(document: OpenDocument): void {
    this.dirty.push(document)
    this.timer ??= setTimeout(this.flush, 0)
  }

  private close(document: OpenDocument): void {
    this.flush()
    document.dispose()
    this.open.delete(document.uri)
    this.connection.notify('textDocument/didClose', { textDocument: { uri: document.uri } })
  }
}
