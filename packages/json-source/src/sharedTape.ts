import { Strings } from '@salplabs/columns'
import type { EditorDocument, Text, Update } from '@salplabs/pegea/document'
import type { Snapshot } from './snapshot'
import { Tape, type Span, type Tags } from './tape'

/** The one place where a text differs from the version `base` of its document. */
export interface TextEdit {
  readonly base: number
  readonly from: number
  readonly to: number
  readonly added: number
}

/** What a {@link SharedTape} needs of the document that owns it. */
type Owner = Pick<EditorDocument, 'text' | 'version' | 'structure' | 'subscribe'>

const EMPTY_CHANGES: readonly Span[] = []

/**
 * The structure of a document that somebody edits, once for everything that shows it. The document
 * has the only reference, so both go together. It follows edits as long as a reader wants to hear
 * of them, catches up when the next one comes, and goes when nobody has anything left in it.
 */
export class SharedTape {
  readonly strings = new Strings()
  readonly tape: Tape
  /** The version of the document that the tape has the structure of. */
  version: number
  /** Goes up with every update, so that a reader knows whether it has missed one. */
  update = 0
  /** The file as plain objects, if somebody has asked for it. */
  snapshot: Snapshot | undefined
  /** Exact spans of the last direct edit, or empty when inferred from a diff. */
  lastChanges: readonly Span[] = EMPTY_CHANGES
  /** Never changes in place, because readers can come and go while others are told. */
  private readers: readonly TapeReader[] = []
  private stop: (() => void) | undefined

  private constructor(private readonly document: Owner) {
    this.tape = new Tape(document.text, this.strings)
    this.version = document.version
  }

  static of(document: Owner): SharedTape {
    return (document.structure ??= new SharedTape(document)) as SharedTape
  }

  /** The structure of a document as it is now, for somebody who wants to edit it. */
  static tapeOf(document: Owner): Tape {
    const shared = SharedTape.of(document)
    shared.catchUp()
    return shared.tape
  }

  /** Whether edits of the document arrive here as they happen. */
  get isLive(): boolean {
    return !!this.stop
  }

  /** Whether readers have numbers that would be lost with the tape. */
  get isRead(): boolean {
    return this.readers.length > 0
  }

  join(reader: TapeReader): void {
    this.readers = [...this.readers, reader]
  }

  leave(reader: TapeReader): void {
    this.readers = this.readers.filter(other => other !== reader)
    this.rest()
  }

  /** Follows the document from now on, with everything that has happened to it as one edit. */
  wake(): void {
    if (this.stop) return
    this.catchUp()
    this.stop = this.document.subscribe(this.follow)
  }

  /** Stops following once nobody wants to hear of edits. */
  rest(): void {
    if (this.readers.some(reader => !reader.isPaused)) return
    this.stop?.()
    this.stop = undefined
    if (!this.isRead && !this.snapshot) this.drop()
  }

  drop(): void {
    if (this.document.structure === this) this.document.structure = undefined
  }

  private apply(text: Text, changes: readonly Span[], version: number, exact: boolean): void {
    this.version = version
    if (!changes.length) {
      // Another language only describes the same characters differently.
      this.tape.text = text
      return
    }
    this.lastChanges = exact ? changes : EMPTY_CHANGES
    this.update++
    if (this.tape.update(text, changes)) this.snapshot?.outdate()
  }

  /** Goes on to a later version, with what is new in it if somebody knows. */
  catchUp(
    { text, version }: Pick<Owner, 'text' | 'version'> = this.document,
    edit?: TextEdit
  ): void {
    const { tape } = this
    if (text === tape.text) return
    const changes =
      edit?.base === this.version
        ? [{ from: edit.from, to: edit.to, insert: { length: edit.added } }]
        : differenceOf(tape.text, text)
    this.apply(text, changes, version, false)
  }

  /** Goes on to the next version with the exact changes that produced it. */
  catchUpChanges(
    { text, version }: Pick<Owner, 'text' | 'version'>,
    changes: readonly Span[]
  ): void {
    if (text === this.tape.text) return
    if (version === this.version + 1) this.apply(text, changes, version, true)
    else this.catchUp({ text, version })
  }

  private readonly follow = ({ before, after, changes }: Update): void => {
    // A listener before this one can have edited the text again, which arrives here first.
    if (before === this.tape.text && after === this.document.text)
      this.apply(after, changes, this.document.version, true)
    else this.catchUp()
    // A preview may already have applied this edit. Each reader tracks its own last update.
    const { readers } = this
    for (let at = 0; at < readers.length; at++) readers[at]!.hear()
  }
}

/** The one place where two texts differ. Those that share chunks are told apart without a look. */
function differenceOf(before: Text, after: Text): Span[] {
  const shorter = Math.min(before.length, after.length)
  const from = before.common(0, after, 0, shorter)
  const same = before.common(before.length, after, after.length, shorter - from, true)
  const to = before.length - same
  const length = after.length - same - from
  return from === to && !length ? [] : [{ from, to, insert: { length } }]
}

/** One view of a {@link SharedTape}, with numbers of its own for the entries. */
export class TapeReader {
  readonly shared: SharedTape
  private numbers?: Tags | null
  isPaused = false
  /** The last update that the listener has heard of. */
  private heard: number

  /**
   * `listener` runs after every edit of the text. {@link Tape.damage} says what is new if the text
   * can be read, unless `isWhole` says that there was more than that. When `!isWhole`, `changes`
   * holds the exact spans of that edit (or empty if inferred). The numbers of entries that are
   * gone are released by {@link Tags.follow}.
   */
  constructor(
    document: Owner,
    private readonly listener: (isWhole: boolean, changes: readonly Span[]) => void
  ) {
    const shared = (this.shared = SharedTape.of(document))
    shared.wake()
    this.heard = shared.update
    shared.join(this)
  }

  /** Layout and other observers only need notifications. A tag column follows every splice. */
  get tags(): Tags {
    if (this.numbers === null) throw new Error('Tape reader is disposed')
    return (this.numbers ??= this.shared.tape.addTags())
  }

  /** Lets edits wait. The numbers still stay with their entries. */
  pause(): void {
    this.isPaused = true
    this.shared.rest()
  }

  /** Hears of everything that has happened in the meantime at once. */
  resume(): void {
    if (!this.isPaused || this.numbers === null) return
    this.isPaused = false
    this.shared.wake()
    this.hear()
  }

  dispose(): void {
    this.isPaused = true
    if (this.numbers) this.shared.tape.removeTags(this.numbers)
    this.numbers = null
    this.shared.leave(this)
  }

  hear(): void {
    const { update, lastChanges } = this.shared
    if (this.isPaused || this.heard === update) return
    const isWhole = this.heard !== update - 1
    this.heard = update
    this.listener(isWhole, isWhole ? EMPTY_CHANGES : lastChanges)
  }
}
