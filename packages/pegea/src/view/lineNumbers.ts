import type { Row } from './row'

/**
 * The line numbers in the DOM. All that follow each other in steps of whole rows are one text, so
 * the page has hardly anything to lay out. Only blocks between the lines start another one.
 */
export class LineNumbers {
  private readonly container = document.createElement('div')
  private readonly texts: HTMLElement[] = []
  /** Lies above the number in the text, so that moving the caret does not rewrite that. */
  private readonly active = document.createElement('div')
  private first = -1
  private last = -1
  private version = -1
  private top = NaN
  private activeLine = -1
  private activeTop = NaN

  constructor(private readonly gutter: HTMLElement) {
    this.container.className = 'salp-code-line-numbers'
    this.active.className = 'salp-code-line-number-active'
    this.container.append(this.active)
  }

  clear(): void {
    this.container.remove()
  }

  /**
   * Shows the lines of some rows and which one is `active`. The `version` of the layout tells
   * whether the same lines are still in the same places.
   */
  update(
    rows: readonly Row[],
    first: number,
    last: number,
    lineHeight: number,
    version: number,
    active: Row | undefined
  ): void {
    const { container } = this
    if (!container.parentNode) this.gutter.append(container)
    while (first < last && rows[first]!.segment) first++
    if (first > last) return
    const { line, top } = rows[first]!
    const lastLine = rows[last]!.line
    if (top !== this.top) container.style.top = `${(this.top = top)}px`
    if (line !== this.first || lastLine !== this.last || version !== this.version) {
      this.first = line
      this.last = lastLine
      this.version = version
      this.write(rows, first, last, lineHeight)
    }
    const activeLine = active ? active.line : -1
    const activeTop = active ? active.top - top : 0
    if (activeLine === this.activeLine && activeTop === this.activeTop) return
    this.activeLine = activeLine
    this.activeTop = activeTop
    this.active.textContent = active ? String(activeLine + 1) : ''
    this.active.style.top = `${activeTop}px`
  }

  private write(rows: readonly Row[], first: number, last: number, lineHeight: number): void {
    const { container, texts } = this
    let count = 0
    while (first <= last) {
      const { top, line } = rows[first]!
      let text = String(line + 1)
      let shown = 0
      for (first++; first <= last; first++) {
        const row = rows[first]!
        if (row.segment) continue
        const next = (row.top - top) / lineHeight
        if (next % 1) break
        for (; shown < next; shown++) text += '\n'
        text += row.line + 1
      }
      const element = (texts[count] ??= container.appendChild(document.createElement('div')))
      element.textContent = text
      element.style.top = `${top - this.top}px`
      count++
    }
    while (texts.length > count) texts.pop()!.remove()
  }
}
