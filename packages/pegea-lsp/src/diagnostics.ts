import {
  defineColorMark,
  markData,
  MarkBuffer,
  MarkSet,
  markValue,
  WAVE,
  type EditorView,
  type Text
} from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { LspDocuments, OpenDocument } from './documents'
import { offsetOf, rangeOf } from './positions'

const underlined = (color: string) => defineColorMark('under', color, WAVE)
/** By severity, which starts at 1. */
const STYLES = [0, ...['error', 'warning', 'info', 'hint'].map(underlined)]
const DEPRECATED = defineColorMark('through', 'faded')
const DEPRECATED_TAG = 2

/** A problem, and where it is now. */
export interface Problem {
  readonly from: number
  readonly to: number
  readonly diagnostic: lsp.Diagnostic
}

/** The problems of one file. Any number of editors can show them. */
export class FileDiagnostics {
  readonly marks = new MarkSet()
  /** The data of a mark is an index here. */
  private items: readonly lsp.Diagnostic[] = []
  #isExamined = false
  readonly #found = new MarkBuffer()
  readonly #untrack: () => void

  constructor(readonly file: OpenDocument) {
    this.#untrack = file.document.track(this.marks)
  }

  /** All as the server sent them, or null if it has not said anything yet. */
  get all(): readonly lsp.Diagnostic[] | null {
    return this.#isExamined ? this.items : null
  }

  /** The problems that touch a part of the text, each at its current place. */
  at(from: number, to: number): Problem[] {
    const found = this.#found
    const items = this.items
    found.clear()
    this.marks.collect(from, to, found)
    return Array.from({ length: found.length }, (_, index) => ({
      from: found.from[index]!,
      to: found.to[index]!,
      diagnostic: items[markData(found.value[index]!)]!
    }))
  }

  /** The same for the server, which expects its own objects back. */
  forServer(from: number, to: number): lsp.Diagnostic[] {
    const { text } = this.file.document
    return this.at(from, to).map(problem => ({
      ...problem.diagnostic,
      range: rangeOf(text, problem.from, problem.to)
    }))
  }

  /** The next problem in a direction, starting over at the end of the file. */
  next(position: number, direction: -1 | 1): Problem | null {
    const start = direction > 0 ? position + 1 : position
    const mark =
      this.marks.nearest(start, direction) ??
      this.marks.nearest(direction > 0 ? 0 : this.file.document.text.length + 1, direction)
    return mark && { from: mark.from, to: mark.to, diagnostic: this.items[markData(mark.value)]! }
  }

  /** @internal */
  set(text: Text, version: number, items: readonly lsp.Diagnostic[]): void {
    if (!items.length) this.clear()
    this.#isExamined = true
    if (!items.length) return
    this.items = items
    const count = items.length
    const from = new Int32Array(count)
    const to = new Int32Array(count)
    const value = new Int32Array(count)
    const starts = Float64Array.from(items, ({ range }, index) => {
      // Sorts by position, and tells afterwards which item it was.
      return offsetOf(text, range.start) * count + index
    }).sort()
    for (let at = 0; at < count; at++) {
      const index = starts[at]! % count
      const { range, severity = 1, tags } = items[index]!
      from[at] = (starts[at]! - index) / count
      to[at] = Math.max(from[at]!, offsetOf(text, range.end))
      // A problem without any text still has to be visible.
      if (from[at] === to[at] && to[at]! < text.length) to[at]!++
      const style = tags?.includes(DEPRECATED_TAG) ? DEPRECATED : STYLES[severity]!
      value[at] = markValue(style, index)
    }
    // Nearly every key brings the same problems again, and setting them draws a frame.
    const { file, marks } = this
    const found = this.#found
    found.clear()
    marks.collect(0, file.document.text.length, found)
    const isShown = (start: number, at: number) =>
      start === found.from[at] && to[at] === found.to[at] && value[at] === found.value[at]
    if (version === file.document.version && found.length === count && from.every(isShown)) return
    marks.set(from, to, value)
    file.catchUp(version, marks)
  }

  /** @internal */
  clear(): void {
    // Mark listeners may read the previous diagnostics synchronously.
    this.marks.clear()
    if (this.items.length) this.items = []
    this.#isExamined = false
  }

  /** @internal */
  dispose(): void {
    this.#untrack()
  }
}

/** Keeps what the server says about the open files, and shows it in their editors. */
export class Diagnostics {
  readonly #files = new WeakMap<OpenDocument, FileDiagnostics>()
  readonly #listeners = new Set<(uri: string, items: readonly lsp.Diagnostic[]) => void>()

  constructor(private readonly documents: LspDocuments) {}

  of(file: OpenDocument): FileDiagnostics {
    let found = this.#files.get(file)
    if (!found) this.#files.set(file, (found = new FileDiagnostics(file)))
    return found
  }

  show(view: EditorView, file: OpenDocument): () => void {
    return view.showMarks(this.of(file).marks)
  }

  /** Called with the problems of every file, also of those that are not open. */
  subscribe(listener: (uri: string, items: readonly lsp.Diagnostic[]) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  receive({ uri, version, diagnostics }: lsp.PublishDiagnosticsParams): void {
    const file = this.documents.get(uri)
    if (file) {
      const about = file.takeSent(version ?? undefined)
      // A sent text can outlast its mapping when many edits share one flush.
      if (!about || !file.canCatchUp(about.version)) return
      this.of(file).set(about.text, about.version, diagnostics)
    }
    for (const listener of this.#listeners) listener(uri, diagnostics)
  }

  /** Takes all problems away, once there is no server that could correct them. */
  clear(): void {
    for (const file of this.documents.values()) this.#files.get(file)?.clear()
  }
}
