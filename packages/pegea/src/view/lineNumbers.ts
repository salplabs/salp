import { part } from './element'
import type { Row } from './row'

/**
 * The line numbers in the DOM. All that follow each other in steps of whole rows are one text, so
 * the page has hardly anything to lay out. Only blocks between the lines start another one.
 */
export class LineNumbers {
  readonly #container = part('line-numbers')
  readonly #texts: HTMLElement[] = []
  /** Lies above the number in the text, so that moving the caret does not rewrite that. */
  readonly #active = part('line-number-active', this.#container)
  #first?: number
  #last?: number
  #version?: number
  #top?: number
  #activeLine?: number
  #activeTop?: number

  constructor(private readonly gutter: HTMLElement) {}

  clear(): void {
    this.#container.remove()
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
    const container = this.#container
    while (first <= last && rows[first]!.segment) first++
    if (first > last) return this.clear()
    if (!container.parentNode) this.gutter.append(container)
    const { line, top } = rows[first]!
    const lastLine = rows[last]!.line
    if (top !== this.#top) container.style.top = `${(this.#top = top)}px`
    const number = active ? active.line + 1 : 0
    if (number !== this.#activeLine) {
      this.#activeLine = number
      this.#active.textContent = number ? String(number) : ''
    }
    if (active && active.top - top !== this.#activeTop)
      this.#active.style.top = `${(this.#activeTop = active.top - top)}px`
    if (line === this.#first && lastLine === this.#last && version === this.#version) return
    this.#first = line
    this.#last = lastLine
    this.#version = version
    const texts = this.#texts
    let count = 0
    while (first <= last) {
      const rowTop = rows[first]!.top
      let text = String(rows[first]!.line + 1)
      let shown = 0
      for (first++; first <= last; first++) {
        const row = rows[first]!
        if (row.segment) continue
        const next = (row.top - rowTop) / lineHeight
        if (next % 1) break
        for (; shown < next; shown++) text += '\n'
        text += row.line + 1
      }
      const element = (texts[count] ??= container.appendChild(document.createElement('div')))
      element.textContent = text
      element.style.top = `${rowTop - top}px`
      count++
    }
    while (texts.length > count) texts.pop()!.remove()
  }
}
