import type { EditorView, Text, Update } from '@salplabs/pegea'
import type { OpenDocument } from './documents'

interface Pending<T> {
  cancel(): void
  orUndefined(): Promise<T | undefined>
}

const MARGIN = 60
const MAX_LINES = 170
const MAX_LENGTH = 65536

/** One request per feature. An edit leaves the previous decorations mapped until its answer. */
export class AfterPause<T> {
  private timer: ReturnType<typeof setTimeout> | undefined
  private call?: Pending<T>
  private from = 0
  private to = -1
  private failed = false
  /** Hidden lines are left out, so they are missing once they come back. */
  private unfolded = 0
  private readonly cleanups: (() => void)[]

  constructor(
    private readonly file: OpenDocument,
    private readonly delay: number,
    private readonly request: (text: Text, from: number, to: number) => Pending<T>,
    /** Returns whether there was only room for what is visible, so scrolling has to ask again. */
    private readonly show: (
      text: Text,
      answer: T | null,
      from: number,
      to: number,
      first: boolean,
      last: boolean
    ) => boolean | void,
    private readonly view?: EditorView,
    private readonly limit = Infinity
  ) {
    this.cleanups = [file.document.subscribe(this.updated)]
    if (view) this.cleanups.push(view.onRendered(this.rendered))
    this.schedule(0)
  }

  dispose(): void {
    clearTimeout(this.timer)
    this.call?.cancel()
    this.call = undefined
    for (const cleanup of this.cleanups) cleanup()
  }

  private readonly updated = ({ changes }: Update): void => {
    if (changes.length) this.schedule(this.delay)
  }

  private readonly rendered = (): void => {
    if (this.timer !== undefined || this.file.document.text.length > this.limit) return
    const { from, to } = this.view!.visibleRange
    if (from < this.from || to > this.to || this.unfolded !== this.view!.layout.unfolded)
      this.schedule(40)
  }

  schedule(delay: number): void {
    this.call?.cancel()
    this.call = undefined
    clearTimeout(this.timer)
    this.timer = setTimeout(this.ask, delay)
  }

  private readonly ask = async (): Promise<void> => {
    const { view, file } = this
    view?.flush()
    this.timer = undefined
    const { text, version } = file.document
    if (text.length > this.limit) {
      this.show(text, null, 0, 0, true, true)
      return
    }
    const windows: number[] = []
    if (view) {
      this.unfolded = view.layout.unfolded
      const { from, to } = view.visibleRange
      const { plan, rows } = view
      let start = from,
        line = text.lineAt(from)
      for (let i = plan.firstVisible; i <= plan.lastVisible; i++) {
        const row = rows.all[i]
        if (!row || row.from <= start) continue
        if (
          row.from + row.text.length - start > MAX_LENGTH ||
          row.line - line >= MAX_LINES ||
          (i > plan.firstVisible && row.line > plan.lines[i - 1]! + 1)
        ) {
          const previous = rows.all[i - 1]!
          windows.push(start, previous.from + previous.text.length)
          start = row.from
          line = row.line
        }
      }
      windows.push(start, to)
      const first = text.lineAt(from),
        last = text.lineAt(to)
      windows[0] = Math.max(
        0,
        text.lineStart(Math.max(0, first - MARGIN, text.lineAt(windows[1]!) - MAX_LINES + 1)),
        windows[1]! - MAX_LENGTH
      )
      const final = windows.at(-2)!
      this.from = windows[0]
      this.to = windows[windows.length - 1] = Math.min(
        text.lineEnd(Math.min(text.lines - 1, last + MARGIN, text.lineAt(final) + MAX_LINES - 1)),
        final + MAX_LENGTH
      )
    } else windows.push(0, text.length)

    // Folded gaps are never sent. Publish all hint windows together.
    for (let i = 0; i < windows.length; i += 2) {
      const from = windows[i]!,
        to = windows[i + 1]!
      const call = (this.call = this.request(text, from, to))
      const answer = await call.orUndefined()
      if (this.call !== call || file.document.version !== version) return
      this.call = undefined
      if (answer === undefined) {
        if (!this.failed) this.schedule(this.delay)
        this.failed = true
        return
      }
      const isCut = this.show(text, answer, from, to, i === 0, i + 2 === windows.length)
      if (isCut && view) ({ from: this.from, to: this.to } = view.visibleRange)
    }
    this.failed = false
  }
}
