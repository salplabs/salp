import { characterAt, columnAt, offsetAt } from '../model/commands'
import type { EditorModel, Update } from '../model/editorModel'
import { PLAIN, runEnd } from '../language/tokens'
import { isCaret, mainRange, rangeFrom, rangeTo } from '../model/selection'
import { attachInput, type InputHandler } from './input'
import { createPainter, SurfacePainter, type Painter, type PaintMode } from './painter'
import { LONGEST_WHOLE_LINE, Rows, type Row, type RowWindow } from './rows'
import { ScrollAxis } from './scrollAxis'
import { installStyle } from './style'
import { ACTIVE_LINE, BACKGROUND, CARET, GUTTER_TEXT, SELECTION, type Surface } from './surface'

/** Extra rows ahead of and behind the scroll direction, for scrolling the page thread can't match. */
const ROWS_AHEAD = 24
const ROWS_BEHIND = 6
const GUTTER_PADDING = 32
/** The gutter has room for this many digits, so lines rarely shift. Phones have less to spare. */
const DIGITS = 5
const DIGITS_ON_TOUCH = 3
/** Free space after the longest line, and around the caret when scrolling to it. */
const COLUMN_MARGIN = 4
/** The canvas grows in steps, so typing at the end of the longest line does not resize it. */
const COLUMN_STEP = 32
const CARET_WIDTH = 2
const CARET_BLINK_MS = 550

export interface EditorViewOptions {
  readonly tabSize?: number
  /** What Tab inserts. */
  readonly indentUnit?: string
  readonly label?: string
  /** For comparing renderers; by default the fastest one the browser supports. */
  readonly paint?: PaintMode
  /** Draws the editor instead of the page. The view disposes of it. Not used on touch devices. */
  readonly surface?: Surface
  /** Called with the time spent rendering, in milliseconds. */
  onRender?(duration: number): void
}

const element = (className: string, parent: HTMLElement): HTMLElement => {
  const created = document.createElement('div')
  created.className = className
  parent.append(created)
  return created
}

/** Shows an {@link EditorModel}. Its work depends on the visible lines, never on the document's. */
export class EditorView {
  readonly dom = document.createElement('div')
  readonly canvas: HTMLElement
  readonly content: HTMLElement
  readonly tabSize: number
  readonly indentUnit: string
  /** Touch devices select text and draw the caret themselves. */
  readonly nativeSelection = matchMedia('(pointer: coarse)').matches

  private readonly gutter: HTMLElement
  private readonly selectionLayer: HTMLElement
  private readonly caretLayer: HTMLElement
  private readonly rows: Rows
  private readonly painter: Painter
  private readonly input: InputHandler
  private readonly vertical = new ScrollAxis()
  private readonly horizontal = new ScrollAxis()
  /**
   * Line numbers, each at the index `line % length`. While scrolling, a line that appears takes
   * over the element of one that left, and all others stay as they are.
   */
  private numbers: HTMLElement[] = []
  private numberLines = new Int32Array(0)
  private numberTops = new Float64Array(0)
  private readonly resizeObserver = new ResizeObserver(() => this.measure())
  private readonly unsubscribe: () => void
  private readonly colorScheme = matchMedia('(prefers-color-scheme: dark)')
  private readonly schemeChanged = () => this.measure()

  charWidth = 8
  lineHeight = 20
  width = 0
  height = 0
  private gutterWidth = 0
  private digits = this.nativeSelection ? DIGITS_ON_TOUCH : DIGITS
  private scrollDirection: -1 | 1 = 1
  private activeLine = -1
  private canvasWidth = 0
  private canvasHeight = 0
  private lineCount = 0
  private readonly shapes: Boxes
  private readonly carets: Boxes
  private readonly surface: Surface | undefined
  private blinkTimer = 0
  private isCaretShown = true
  private readonly window: RowWindow = {
    firstLine: 0,
    lastLine: 0,
    firstPinned: -1,
    lastPinned: -1,
    firstColumn: 0,
    lastColumn: 0
  }
  private frame = 0
  private textChanged = true
  private revealCaret = false
  private caretMoved = true

  constructor(
    parent: HTMLElement,
    readonly model: EditorModel,
    private readonly options: EditorViewOptions = {}
  ) {
    this.tabSize = options.tabSize ?? 4
    this.indentUnit = options.indentUnit ?? '  '
    installStyle(document)
    this.dom.className = `salp-code${this.nativeSelection ? ' salp-code-native' : ''}`
    this.dom.style.tabSize = String(this.tabSize)
    this.canvas = element('salp-code-canvas', this.dom)
    this.selectionLayer = element('salp-code-layer', this.canvas)
    this.gutter = element('salp-code-gutter', this.canvas)
    this.gutter.setAttribute('aria-hidden', 'true')
    this.content = element('salp-code-content', this.canvas)
    this.caretLayer = element('salp-code-layer', this.canvas)
    // Touch devices select text in the page, so it has to be there.
    if (this.nativeSelection) options.surface?.dispose()
    else this.surface = options.surface
    if (this.surface) {
      this.dom.classList.add('salp-code-drawn')
      this.canvas.prepend(this.surface.element)
      this.shapes = new BoxList()
      this.carets = new BoxList()
      this.painter = new SurfacePainter()
      this.colorScheme.addEventListener('change', this.schemeChanged)
    } else {
      this.shapes = new Shapes(this.selectionLayer)
      this.carets = new Shapes(this.caretLayer)
      this.painter = createPainter(options.paint)
    }
    this.rows = new Rows(this.content, this.painter, model.language, this.tabSize)
    parent.append(this.dom)
    this.content.setAttribute('aria-label', options.label ?? 'Code editor')
    this.input = attachInput(this)
    this.unsubscribe = model.subscribe(update => this.updated(update))
    this.dom.addEventListener('scroll', this.scrolled, { passive: true })
    this.resizeObserver.observe(this.dom)
    this.measure()
  }

  /** Lines that fit on the screen, less one that stays visible when paging. */
  get pageLines(): number {
    return Math.max(1, Math.floor(this.height / this.lineHeight) - 1)
  }

  focus(): void {
    this.content.focus({ preventScroll: true })
  }

  dispose(): void {
    cancelAnimationFrame(this.frame)
    this.unsubscribe()
    this.resizeObserver.disconnect()
    this.input.dispose()
    this.rows.dispose()
    clearInterval(this.blinkTimer)
    this.colorScheme.removeEventListener('change', this.schemeChanged)
    this.surface?.dispose()
    this.dom.remove()
  }

  /** Reads the font and viewport size again, for example after the font or, with a surface, the colors changed. */
  measure(): void {
    const probe = element('salp-code-row', this.content)
    probe.style.visibility = 'hidden'
    probe.textContent = '0'.repeat(200)
    const charWidth = probe.getBoundingClientRect().width / 200
    const lineHeight = Math.round(parseFloat(getComputedStyle(this.dom).lineHeight))
    probe.remove()
    if (charWidth) this.charWidth = charWidth
    if (lineHeight) this.lineHeight = lineHeight
    this.width = this.dom.clientWidth
    this.height = this.dom.clientHeight
    // The gutter depends on the font as well.
    this.lineCount = 0
    for (const row of this.rows.all) row.top = row.left = NaN
    this.numberTops.fill(NaN)
    if (!this.surface) return this.requestRender()
    this.surface.configure(this.dom, this)
    // Resizing cleared the surface, so waiting for the next frame would flicker.
    this.render()
  }

  /** Scrolls the main caret into view with the next frame. */
  reveal(): void {
    this.revealCaret = true
    this.requestRender()
  }

  /** Brings the page up to date now instead of with the next frame. */
  flush(): void {
    if (this.frame) this.render()
  }

  requestRender(): void {
    this.frame ||= requestAnimationFrame(this.render)
  }

  /** The document position closest to a point on the screen. */
  positionAt(clientX: number, clientY: number): number {
    this.flush()
    const box = this.dom.getBoundingClientRect()
    const { text } = this.model
    const line = Math.floor((clientY - box.top + this.vertical.offset) / this.lineHeight)
    if (line < 0) return 0
    if (line >= text.lines) return text.length
    const { from, to } = text.line(line)
    const row = this.rows.get(line)
    const x = clientX - box.left - this.gutterWidth + this.horizontal.offset
    const column = Math.max(0, x / this.charWidth)
    if (!row) return Math.min(to, from + Math.round(column))
    if (row.measurable) {
      const inRow = column - row.start
      const offset = row.hasTabs
        ? offsetAt(row.text, inRow, this.tabSize)
        : Math.max(0, Math.min(row.text.length, Math.round(inRow)))
      return from + row.start + offset
    }
    return from + row.start + this.closestOffset(row, clientX)
  }

  /**
   * The text node that shows a position, or the row's element if the row is empty. Its offset is
   * in {@link domOffset}. In a line that is only partly rendered, this is the closest character.
   */
  domNode(position: number): Node | null {
    const { text } = this.model
    const line = text.lineAt(position)
    const row = this.rows.get(line)
    if (!row) return null
    this.domOffset = 0
    if (!row.text) return row.element
    const offset = position - text.lineStart(line) - row.start
    return this.nodeAt(row, Math.max(0, Math.min(offset, row.text.length)))
  }
  domOffset = 0

  private nodeAt({ nodes, painted }: Row, offset: number): Node | null {
    if (nodes.length === 1) {
      this.domOffset = offset
      return nodes[0]!
    }
    let from = 0
    for (let index = 0; index < painted.length; index++) {
      const to = runEnd(painted.data[index]!)
      if (offset <= to) {
        this.domOffset = offset - from
        return nodes[index]!
      }
      from = to
    }
    return null
  }

  positionFromDom(node: Node, offset: number): number | null {
    const row = this.rows.containing(node)
    if (!row) return null
    const before = document.createRange()
    before.setStart(row.element, 0)
    before.setEnd(node, offset)
    const inRow = Math.min(before.toString().length, row.text.length)
    return this.model.text.lineStart(row.line) + row.start + inRow
  }

  /** The row that the browser is editing by itself, during composition. */
  rowContaining(node: Node | null): Row | undefined {
    return this.rows.containing(node)
  }

  /** Whether a range covers every rendered row, as the browser's own Select All does. */
  coversRendered(from: number, to: number): boolean {
    if (!this.painter.inPage) return false
    const first = this.rows.containing(this.content.firstElementChild)
    const last = this.rows.containing(this.content.lastElementChild)
    const { text } = this.model
    return !!first && !!last && from <= text.lineStart(first.line) && to >= text.line(last.line).to
  }

  /** Writes a row again after the browser may have changed it, or all rows if it is unknown. */
  repairRows(edited?: Row): void {
    const { all } = this.rows
    for (const row of edited ? [edited] : all) this.rows.repair(row)
    if (!this.painter.inPage) {
      if (!edited) this.content.replaceChildren()
    } else if (this.content.childNodes.length !== all.length)
      this.content.replaceChildren(...all.map(row => row.element))
    this.textChanged = true
    this.caretMoved = true
    // Rewriting a row drops the browser's caret. Without putting it back right away, its change
    // event would move the model's caret too.
    this.render()
  }

  private updated(update: Update): void {
    if (update.changes.length) {
      this.rows.apply(update)
      this.textChanged = true
    }
    this.caretMoved = true
    this.requestRender()
  }

  private readonly scrolled = (): void => {
    const top = this.dom.scrollTop
    const left = this.dom.scrollLeft
    const { offset } = this.vertical
    const newTop = this.vertical.scrolled(top)
    const newLeft = this.horizontal.scrolled(left)
    if (newTop !== null) this.dom.scrollTop = newTop
    if (newLeft !== null) this.dom.scrollLeft = newLeft
    if (this.vertical.offset !== offset)
      this.scrollDirection = this.vertical.offset > offset ? 1 : -1
    // Scroll events arrive right before the frame that shows them.
    this.render()
  }

  private updateWindow(): RowWindow {
    const { window, model, scrollDirection } = this
    const { offset } = this.vertical
    const lastLine = model.text.lines - 1
    // A surface only shows what is drawn for the current position, so rows ahead are no use.
    const before = this.surface ? 0 : scrollDirection < 0 ? ROWS_AHEAD : ROWS_BEHIND
    const after = this.surface ? 0 : scrollDirection > 0 ? ROWS_AHEAD : ROWS_BEHIND
    const first = Math.floor(offset / this.lineHeight) - before
    const last = Math.ceil((offset + this.height) / this.lineHeight) + after
    window.firstLine = Math.max(0, Math.min(first, lastLine))
    window.lastLine = Math.max(0, Math.min(last, lastLine))
    window.firstColumn = Math.max(0, this.horizontal.offset / this.charWidth)
    window.lastColumn = (this.horizontal.offset + this.width) / this.charWidth
    window.firstPinned = window.lastPinned = -1
    if (this.input.focused) {
      const main = mainRange(model.selection)
      window.firstPinned = model.text.lineAt(rangeFrom(main))
      window.lastPinned = isCaret(main) ? window.firstPinned : model.text.lineAt(rangeTo(main))
    }
    return window
  }

  private readonly render = (): void => {
    const start = performance.now()
    cancelAnimationFrame(this.frame)
    this.frame = 0
    if (!this.height) return
    if (this.surface && this.surface.scale !== devicePixelRatio) return this.measure()
    const { text } = this.model
    this.resizeCanvas()
    if (this.revealCaret) this.scrollToCaret()
    const window = this.updateWindow()
    const { widestColumn } = this.rows
    // The browser owns the composed row until the composition ends.
    this.rows.composing = this.input.composing
    if (!this.input.composing || this.painter.keepsNodes)
      this.rows.update(text, window, this.textChanged)
    this.textChanged = false
    for (const row of this.rows.all) this.placeRow(row)
    if (this.rows.widestColumn > widestColumn) this.resizeCanvas()
    this.renderSelection(window)
    if (this.surface) this.draw(this.surface, window)
    else this.renderNumbers(window)
    if (this.caretMoved) this.input.syncSelection()
    this.caretMoved = false
    this.options.onRender?.(performance.now() - start)
  }

  private resizeCanvas(): void {
    const { lines } = this.model.text
    if (lines !== this.lineCount || !this.gutterWidth) {
      this.lineCount = lines
      const loaded = length ? Math.min(1, length / this.model.expectedLength) : 1
      // Never shrinks, because deleting and undoing would move the text back and forth.
      this.digits = Math.max(this.digits, Math.floor(Math.log10(lines / loaded)) + 1)
      const gutterWidth = Math.ceil(this.digits * this.charWidth) + GUTTER_PADDING
      if (gutterWidth !== this.gutterWidth) {
        this.gutterWidth = gutterWidth
        const left = `${gutterWidth}px`
        this.gutter.style.width = left
        this.content.style.left = left
        this.caretLayer.style.left = left
        this.selectionLayer.style.left = left
      }
    }
    const columns = Math.ceil(this.rows.widestColumn / COLUMN_STEP) * COLUMN_STEP + COLUMN_MARGIN
    const top = this.vertical.resize(lines * this.lineHeight, this.height)
    const left = this.horizontal.resize(
      Math.ceil(columns * this.charWidth) + this.gutterWidth,
      this.width
    )
    const height = this.vertical.elementSize
    const width = this.horizontal.elementSize
    if (this.canvasHeight !== height) this.canvas.style.height = `${(this.canvasHeight = height)}px`
    if (this.canvasWidth !== width) this.canvas.style.width = `${(this.canvasWidth = width)}px`
    if (top !== null) this.dom.scrollTop = top
    if (left !== null) this.dom.scrollLeft = left
  }

  private scrollToCaret(): void {
    this.revealCaret = false
    const { text, selection } = this.model
    const { head } = mainRange(selection)
    const line = text.lineAt(head)
    const top = line * this.lineHeight
    const { offset } = this.vertical
    const space = this.height - this.lineHeight
    const isFar = top < offset - this.height || top > offset + this.height * 2
    let newOffset = offset
    if (isFar) newOffset = top - space / 2
    else if (top < offset) newOffset = top
    else if (top > offset + space) newOffset = top - space
    const scrollTop = this.vertical.scrollTo(newOffset)
    if (scrollTop !== null) this.dom.scrollTop = scrollTop

    const from = text.lineStart(line)
    const to = text.lineEnd(line)
    const column =
      to - from > LONGEST_WHOLE_LINE
        ? head - from
        : columnAt(text.slice(from, head), head - from, this.tabSize)
    const x = column * this.charWidth
    const margin = COLUMN_MARGIN * this.charWidth
    const visible = this.width - this.gutterWidth
    // The line may be longer than any line rendered so far.
    if (column > this.rows.widestColumn) {
      this.rows.widestColumn = column
      this.resizeCanvas()
    }
    const { offset: leftOffset } = this.horizontal
    let newLeft = leftOffset
    if (x < leftOffset + margin) newLeft = x <= visible - margin ? 0 : x - margin
    else if (x > leftOffset + visible - margin) newLeft = x - visible + margin
    const scrollLeft = this.horizontal.scrollTo(newLeft)
    if (scrollLeft !== null) this.dom.scrollLeft = scrollLeft
  }

  /** A line's place on the canvas. Lines that are far away stay just outside of it. */
  private topOf(line: number): number {
    const top = line * this.lineHeight - this.vertical.base
    return Math.max(-this.lineHeight, Math.min(top, this.vertical.elementSize))
  }

  private placeRow(row: Row): void {
    if (!row.element.parentNode) return
    const top = this.topOf(row.line)
    const left = Math.round((row.start * this.charWidth - this.horizontal.base) * 64) / 64
    if (top !== row.top) row.element.style.top = `${(row.top = top)}px`
    if (left !== row.left) row.element.style.left = `${(row.left = left)}px`
  }

  private renderNumbers({ firstLine, lastLine }: RowWindow): void {
    const count = lastLine - firstLine + 1
    if (count > this.numbers.length) this.growNumbers(count)
    const { numbers, numberLines, numberTops } = this
    const capacity = numbers.length
    const active = this.model.text.lineAt(mainRange(this.model.selection).head)
    for (let slot = 0; slot < capacity; slot++) {
      // The only line from the first visible one on that belongs to this slot.
      const line = firstLine + ((slot - (firstLine % capacity) + capacity) % capacity)
      const top = line <= lastLine ? this.topOf(line) : -this.lineHeight
      if (line <= lastLine && line !== numberLines[slot]) {
        numbers[slot]!.textContent = String(line + 1)
        numbers[slot]!.className = numberClass(line === active)
        numberLines[slot] = line
      }
      if (top !== numberTops[slot]) {
        numbers[slot]!.style.top = `${top}px`
        numberTops[slot] = top
      }
    }
    if (active === this.activeLine) return
    for (const line of [this.activeLine, active]) {
      const slot = line % capacity
      if (line >= 0 && numberLines[slot] === line)
        numbers[slot]!.className = numberClass(line === active)
    }
    this.activeLine = active
  }

  private growNumbers(count: number): void {
    // With room for the rows ahead that a change of the scroll direction adds.
    const capacity = count + ROWS_AHEAD
    this.numbers = Array.from(
      { length: capacity },
      (_, slot) => this.numbers[slot] ?? element('', this.gutter)
    )
    this.numberLines = new Int32Array(capacity).fill(-1)
    this.numberTops = new Float64Array(capacity).fill(NaN)
  }

  private renderSelection({ firstLine, lastLine }: RowWindow): void {
    const { shapes, carets, lineHeight } = this
    const { text, selection } = this.model
    const { ranges } = selection
    const visibleFrom = text.lineStart(firstLine)
    const visibleTo = text.lineEnd(lastLine)
    shapes.start()
    carets.start()
    if (ranges.length === 1 && isCaret(ranges[0]!)) {
      const line = text.lineAt(ranges[0]!.head)
      if (line >= firstLine && line <= lastLine)
        shapes.place(
          ACTIVE_LINE,
          -this.gutterWidth,
          this.topOf(line),
          Math.max(this.canvasWidth, this.width),
          lineHeight
        )
    }
    // Ranges are sorted, so the first visible one can be found without looking at all of them.
    let index = 0
    for (let high = ranges.length; index < high;) {
      const middle = (index + high) >> 1
      if (rangeTo(ranges[middle]!) < visibleFrom) index = middle + 1
      else high = middle
    }
    for (; index < ranges.length; index++) {
      const range = ranges[index]!
      const end = rangeTo(range)
      const from = Math.max(rangeFrom(range), visibleFrom)
      const to = Math.min(end, visibleTo)
      if (rangeFrom(range) > visibleTo) break
      if (from < to) {
        const last = text.lineAt(to)
        for (let line = text.lineAt(from); line <= last; line++) {
          const lineFrom = text.lineStart(line)
          const lineTo = text.lineEnd(line)
          const x1 = this.xOf(line, Math.max(from, lineFrom) - lineFrom)
          let x2 = this.xOf(line, Math.min(to, lineTo) - lineFrom)
          // Shows that the line break is selected too.
          if (end > lineTo) x2 += this.charWidth / 2
          if (x2 > x1) shapes.place(SELECTION, x1, this.topOf(line), x2 - x1, lineHeight)
        }
      }
      const { head } = range
      if (head >= visibleFrom && head <= visibleTo) {
        const line = text.lineAt(head)
        const x = this.xOf(line, head - text.lineStart(line))
        carets.place(CARET, x - 1, this.topOf(line), CARET_WIDTH, lineHeight)
      }
    }
    shapes.finish()
    carets.finish()
    // Restarts the blinking, so a moving caret stays visible.
    if (this.caretMoved) this.caretLayer.classList.toggle('salp-code-blink')
  }

  private draw(surface: Surface, { firstLine, lastLine }: RowWindow): void {
    const { gutterWidth, lineHeight, charWidth, vertical, horizontal } = this
    if (this.caretMoved || !this.input.focused) this.blink()
    // Rows, selections and carets are placed on the scrolled canvas.
    const top = vertical.base - vertical.offset
    const left = gutterWidth + horizontal.base - horizontal.offset
    surface.begin()
    surface.box(BACKGROUND, 0, 0, this.width, this.height)
    ;(this.shapes as BoxList).draw(surface, left, top)
    for (const row of this.rows.all)
      if (row.line >= firstLine && row.line <= lastLine)
        surface.row(
          row,
          gutterWidth + row.start * charWidth - horizontal.offset,
          row.line * lineHeight - vertical.offset
        )
    if (this.input.focused && this.isCaretShown) (this.carets as BoxList).draw(surface, left, top)
    surface.box(BACKGROUND, 0, 0, gutterWidth, this.height)
    const active = this.model.text.lineAt(mainRange(this.model.selection).head)
    for (let line = firstLine; line <= lastLine; line++)
      surface.number(
        line + 1,
        gutterWidth - GUTTER_PADDING / 2,
        line * lineHeight - vertical.offset,
        line === active ? PLAIN : GUTTER_TEXT
      )
    surface.end()
    if (surface.incomplete) this.requestRender()
  }

  /** Shows the caret and starts blinking anew, or stops without focus. */
  private blink(): void {
    clearInterval(this.blinkTimer)
    this.isCaretShown = true
    this.blinkTimer = this.input.focused
      ? window.setInterval(() => {
          this.isCaretShown = !this.isCaretShown
          this.requestRender()
        }, CARET_BLINK_MS)
      : 0
  }

  /** Horizontal place of an offset in a rendered line. */
  private xOf(line: number, offset: number): number {
    const row = this.rows.get(line)
    const inRow = row ? Math.max(0, Math.min(offset - row.start, row.text.length)) : 0
    if (row && !row.measurable && this.surface)
      return row.start * this.charWidth + this.surface.xOf(row, inRow) - this.horizontal.base
    if (row && !row.measurable && inRow) {
      const range = document.createRange()
      const node = this.nodeAt(row, inRow)
      if (node) {
        range.setStart(row.element, 0)
        range.setEnd(node, this.domOffset)
        return row.left + range.getBoundingClientRect().width
      }
    }
    const column = row?.hasTabs ? columnAt(row.text, inRow, this.tabSize) : inRow
    return ((row?.start ?? 0) + column) * this.charWidth - this.horizontal.base
  }

  /** Finds the offset in a row by measuring, for text whose characters differ in width. */
  private closestOffset(row: Row, clientX: number): number {
    const x = clientX - this.content.getBoundingClientRect().left
    let low = 0
    let high = row.text.length
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (this.xOf(row.line, row.start + middle) <= x) low = middle
      else high = middle - 1
    }
    const [from, to] = characterAt(row.text, low)
    const left = this.xOf(row.line, row.start + from)
    return x - left < this.xOf(row.line, row.start + to) - x ? from : to
  }
}

const numberClass = (isActive: boolean) =>
  `salp-code-line-number${isActive ? ' salp-code-line-number-active' : ''}`

interface Boxes {
  start(): void
  /** `kind` is a color of the surface palette. */
  place(kind: number, left: number, top: number, width: number, height: number): void
  finish(): void
}

const BOX_CLASSES: Record<number, string> = {
  [ACTIVE_LINE]: 'salp-code-active-line',
  [SELECTION]: 'salp-code-selected',
  [CARET]: 'salp-code-caret'
}

/** Collects boxes for a surface, five numbers each. */
class BoxList implements Boxes {
  private readonly values: number[] = []
  private length = 0

  start(): void {
    this.length = 0
  }

  place(kind: number, left: number, top: number, width: number, height: number): void {
    const { values } = this
    values[this.length++] = kind
    values[this.length++] = left
    values[this.length++] = top
    values[this.length++] = width
    values[this.length++] = height
  }

  finish(): void {}

  draw(surface: Surface, left: number, top: number): void {
    const { values, length } = this
    for (let at = 0; at < length; at += 5)
      surface.box(
        values[at]!,
        values[at + 1]! + left,
        values[at + 2]! + top,
        values[at + 3]!,
        values[at + 4]!
      )
  }
}

/** Numbers that describe where a shape is: left, top, width and height. */
const BOX = 4

/**
 * The boxes of a layer. Elements are reused from one frame to the next, and their last boxes are
 * kept in one array, so a box that did not move costs four comparisons.
 */
class Shapes implements Boxes {
  private readonly elements: HTMLElement[] = []
  private boxes = new Float64Array(64 * BOX).fill(NaN)
  private count = 0

  constructor(private readonly layer: HTMLElement) {}

  start(): void {
    this.count = 0
  }

  place(kind: number, left: number, top: number, width: number, height: number): void {
    const className = BOX_CLASSES[kind]!
    const index = this.count++
    const { elements } = this
    const shape = (elements[index] ??= element(className, this.layer))
    if (shape.className !== className) shape.className = className
    if (elements.length * BOX > this.boxes.length) {
      const larger = new Float64Array(this.boxes.length * 2).fill(NaN)
      larger.set(this.boxes)
      this.boxes = larger
    }
    const { boxes } = this
    const at = index * BOX
    if (boxes[at] !== left) shape.style.left = `${(boxes[at] = left)}px`
    if (boxes[at + 1] !== top) shape.style.top = `${(boxes[at + 1] = top)}px`
    if (boxes[at + 2] !== width) shape.style.width = `${(boxes[at + 2] = width)}px`
    if (boxes[at + 3] !== height) shape.style.height = `${(boxes[at + 3] = height)}px`
  }

  finish(): void {
    const { elements, count } = this
    if (elements.length === count) return
    this.boxes.fill(NaN, count * BOX, elements.length * BOX)
    for (let index = count; index < elements.length; index++) elements[index]!.remove()
    elements.length = count
  }
}
