import { Strings } from '@salplabs/columns'
import { SharedTape, Tape, valueOf } from '@salplabs/json-source/tape'
import type { Changes, EditorDocument } from '@salplabs/pegea/document'

export function validJsonSource(normalized: string): boolean {
  const probe = new Tape(normalized, new Strings())
  return !probe.isBroken && probe.count > 0
}

type Current = { kind: 'current'; readonly value: unknown }
type Settled = Current | { kind: 'invalid'; error: string; previous: Current | null }
type State =
  | { kind: 'unused'; settled: Settled | null }
  | { kind: 'outdated'; previous: Current | null }
  | Settled

/**
 * The JSON of a document. It is only parsed while a reader is attached. `current` is null unless the
 * latest text is valid. `display` keeps the last valid value while the user is typing.
 */
export class ParsedValue {
  private state: State = { kind: 'unused', settled: null }
  private readers = 0

  constructor(private readonly document: EditorDocument) {}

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

  attach(): void {
    this.readers++
    if (this.state.kind === 'unused')
      this.state = this.state.settled ?? { kind: 'outdated', previous: null }
  }

  detach(): void {
    if (!--this.readers) this.state = { kind: 'unused', settled: this.settled }
  }

  invalidate(): void {
    if (this.state.kind === 'unused') this.state.settled = null
    else if (!this.outdated) this.state = { kind: 'outdated', previous: this.display }
  }

  /** Returns the value for a structured edit and parses the text if necessary. */
  forEdit(): unknown {
    const result = this.settled ?? this.parse()
    if (this.outdated) this.state = result
    return result.kind === 'current' ? result.value : null
  }

  refresh(changes?: Changes): void {
    if (this.state.kind !== 'unused') this.state = this.parse(changes)
  }

  private parse(changes?: Changes): Settled {
    const { document } = this
    if (changes) SharedTape.of(document).catchUpChanges(document, changes)
    try {
      return { kind: 'current', value: valueOf(document, document) }
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      return { kind: 'invalid', error, previous: this.display }
    }
  }
}
