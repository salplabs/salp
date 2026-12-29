import {
  mapPosition,
  type Changes,
  type EditorDocument,
  type MarkSet,
  type Text,
  type Update
} from '@salpland/pegea/document'
import type * as lsp from 'vscode-languageserver-protocol'
import type { LspConnection } from './connection'
import { offsetOf, positionOf } from './positions'

/** Edits that are kept so that an answer about an older text can still be used. They are small. */
const LONGEST_LOG = 1024
/** Texts that are kept until the server has examined them. Each may hold on to a chunk. */
const MOST_TEXTS = 8
/** An edit in many places is sent as one, unless that repeats more text than this per place. */
const TEXT_PER_CHANGE = 128
const FEW_CHANGES = 16
/** Even escaped as six JSON bytes per UTF-16 unit, this costs less than another range. */
const MAX_GAP = 12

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
  private pending: lsp.TextDocumentContentChangeEvent[] = []
  /** Where the text of the last pending change ends, if typing on can extend it, or -1. */
  private typedTo = -1
  /** The last edits. The newest leads to the current version. */
  private log: Changes[] = []
  /** The texts that the server has, and may still say something about by itself. */
  private sent: Snapshot[] = []
  private readonly unsubscribe: () => void

  constructor(
    private readonly owner: LspDocuments,
    readonly uri: string,
    readonly languageId: string,
    readonly document: EditorDocument
  ) {
    this.unsubscribe = document.subscribe(this.updated)
  }

  /** What a request is about. Take it at the same time as the request is made. */
  snapshot(): Snapshot {
    return { version: this.document.version, text: this.document.text }
  }

  /** The text of a version that the server knew, or else null. Older ones are forgotten. */
  takeSent(version: number | undefined): Snapshot | null {
    const index = version === undefined ? this.sent.length - 1 : this.indexOfSent(version)
    if (index < 0) return null
    this.sent.splice(0, index)
    return this.sent[0]!
  }

  /** Whether a position in the text of a version can still be found. */
  canCatchUp(version: number): boolean {
    return this.document.version - version <= this.log.length
  }

  /** Where a position in a text is now, or -1 if that is unknown. */
  offsetAt({ version, text }: Snapshot, position: lsp.Position, side: -1 | 1 = 1): number {
    if (!this.canCatchUp(version)) return -1
    let offset = offsetOf(text, position)
    for (let index = this.firstSince(version); index < this.log.length; index++)
      offset = mapPosition(offset, this.log[index]!, side)
    return offset
  }

  /** Moves marks that were made for the text of a version to where they are now. */
  catchUp(version: number, marks: MarkSet): void {
    for (let index = this.firstSince(version); index < this.log.length; index++)
      marks.apply(this.log[index]!)
  }

  /** @internal */
  open(connection: LspConnection): void {
    this.pending = []
    this.typedTo = -1
    this.log = []
    this.sent = []
    const { uri, languageId, document } = this
    connection.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: document.version, text: document.text.toString() }
    })
    if (connection.isReady) this.sent.push(this.snapshot())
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
    this.sent.push(this.snapshot())
    if (this.sent.length > MOST_TEXTS) this.sent.shift()
  }

  /** @internal */
  dispose(): void {
    this.unsubscribe()
    this.pending = []
    this.log = []
    this.sent = []
  }

  private indexOfSent(version: number): number {
    return this.sent.findIndex(snapshot => snapshot.version === version)
  }

  private firstSince(version: number): number {
    return Math.max(0, this.log.length - this.document.version + version)
  }

  private readonly updated = (update: Update): void => {
    const { before, after, changes } = update
    if (!changes.length || !this.owner.connection.isReady) return
    this.log.push(changes)
    if (this.log.length > LONGEST_LOG) this.log.shift()
    if (!this.pending.length) this.owner.changed(this)

    const first = changes[0]!
    if (changes.length > 1) {
      this.typedTo = -1
      const many = changes.length > FEW_CHANGES
      const last = changes.at(-1)!
      let shift = after.length - before.length
      if (many && last.to - first.from < changes.length * TEXT_PER_CHANGE) {
        this.push(before, first.from, last.to, after.slice(first.from, last.to + shift))
        return
      }
      // Send right to left in before coordinates. Subtract each edit's delta to
      // find the corresponding boundaries in after.
      for (let end = changes.length - 1; end >= 0;) {
        const { to } = changes[end]!
        const until = to + shift
        let start = end
        for (;;) {
          const change = changes[start]!
          shift += change.to - change.from - change.insert.length
          if (!start || !many || change.from - changes[start - 1]!.to > MAX_GAP) break
          start--
        }
        const { from, insert } = changes[start]!
        this.push(
          before,
          from,
          to,
          start === end ? insert.toString() : after.slice(from + shift, until)
        )
        end = start - 1
      }
      return
    }
    const isTyped = first.from === first.to
    if (isTyped && first.from === this.typedTo) {
      this.pending.at(-1)!.text += first.insert.toString()
    } else this.push(before, first.from, first.to, first.insert.toString())
    this.typedTo = first.from + first.insert.length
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
