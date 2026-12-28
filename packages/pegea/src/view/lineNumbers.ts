import type { Row } from './row'

/**
 * The line numbers in the page. They follow each other without being placed one by one, so
 * scrolling moves their container and takes the numbers that left the screen to the other end.
 */
export class LineNumbers {
  private readonly container = document.createElement('div')
  /** For each number its element, line and free space above it. */
  private readonly elements: HTMLElement[] = []
  private readonly lines: number[] = []
  private readonly gaps: number[] = []
  private top = NaN
  private active: HTMLElement | undefined

  constructor(private readonly gutter: HTMLElement) {
    this.container.className = 'salp-code-line-numbers'
  }

  clear(): void {
    this.container.remove()
  }

  /** Shows the lines of some rows. */
  update(
    rows: readonly Row[],
    first: number,
    last: number,
    lineHeight: number,
    activeLine: number
  ): void {
    const { container, elements, lines, gaps } = this
    if (!container.parentNode) this.gutter.append(container)
    while (first <= last && rows[first]!.segment) first++
    if (first <= last) this.rotate(rows[first]!.line)
    let count = 0
    let bottom = rows[first]?.top ?? 0
    let active: HTMLElement | undefined
    if (bottom !== this.top) container.style.top = `${(this.top = bottom)}px`
    for (let index = first; index <= last; index++) {
      const { line, segment, top } = rows[index]!
      if (segment) continue
      const element = (elements[count] ??= container.appendChild(document.createElement('div')))
      if (lines[count] !== line) element.textContent = String((lines[count] = line) + 1)
      const gap = top - bottom
      if (gap !== (gaps[count] ?? 0)) element.style.marginTop = `${gap}px`
      gaps[count++] = gap
      bottom = top + lineHeight
      if (line === activeLine) active = element
    }
    for (let index = count; index < elements.length; index++) elements[index]!.remove()
    elements.length = lines.length = gaps.length = count
    if (active === this.active) return
    this.active?.classList.remove('salp-code-line-number-active')
    active?.classList.add('salp-code-line-number-active')
    this.active = active
  }

  /** Takes numbers to the other end, so that those that stay on the screen keep their elements. */
  private rotate(first: number): void {
    const { container, elements, lines, gaps } = this
    const known = lines.indexOf(first)
    for (let index = 0; index < known; index++) {
      container.append(elements[0]!)
      elements.push(elements.shift()!)
      lines.push(lines.shift()!)
      gaps.push(gaps.shift()!)
    }
    const above = lines[0]! - first
    // Where lines are hidden, too many move, which is no harm.
    if (above < lines.length)
      for (let index = 0; index < above; index++) {
        container.prepend(elements.at(-1)!)
        elements.unshift(elements.pop()!)
        gaps.unshift(gaps.pop()!)
        lines.pop()
        lines.unshift(-1)
      }
  }
}
