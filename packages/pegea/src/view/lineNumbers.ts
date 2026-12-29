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
  /** For each number its line and its place below the first one. */
  private readonly shown: number[] = []
  private top = NaN
  private activeLine = -1
  private activeTop = NaN

  constructor(private readonly gutter: HTMLElement) {
    this.container.className = 'salp-code-line-numbers'
    this.active.className = 'salp-code-line-number-active'
  }

  clear(): void {
    this.container.remove()
  }

  /** Shows the lines of some rows in a gutter that starts at `gutterTop`. */
  update(
    rows: readonly Row[],
    first: number,
    last: number,
    lineHeight: number,
    activeLine: number,
    gutterTop: number
  ): void {
    const { container, active, shown } = this
    if (!container.parentNode) this.gutter.append(container)
    while (first <= last && rows[first]!.segment) first++
    const start = first <= last ? rows[first]!.top : 0
    const containerTop = start - gutterTop
    if (containerTop !== this.top) container.style.top = `${(this.top = containerTop)}px`
    let count = 0
    let isSame = true
    let activeTop = -1
    for (let index = first; index <= last; index++) {
      const { line, segment, top } = rows[index]!
      if (segment) continue
      const place = top - start
      if (line === activeLine) activeTop = place
      if (shown[count] !== line || shown[count + 1] !== place) isSame = false
      shown[count++] = line
      shown[count++] = place
    }
    if (!isSame || count !== shown.length) {
      shown.length = count
      this.write(lineHeight)
    }
    if (activeTop < 0) return active.remove()
    if (activeLine !== this.activeLine)
      active.textContent = String((this.activeLine = activeLine) + 1)
    if (activeTop !== this.activeTop) active.style.top = `${(this.activeTop = activeTop)}px`
    if (!active.parentNode) container.append(active)
  }

  private write(lineHeight: number): void {
    const { shown, texts } = this
    let count = 0
    for (let index = 0; index < shown.length;) {
      const start = shown[index + 1]!
      let text = String(shown[index]! + 1)
      let rows = 0
      for (index += 2; index < shown.length; index += 2) {
        const next = (shown[index + 1]! - start) / lineHeight
        if (next <= rows || next % 1) break
        for (; rows < next; rows++) text += '\n'
        text += shown[index]! + 1
      }
      const element = (texts[count++] ??= document.createElement('div'))
      element.textContent = text
      element.style.top = `${start}px`
      if (!element.parentNode) this.container.append(element)
    }
    while (texts.length > count) texts.pop()!.remove()
  }
}
