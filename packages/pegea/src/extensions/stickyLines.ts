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

/** The blocks around a line that start above it, from the outside in. */
interface Blocks {
  line: number
  count: number
  /** The bracket that the innermost one starts with, in a text. */
  opener: number
  text: Text | undefined
  /** Blocks whose end is not known go on at least until this line. */
  soughtTo: number
  readonly headers: Int32Array
  readonly ends: Int32Array
}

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
  private readonly element = document.createElement('div')
  private readonly rows: StickyRow[] = []
  private hasColors = false
  /** The blocks around the last lines that were at the top, because scrolling asks for them again. */
  private readonly known: Blocks[] = Array.from({ length: 8 }, () => ({
    line: -1,
    count: 0,
    opener: -1,
    text: undefined,
    soughtTo: 0,
    headers: new Int32Array(DEEPEST),
    ends: new Int32Array(DEEPEST)
  }))
  private text: Text | undefined
  private structure = -1
  private top = -1
  private layoutVersion = -1
  private options: EditorViewOptions | undefined
  private left = -1
  private width = -1
  private gutterWidth = -1
  private shownHeight = 0
  private readonly unsubscribe: () => void

  constructor(
    private readonly view: EditorView,
    private mostLines = 3
  ) {
    installStyle(CSS_TEXT)
    this.element.className = 'salp-code-sticky'
    this.element.setAttribute('aria-hidden', 'true')
    this.element.addEventListener('mousedown', this.clicked)
    view.canvas.prepend(this.element)
    this.unsubscribe = view.onRendered(this.update)
    this.update()
  }

  setMostLines(mostLines: number): void {
    this.mostLines = mostLines
    this.top = -1
    this.update()
  }

  dispose(): void {
    this.unsubscribe()
    this.element.remove()
    this.view.stickyHeight = 0
  }

  private readonly update = (): void => {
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
      left === this.left &&
      width === this.width &&
      gutterWidth === this.gutterWidth &&
      layout.version === this.layoutVersion &&
      view.colorsBrackets === this.hasColors
    )
      return
    const isRefolded = layout.isFolded && layout.version !== this.layoutVersion
    if (view.structure !== this.structure || isRefolded) {
      this.structure = view.structure
      this.indentedEnds.clear()
      for (const blocks of this.known) blocks.line = -1
    }
    const hasMoved =
      left !== this.left ||
      width !== this.width ||
      gutterWidth !== this.gutterWidth ||
      layout.version !== this.layoutVersion ||
      view.options !== this.options
    const isRecolored = view.colorsBrackets !== this.hasColors
    this.hasColors = view.colorsBrackets
    this.options = view.options
    this.text = text
    this.top = top
    this.left = left
    this.width = width
    this.gutterWidth = gutterWidth
    this.layoutVersion = layout.version

    const most = Math.min(this.mostLines, Math.floor((height * LARGEST_SHARE) / lineHeight))
    let count = 0
    let push = 0
    while (top > 0 && count < most && !push) {
      // A row shows the block that the line right below it is in.
      const place = top + count * lineHeight
      const blocks = this.blocksAt(layout.lineAt(place))
      if (blocks.count <= count) break
      let isInside = true
      for (let index = 0; index < count && isInside; index++)
        isInside = blocks.headers[index] === this.rows[index]!.line
      if (!isInside) break
      const end = layout.topOf(blocks.ends[count]!)
      if (end <= place) break
      this.write(count++, blocks.headers[count - 1]!, isSameText && !isRecolored)
      push = Math.max(0, place + lineHeight - end)
    }
    this.place(count, push, hasMoved)
  }

  private blocksAt(line: number): Blocks {
    const blocks = this.known[line & 7]!
    if (blocks.line === line) return blocks
    const { view } = this
    const { text, language } = view.model
    const { headers, ends } = blocks
    blocks.line = line
    let count = 0
    const add = (header: number, end: number) => {
      if (header >= line || end < line || end - header + 1 < FEWEST_LINES) return
      if (count && headers[count - 1] === header) count--
      const start = text.lineStart(header)
      const content = text.slice(start, Math.min(text.lineEnd(header), start + LONGEST_LINE))
      if (SAYS_NOTHING.test(content)) return
      headers[count] = header
      ends[count++] = end
    }
    if (!language.findBrackets) {
      for (
        let header = view.lineAround(line, FARTHEST);
        header >= 0 && count < DEEPEST;
        header = view.lineAround(header, FARTHEST)
      )
        add(header, this.endOf(header))
    } else {
      let from = text.lineStart(line)
      let opener = text.openerBefore(from)
      // Where a block ends only matters close to its header. Looking for the end of the outermost
      // one would read the whole text.
      const nearest = view.layout.moveBy(line, this.mostLines + FEWEST_LINES)
      blocks.opener = opener
      blocks.text = text
      // Most neighbours are in the same blocks, which scrolling line by line makes use of.
      for (let side = -1; side < 2; side += 2) {
        const near = this.known[(line + side) & 7]!
        if (
          near.line !== line + side ||
          near.opener !== opener ||
          near.text !== text ||
          near.soughtTo < nearest
        )
          continue
        headers.set(near.headers)
        ends.set(near.ends)
        blocks.soughtTo = near.soughtTo
        blocks.count = near.count
        return blocks
      }
      const last = (blocks.soughtTo = nearest + LINES_AHEAD)
      const to = last < text.lines ? text.lineEnd(last) : text.length
      while (opener >= 0 && count < DEEPEST) {
        const closer = from < 0 ? -1 : text.closerAfter(from, to)
        add(this.headerOf(opener), closer < 0 ? text.lines : text.lineAt(closer))
        opener = text.openerBefore(opener)
        from = closer < 0 ? -1 : closer + 1
      }
    }
    // They were found from the inside out.
    headers.subarray(0, count).reverse()
    ends.subarray(0, count).reverse()
    blocks.count = count
    return blocks
  }

  /** Without brackets, the end has to be looked for line by line. */
  private endOf(header: number): number {
    let end = this.indentedEnds.get(header)
    if (end === undefined) {
      end = header + this.view.foldableBelow(header, FARTHEST) + 1
      this.indentedEnds.set(header, end)
    }
    return end
  }
  private readonly indentedEnds = new Map<number, number>()

  /** The line that a bracket belongs to: behind parameters on lines of their own, their first. */
  private headerOf(opener: number): number {
    const { text } = this.view.model
    const line = text.lineAt(opener)
    const from = text.lineStart(line)
    const before = text.slice(from, Math.min(opener, from + LONGEST_LINE))
    const indent = before.search(/\S/)
    if (indent < 0 || before[indent] !== ')') return line
    const start = text.openerBefore(from + indent)
    return start < 0 ? line : text.lineAt(start)
  }

  private write(index: number, line: number, isSameText: boolean): void {
    const { view } = this
    const row = (this.rows[index] ??= this.createRow())
    if (row.line === line && isSameText) return
    const { text, language } = view.model
    const from = text.lineStart(line)
    const content = text.slice(from, Math.min(text.lineEnd(line), from + LONGEST_LINE))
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

  private createRow(): StickyRow {
    const element = document.createElement('div')
    element.className = 'salp-code-sticky-row'
    const number = document.createElement('div')
    number.className = 'salp-code-sticky-number'
    const code = document.createElement('div')
    code.className = 'salp-code-sticky-code'
    element.append(code, number)
    return { element, number, code, line: -1, text: '', state: -1, depth: 0 }
  }

  /** The last row is pushed up by the end of its block. */
  private place(count: number, push: number, hasMoved: boolean): void {
    const { view, element } = this
    const { lineHeight } = view
    const height = count * lineHeight - push
    view.stickyHeight = height
    // Scrolling mostly leaves everything where it is.
    if (height === this.shownHeight && (!height || !hasMoved)) return
    const { width, gutterWidth, scrollLeft: left } = view
    const showsNumbers = view.options.lineNumbers !== false
    this.shownHeight = height
    element.style.width = `${width}px`
    element.style.height = `${height}px`
    element.style.marginBottom = `${-height}px`
    while (element.childElementCount > count) element.lastElementChild!.remove()
    for (let index = 0; index < count; index++) {
      const row = this.rows[index]!
      if (!row.element.parentNode) element.append(row.element)
      const top = index * lineHeight - (index === count - 1 ? push : 0)
      row.element.style.transform = `translateY(${top}px)`
      row.element.style.zIndex = String(count - index)
      row.code.style.transform = `translateX(${gutterWidth - left}px)`
      row.number.style.width = `${gutterWidth}px`
      row.number.hidden = !showsNumbers
    }
  }

  private readonly clicked = (event: MouseEvent): void => {
    const row = this.rows.find(({ element }) => element.contains(event.target as Node))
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
