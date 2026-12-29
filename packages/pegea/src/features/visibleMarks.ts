import { MarkBuffer, MarkSet } from '../marks/markSet'
import type { EditorView } from '../view/editorView'

export const viewportOnly = new WeakSet<MarkSet>()
const found = new MarkBuffer()

/**
 * Marks that are only found where the user looks. They cover the screens above and below as well,
 * so scrolling rarely has to find more.
 */
export class VisibleMarks {
  readonly marks = new MarkSet()
  private from = 0
  private to = -1
  private readonly cleanups: (() => void)[]

  /** `find` adds all marks in part of the text. */
  constructor(
    private readonly view: EditorView,
    private readonly find: (from: number, to: number, found: MarkBuffer) => void
  ) {
    viewportOnly.add(this.marks)
    this.cleanups = [view.showMarks(this.marks), view.onRendered(() => this.cover(false))]
  }

  /** Finds the marks again, in time for the next frame. */
  refresh(): void {
    this.cover(true)
  }

  dispose(): void {
    for (const cleanup of this.cleanups) cleanup()
  }

  private cover(isOutdated: boolean): void {
    const { text } = this.view.model
    // Before the frame that shows an edit, the visible range is still that of the old text.
    const { from, to } = this.view.visibleRange
    if (!isOutdated && from >= this.from && to <= this.to) return
    const margin = Math.max(1024, to - from)
    this.from = Math.max(0, Math.min(from, text.length) - margin)
    this.to = Math.min(text.length, to + margin)
    // Reaching the end means that there is no more to cover.
    if (to >= text.length) this.to = Infinity
    found.clear()
    this.find(this.from, Math.min(this.to, text.length), found)
    if (!found.length && !this.marks.length) return
    this.marks.set(found.from, found.to, found.value, found.length)
  }
}
