import { LineReader, linePrefix } from '../text/indent'
import { part } from '../view/element'
import type { Text } from '../text/text'
import { singleSelection } from '../model/selection'
import type { EditorView, EditorViewOptions } from '../view/editorView'
import { installStyle } from '../view/style'
import { renderLine } from '../features/staticCode'

/** Shorter blocks fit on the screen, and would only make a line flash in and out. */
const FEWEST_LINES = 6
/** At most this part of the editor is covered. */
const LARGEST_SHARE = 1 / 4
const LONGEST_LINE = 1000
/** Without brackets, blocks that start farther away are not found. */
const FARTHEST = 2000
/** Deeper blocks than this are not looked at. */
const DEEPEST = 100
/** Lines that are searched for the ends of blocks beyond those that matter, for the lines below. */
const LINES_AHEAD = 64
/** Lines with nothing but brackets and separators do not say what they start. */
const SAYS_NOTHING = /^[\s{}[\](),:;]*$/

const CSS_TEXT = `
.salp-code-sticky{
  position:sticky;left:0;top:0;z-index:3;overflow:hidden;background:var(--salp-code-background);cursor:pointer;user-select:none;-webkit-user-select:none
}
.salp-code-sticky[style*="height: 0px"]{visibility:hidden}
.salp-code-sticky::after{content:'';position:absolute;inset:auto 0 0;z-index:99;border-bottom:1px solid var(--salp-code-guide)}
.salp-code-sticky-row{position:absolute;left:0;right:0;top:0;height:1lh;background:inherit;overflow:hidden}
.salp-code-sticky-row:hover{background-image:linear-gradient(var(--salp-code-active-line) 0 0)}
.salp-code-sticky-code{position:absolute;white-space:pre}
.salp-code-sticky-number{
  position:absolute;left:0;top:0;box-sizing:border-box;padding-right:16px;text-align:right;color:var(--salp-code-gutter);background:var(--salp-code-background)
}
`

interface StickyRow {
  readonly element: HTMLElement
  readonly number: HTMLElement
  readonly code: HTMLElement
  line: number
  text: string
  state: number
  depth: number
}

/**
 * Keeps the first lines of the blocks that the top of the screen is in. Each row depends only on
 * those above it, so scrolling never adds one just to take it back. A scroll only moves them, and
 * they are written again when others take their place.
 */
export class StickyLines {
  private readonly element = part('sticky')
  readonly #rows: StickyRow[] = []
  #hasColors = false
  /** The first and last lines of the blocks around a line that start above it, from the inside out. */
  readonly #headers = new Int32Array(DEEPEST)
  readonly #ends = new Int32Array(DEEPEST)
  /** The line that these are around. */
  #line = 0
  private text: Text | undefined
  private top = -1
  #layoutVersion = -1
  #options: EditorViewOptions | undefined
  #left = -1
  #width = -1
  #gutterWidth = -1
  #shownHeight = 0
  readonly #unsubscribe: () => void

  constructor(
    private readonly view: EditorView,
    private mostLines = 3
  ) {
    installStyle(CSS_TEXT)
    this.element.setAttribute('aria-hidden', 'true')
    this.element.addEventListener('mousedown', this.#clicked)
    view.canvas.prepend(this.element)
    this.#unsubscribe = view.onRendered(this.#update)
    this.#update()
  }

  setMostLines(mostLines: number): void {
    this.mostLines = mostLines
    this.top = -1
    this.#update()
  }

  dispose(): void {
    this.#unsubscribe()
    this.element.remove()
    this.view.stickyHeight = 0
  }

  readonly #update = (): void => {
    const { view } = this
    const { text } = view.model
    const {
      layout,
      lineHeight,
      height,
      width,
      gutterWidth,
      scrollLeft: left,
      scrollTop: top
    } = view
    const isSameText = text === this.text
    if (
      isSameText &&
      top === this.top &&
      left === this.#left &&
      width === this.#width &&
      gutterWidth === this.#gutterWidth &&
      layout.version === this.#layoutVersion &&
      view.colorsBrackets === this.#hasColors
    )
      return
    const hasMoved =
      left !== this.#left ||
      width !== this.#width ||
      gutterWidth !== this.#gutterWidth ||
      layout.version !== this.#layoutVersion ||
      view.options !== this.#options
    const isRecolored = view.colorsBrackets !== this.#hasColors
    this.#hasColors = view.colorsBrackets
    this.#options = view.options
    this.text = text
    this.top = top
    this.#left = left
    this.#width = width
    this.#gutterWidth = gutterWidth
    this.#layoutVersion = layout.version

    const most = Math.min(this.mostLines, Math.floor((height * LARGEST_SHARE) / lineHeight))
    let count = 0
    let push = 0
    let outermost = -1
    while (top > 0 && count < most && !push) {
      // A row shows the block that the line right below it is in.
      const place = top + count * lineHeight
      const line = layout.lineAt(place)
      // The blocks around a line above are around this one too, up to those that end in between.
      if (outermost < count || this.#ends[outermost - count]! < line) {
        // Then only one that starts in between can be here.
        if (count && view.lineAround(line) < this.#line) break
        this.#line = line
        outermost = this.#findBlocks(line) - 1
        if (outermost < count) break
      }
      let isInside = true
      for (let index = 0; index < count && isInside; index++)
        isInside = this.#headers[outermost - index] === this.#rows[index]!.line
      if (!isInside) break
      const end = layout.topOf(this.#ends[outermost - count]!)
      if (end <= place) break
      this.#write(count, this.#headers[outermost - count]!, isSameText && !isRecolored)
      push = Math.max(0, place + lineHeight - end)
      count++
    }
    this.#place(count, push, hasMoved)
  }

  /** Returns how many there are. */
  #findBlocks(line: number): number {
    const { view } = this
    const { text, language } = view.model
    const headers = this.#headers
    const ends = this.#ends
    let count = 0
    const add = (header: number, end: number) => {
      if (header >= line || end < line || end - header + 1 < FEWEST_LINES) return
      if (count && headers[count - 1] === header) count--
      const content = linePrefix(text, header, LONGEST_LINE)
      if (SAYS_NOTHING.test(content)) return
      headers[count] = header
      ends[count++] = end
    }
    // Where a block ends only matters close to its header. Looking for the end of the outermost one
    // would read the whole text.
    const nearest = view.layout.moveBy(line, this.mostLines + FEWEST_LINES)
    if (!language.findBrackets) {
      const reader = new LineReader(text)
      let found = 0
      // An empty line is in the same blocks as the next one that says something.
      let header = line
      while (header < nearest && reader.indentOf(header) < 0) header++
      for (; found < DEEPEST; found++) {
        header = reader.around(header, FARTHEST)
        if (header < 0) break
        headers[found] = header
        ends[found] = reader.indentOf(header)
      }
      // A line ends all blocks that are indented as much, starting with the innermost.
      const { lines } = text
      const limit = Math.min(lines, nearest + LINES_AHEAD)
      let last = line
      let ended = 0
      for (let next = line + 1; next < limit && ended < found; next++) {
        const indent = reader.indentOf(next)
        if (indent < 0) continue
        while (ended < found && indent <= ends[ended]!) add(headers[ended++]!, last + 1)
        last = next
      }
      while (ended < found) add(headers[ended++]!, limit < lines ? lines : last + 1)
    } else {
      const from = text.lineStart(line)
      if (!view.knowsBrackets(from)) {
        // Looks again in the next frame.
        this.text = undefined
        return 0
      }
      const openers: number[] = []
      const closers: number[] = []
      text.openerBefore(from, openers)
      text.closerAfter(from, text.lineEnd(nearest + LINES_AHEAD), closers)
      for (let index = 0; index < openers.length && count < DEEPEST; index++) {
        const closer = closers[index]
        add(
          this.#headerOf(openers[index]!),
          closer === undefined ? text.lines : text.lineAt(closer)
        )
      }
    }
    return count
  }

  /** The line that a bracket belongs to: behind parameters on lines of their own, their first. */
  #headerOf(opener: number): number {
    const { text } = this.view.model
    const line = text.lineAt(opener)
    const from = text.lineStart(line)
    const before = text.slice(from, Math.min(opener, from + LONGEST_LINE))
    const indent = before.search(/\S/)
    if (indent < 0 || before[indent] !== ')') return line
    const start = text.openerBefore(from + indent)
    return start < 0 ? line : text.lineAt(start)
  }

  #write(index: number, line: number, isSameText: boolean): void {
    const { view } = this
    const row = (this.#rows[index] ??= this.#createRow())
    if (row.line === line && isSameText) return
    const { text, language } = view.model
    const from = text.lineStart(line)
    const content = linePrefix(text, line, LONGEST_LINE, from)
    const state = text.stateAt(from)
    const depth = view.colorsBrackets ? text.depthAt(from) : -1
    if (row.line !== line) row.number.textContent = String(line + 1)
    row.line = line
    if (content === row.text && state === row.state && depth === row.depth) return
    row.text = content
    row.state = state
    row.depth = depth
    row.code.textContent = ''
    renderLine(row.code, content, language, state, depth < 0 ? undefined : depth)
  }

  #createRow(): StickyRow {
    const element = part('sticky-row')
    const number = part('sticky-number')
    const code = part('sticky-code')
    element.append(code, number)
    return { element, number, code, line: -1, text: '', state: -1, depth: 0 }
  }

  /** The last row is pushed up by the end of its block. */
  #place(count: number, push: number, hasMoved: boolean): void {
    const { view, element } = this
    const { lineHeight } = view
    const height = count * lineHeight - push
    view.stickyHeight = height
    // Scrolling mostly leaves everything where it is.
    if (height === this.#shownHeight && (!height || !hasMoved)) return
    const { width, gutterWidth, scrollLeft: left } = view
    const showsNumbers = view.options.lineNumbers !== false
    this.#shownHeight = height
    element.style.width = `${width}px`
    element.style.height = `${height}px`
    element.style.marginBottom = `${-height}px`
    while (element.childElementCount > count) element.lastElementChild!.remove()
    for (let index = 0; index < count; index++) {
      const row = this.#rows[index]!
      if (!row.element.parentNode) element.append(row.element)
      const top = index * lineHeight - (index === count - 1 ? push : 0)
      row.element.style.transform = `translateY(${top}px)`
      row.element.style.zIndex = String(count - index)
      row.code.style.transform = `translateX(${gutterWidth - left}px)`
      row.number.style.width = `${gutterWidth}px`
      row.number.hidden = !showsNumbers
    }
  }

  readonly #clicked = (event: MouseEvent): void => {
    const row = this.#rows.find(({ element }) => element.contains(event.target as Node))
    if (!row || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const { model } = this.view
    this.view.focus()
    const indent = Math.max(0, row.text.search(/\S/))
    model.select(singleSelection(model.text.lineStart(row.line) + indent))
    this.view.scrollToLine(row.line)
  }
}

export const stickyLines = (count: number) => (view: EditorView) => {
  const sticky = new StickyLines(view, count)
  return () => sticky.dispose()
}
