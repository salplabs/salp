import { LabelSet } from '@salplabs/pegea'
import {
  mapPosition,
  type ChangeRange,
  type Changes,
  type EditorDocument,
  type MarkSet,
  type Text
} from '@salplabs/pegea/document'
import type * as lsp from 'vscode-languageserver-protocol'
import type { LspConnection } from './connection'
import { NameColors } from './nameColors'
import { offsetOf, positionOf } from './positions'

/** In longer files, the server is not asked for what it has to read all of the text for. */
export const LONGEST_EXAMINED = 4_000_000
/** Edits that are kept so that an answer about an older text can still be used. They are small. */
const LONGEST_LOG = 1024
/** Texts that are kept until the server has examined them. Each may hold on to a chunk. */
const MOST_TEXTS = 8
/** An edit in many places is sent as one, unless that repeats more text than this per place. */
const TEXT_PER_CHANGE = 128
const FEW_CHANGES = 16
/** Even escaped as six JSON bytes per UTF-16 unit, this costs less than another range. */
const MAX_GAP = 12

/** Mutable so that an expired log entry can serve the next edit. */
class Mapping implements ChangeRange {
  from = 0
  to = 0
  length = 0

  // Expose insert.length without a second object per cursor.
  get insert() {
    return this
  }
}

/** A text that the server was asked about. */
export interface Snapshot {
  readonly version: number
  readonly text: Text
}

/**
 * A file that the server gets every edit of. The version it knows is the one of the document, so
 * an answer says by itself which text it is about.
 */
export class OpenDocument {
  /** How many users keep it open. */
  users = 1
  #pending: lsp.TextDocumentContentChangeEvent[] = []
  /** Where the text of the last pending change ends, if typing on can extend it, or -1. */
  #typedTo = -1
  /** The last edits. The newest leads to the current version. */
  #log: Mapping[][] = []
  /** The texts that the server has, and may still say something about by itself. */
  #sent: Snapshot[] = []
  /** What the server says about names. It moves with the text, also while no view shows it. */
  readonly colors: MarkSet = new NameColors()
  /** The boxes of its colors. They are there for every view, like the colors of names. */
  readonly swatches = new LabelSet()
  /**
   * Hints between the characters, for one view at a time: they are only about what that one has
   * on the screen. Another view of the same file has its own.
   */
  readonly hints = new LabelSet()
  readonly #cleanups: (() => void)[]

  constructor(
    private readonly owner: LspDocuments,
    readonly uri: string,
    readonly languageId: string,
    readonly document: EditorDocument
  ) {
    // It follows the text like the marks do. As a listener, it would hear of an edit after some
    // that ask the server about the new text at once.
    this.#cleanups = [this.colors, this.swatches, this.hints, this].map(it => document.track(it))
  }

  /** Moves these marks with the text for as long as the file is open. */
  track(marks: MarkSet): void {
    this.#cleanups.push(this.document.track(marks))
  }

  /** What a request is about. Take it at the same time as the request is made. */
  snapshot(): Snapshot {
    return { version: this.document.version, text: this.document.text }
  }

  /** What a request about a position in the current text says. */
  placeOf(offset: number): lsp.TextDocumentPositionParams {
    return {
      textDocument: { uri: this.uri },
      position: positionOf(this.document.text, offset)
    }
  }

  /** The text of a version that the server knew, or else null. Older ones are forgotten. */
  takeSent(version: number | undefined): Snapshot | null {
    const index =
      version === undefined
        ? this.#sent.length - 1
        : this.#sent.findIndex(snapshot => snapshot.version === version)
    if (index < 0) return null
    this.#sent.splice(0, index)
    return this.#sent[0]!
  }

  /** Whether a position in the text of a version can still be found. */
  canCatchUp(version: number): boolean {
    return this.document.version - version <= this.#log.length
  }

  /** Where a position in a text is now, or -1 if that is unknown. */
  offsetAt({ version, text }: Snapshot, position: lsp.Position, side: -1 | 1 = 1): number {
    if (!this.canCatchUp(version)) return -1
    let offset = offsetOf(text, position)
    for (let index = this.#firstSince(version); index < this.#log.length; index++)
      offset = mapPosition(offset, this.#log[index]!, side)
    return offset
  }

  /** Moves marks that were made for the text of a version to where they are now. */
  catchUp(version: number, marks: MarkSet): void {
    for (let index = this.#firstSince(version); index < this.#log.length; index++)
      marks.apply(this.#log[index]!)
  }

  /** @internal */
  open(connection: LspConnection): void {
    this.#pending = []
    this.#typedTo = -1
    this.#log = []
    this.#sent = []
    const { uri, languageId, document } = this
    connection.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: document.version, text: document.text.toString() }
    })
    if (connection.isReady) this.#sent.push(this.snapshot())
  }

  /** @internal */
  flush(connection: LspConnection): void {
    if (!this.#pending.length) return
    connection.notify('textDocument/didChange', {
      textDocument: { uri: this.uri, version: this.document.version },
      contentChanges: this.#pending
    })
    this.#pending = []
    this.#typedTo = -1
    this.#sent.push(this.snapshot())
    if (this.#sent.length > MOST_TEXTS) this.#sent.shift()
  }

  /** @internal */
  dispose(): void {
    for (const cleanup of this.#cleanups) cleanup()
    this.#pending = []
    this.#log = []
    this.#sent = []
  }

  #firstSince(version: number): number {
    return Math.max(0, this.#log.length - this.document.version + version)
  }

  /** @internal */
  apply(changes: Changes, after: Text, before: Text): void {
    if (!this.owner.connection.isReady) return
    // Keep the mapping after the sent text expires, without retaining its chunks.
    const ranges = this.#log.length === LONGEST_LOG ? this.#log.shift()! : []
    ranges.length = changes.length
    for (let i = 0; i < changes.length; i++) {
      const { from, to, insert } = changes[i]!
      const range = (ranges[i] ??= new Mapping())
      range.from = from
      range.to = to
      range.length = insert.length
    }
    this.#log.push(ranges)
    if (!this.#pending.length) this.owner.changed(this)

    const count = changes.length
    const many = count > FEW_CHANGES
    let end = count - 1
    const last = changes[end]!.to
    const dense = many && last - changes[0]!.from < count * TEXT_PER_CHANGE
    let shift = after.length - before.length
    // Send right to left in before coordinates. Subtract each edit's delta to
    // find the corresponding boundaries in after.
    let until = last + shift
    for (let i = dense ? 0 : end; i >= 0; i--) {
      const { from, to: stop, insert } = changes[i]!
      shift = dense ? 0 : shift + stop - from - insert.length
      if (many && i && from - changes[i - 1]!.to <= MAX_GAP) continue
      const { to } = changes[end]!
      const text = i === end ? insert.toString() : after.slice(from + shift, until)
      if (count === 1 && from === to && from === this.#typedTo) this.#pending.at(-1)!.text += text
      else this.#push(before, from, to, text)
      this.#typedTo = count === 1 ? from + text.length : -1
      end = i - 1
      if (i) until = changes[end]!.to + shift
    }
  }

  #push(before: Text, from: number, to: number, text: string): void {
    const start = positionOf(before, from)
    const range = { start, end: from === to ? start : positionOf(before, to) }
    this.#pending.push({ range, text })
  }
}

/** The files that the server knows from here, and not from the disk. */
export class LspDocuments {
  readonly #open = new Map<string, OpenDocument>()
  readonly #dirty: OpenDocument[] = []
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(readonly connection: LspConnection) {
    connection.beforeRequest = this.flush
    connection.onReady = () => {
      this.#dirty.length = 0
      for (const document of this.#open.values()) document.open(connection)
    }
  }

  get(uri: string): OpenDocument | undefined {
    return this.#open.get(uri)
  }

  values(): Iterable<OpenDocument> {
    return this.#open.values()
  }

  /** Opens a file, or adds a user to it. Everyone has to use the same document. */
  acquire(uri: string, languageId: string, document: EditorDocument): OpenDocument {
    const known = this.#open.get(uri)
    if (known?.document === document && known.languageId === languageId) {
      known.users++
      return known
    }
    if (known) this.#close(known)
    const opened = new OpenDocument(this, uri, languageId, document)
    this.#open.set(uri, opened)
    opened.open(this.connection)
    return opened
  }

  release(document: OpenDocument): void {
    if (--document.users === 0 && this.#open.get(document.uri) === document) this.#close(document)
  }

  /** Sends the edits that the server does not have yet. Every request does this first. */
  readonly flush = (): void => {
    clearTimeout(this.#timer)
    this.#timer = undefined
    for (const document of this.#dirty) document.flush(this.connection)
    this.#dirty.length = 0
  }

  /** @internal Edits leave once the key that made them has been handled. */
  changed(document: OpenDocument): void {
    this.#dirty.push(document)
    this.#timer ??= setTimeout(this.flush, 0)
  }

  #close(document: OpenDocument): void {
    this.flush()
    document.dispose()
    this.#open.delete(document.uri)
    this.connection.notify('textDocument/didClose', { textDocument: { uri: document.uri } })
  }
}
