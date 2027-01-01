import { Strings } from '@salplabs/columns'
import { SharedTape, Tape, valueOf } from '@salplabs/json-source/tape'
import { type Changes, EditorDocument } from '@salplabs/pegea/document'
import { readSource, readTextDocument, SourceText } from '../editor/sourceText'
import type { DocumentResourceOptions } from './editorResourceTypes'

export const readJsonDocument = (document: EditorDocument): unknown => valueOf(document, document)
export const readOptionalJsonDocument = (document: EditorDocument): unknown =>
  document.text.length ? valueOf(document, document) : null

export function validJsonSource(normalized: string): boolean {
  const probe = new Tape(normalized, new Strings())
  return !probe.isBroken && probe.count > 0
}

export type Current<T> = { kind: 'current'; readonly value: T }
type Reader<T> = Pick<DocumentResourceOptions<T>, 'readValue' | 'optional' | 'allowEmpty'>
type Settled<T> = Current<T> | { kind: 'invalid'; error: string; previous: Current<T> | null }
type State<T> =
  | { kind: 'unused'; settled: Settled<T> | null }
  | { kind: 'outdated'; previous: Current<T> | null }
  | Settled<T>

/**
 * The parsed value of a document. `current` is null unless the latest text is valid. `display`
 * keeps the last valid value while the user is typing.
 */
export class ParsedValue<T> {
  private state: State<T> = { kind: 'outdated', previous: null }
  private reader: Reader<T>['readValue']

  constructor(
    private readonly document: EditorDocument,
    private readonly options: Reader<T>
  ) {
    this.reader = options.readValue
  }

  /**
   * Call this after a rename, because another file type can need another parser. Drops the old
   * value and returns whether the text has to be parsed again.
   */
  pathChanged(): boolean {
    const next = this.options.readValue
    if (next === this.reader) return false
    this.reader = next
    this.state =
      this.state.kind === 'unused'
        ? { kind: 'unused', settled: null }
        : { kind: 'outdated', previous: null }
    return this.outdated
  }

  private get settled() {
    const state = this.state
    if (state.kind === 'unused') return state.settled
    return state.kind === 'outdated' ? null : state
  }

  get current() {
    const state = this.settled
    return state?.kind === 'current' ? state : null
  }

  get display() {
    if (this.state.kind === 'outdated') return this.state.previous
    const state = this.settled
    return state?.kind === 'current' ? state : (state?.previous ?? null)
  }

  get error() {
    const state = this.settled
    return state?.kind === 'invalid' ? state.error : null
  }

  get outdated() {
    return this.state.kind === 'outdated'
  }

  use(needed: boolean): boolean {
    if (this.state.kind === 'unused') {
      if (!needed) return false
      this.state = this.state.settled ?? { kind: 'outdated', previous: null }
      return this.outdated
    }
    if (!needed) this.state = { kind: 'unused', settled: this.settled }
    return false
  }

  invalidate(): void {
    if (this.state.kind === 'unused') this.state.settled = null
    else if (!this.outdated) this.state = { kind: 'outdated', previous: this.display }
  }

  /**
   * Returns the value for a structured edit and parses the text if necessary, even if no view uses
   * the value.
   */
  forEdit(source: SourceText): T | null {
    const result = this.settled ?? this.read(source)
    if (this.outdated) this.state = result
    return result.kind === 'current' ? result.value : null
  }

  refresh(source: SourceText, changes?: Changes, prepared?: Current<T>): void {
    if (this.state.kind !== 'unused') this.state = prepared ?? this.read(source, changes)
  }

  private read(source: SourceText, changes?: Changes): Settled<T> {
    const { document } = this
    const readValue = this.reader
    if (readValue === readTextDocument)
      return {
        kind: 'current',
        get value() {
          return readValue(document, source)
        }
      }
    if (changes) SharedTape.of(document).catchUpChanges(document, changes)
    try {
      return { kind: 'current', value: readValue(document, source) }
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      return { kind: 'invalid', error, previous: this.display }
    }
  }

  /**
   * Checks a replacement before it changes the document. Returns an error message, the value from a
   * custom reader, or null if the text is valid JSON or plain text.
   */
  validate(source: string): string | Current<T> | null {
    const { optional, allowEmpty } = this.options
    const read = this.reader
    if (read === readTextDocument) return null
    const { normalized, ending } = readSource(source)
    if ((source || !(optional || allowEmpty)) && !validJsonSource(normalized))
      return 'This file is not valid JSON.'
    if (read === readJsonDocument || read === readOptionalJsonDocument) return null
    // A custom reader can reject valid JSON. Return its value, so that the accepted text isn't
    // parsed again.
    const candidate = new EditorDocument(normalized)
    try {
      return {
        kind: 'current',
        value: read(candidate, new SourceText(candidate.text, ending, source))
      }
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }
}
