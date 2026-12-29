import { FADED, INVALID, PLAIN } from '../language/tokens'
import { LineLayout } from '../layout/lineLayout'
import { wrapLine, type Breaks } from '../layout/wrap'
import { MarkBuffer, type MarkSet } from '../marks/markSet'
import { characterAt, moveByCharacter, graphemes } from '../model/commands'
import { bracketPair } from '../model/lineCommands'
import { mapPosition } from '../model/changes'
import type { Update } from '../model/document'
import type { Indentation } from '../model/newline'
import { columnAt } from '../text/columns'
import { INDENT_SAMPLE, indentOf, indentStep } from '../text/indent'
import type { Text } from '../text/text'
import type { EditorModel } from '../model/editorModel'
import { isCaret, mainRange, rangeFrom, rangeTo } from '../model/selection'
import { Blocks, type BlockContent, type BlockHandle } from './blocks'
import { FOLD_WIDTH, Shapes, type Boxes } from './boxes'
import { attachInput, type InputHandler } from './input'
import type { Label, LabelSet } from './labels'
import {
  ACTIVE_LINE,
  BLINKING,
  BRACKET_PAIR,
  CARET,
  GUIDE,
  GUIDE_ACTIVE,
  markStyle,
  OUTLINE,
  PALETTE,
  paintOf,
  SELECTION
} from './palette'
import { SpanPainter, type Painter } from './painter'
import { LineNumbers } from './lineNumbers'
import { LONGEST_WHOLE_LINE, RowPlan, type Row } from './row'
import { Rows } from './rows'
import { ScrollAxis } from './scrollAxis'
import { keepsBlocks } from './structure'
import { installStyle } from './style'
import type { Surface } from './surface'

/** Extra rows ahead of and behind the scroll direction, for scrolling the page thread can't match. */
const ROWS_AHEAD = 34
const ROWS_BEHIND = 6
/** When fewer than this are left ahead, more are added. Until then, scrolling writes nothing. */
const FEWEST_ROWS_AHEAD = 14
/** How long nothing moves after a jump before they are added. */
const AHEAD_DELAY_MS = 30
/** Room for icons in front of the line numbers. */
const ICON_WIDTH = 16
const STRIPE_WIDTH = 3
/** Free space on the left without a gutter. */
const FIELD_PADDING = 8
/** The gutter has room for this many digits, so lines rarely shift. Phones have less to spare. */
const DIGITS = 5
const DIGITS_ON_TOUCH = 3
/** Free space after the longest line, and around the caret when scrolling to it. */
const COLUMN_MARGIN = 4
/** More of it while typing at the end of the longest line, so that not every key resizes the canvas. */
const SPARE_COLUMNS = 32
/** Lines wrap no narrower than this, so that a wide character always fits. */
const FEWEST_COLUMNS = 4
const CARET_WIDTH = 2
const CARET_BLINK_MS = 550
const UNDERLINE_HEIGHT = 1
const UNUSUAL_PAINT = paintOf(INVALID, OUTLINE)
const WAVE_HEIGHT = 4
/** Parts of the text whose brackets are read at a time, about half a millisecond of work. */
const PIECES_PER_FRAME = 2
const PIECES_WHEN_IDLE = 16
/** Enough for 2 MB, so that only jumps in larger files show brackets without colors for a moment. */
const PIECES_AFTER_JUMP = 64

export interface EditorViewOptions {
  readonly tabSize?: number
  /** What Tab inserts. */
  readonly indentUnit?: string
  readonly label?: string
  readonly readOnly?: boolean
  readonly wraps?: boolean
  /** Leave room to scroll the last line to the top. */
  readonly scrollBeyondLastLine?: boolean
  readonly lineNumbers?: boolean
  readonly activeLine?: boolean
  readonly bracketColors?: boolean
  readonly indentGuides?: boolean
  readonly folding?: boolean
  /** User actions only. Restoring saved folds stays silent. */
  onFold?(line: number, folded: boolean): void
  readonly closeBrackets?: boolean
  /** Shows spaces and tabs. */
  readonly whitespace?: boolean
  /** Without a gutter, there are no line numbers, icons and folds. */
  readonly gutter?: boolean
  /** Makes the editor as high as its text, up to this many rows. */
  readonly mostRows?: number
  /** Called with the time spent rendering, in milliseconds. */
  onRender?(duration: number): void
}

const ANYTHING = /^/

/** What is at a point in the gutter. */
export type GutterPart = 'stripe' | 'icon' | 'number' | 'fold'

const element = (className: string, parent: HTMLElement): HTMLElement => {
  const created = document.createElement('div')
  created.className = className
  parent.append(created)
  return created
}

/** A place to scroll to. Without `left`, the text stays where it is horizontally. */
export interface ScrollPlace {
  readonly line: number
  readonly offset: number
  readonly left?: number
}

/** Shows an {@link EditorModel}. Its work depends on the visible lines, never on the document's. */
export class EditorView {
  readonly dom = document.createElement('div')
  readonly canvas: HTMLElement
  readonly content: HTMLElement
  /** Holds what is between the lines, above the text. */
  readonly blockLayer: HTMLElement
  tabSize: number
  indentUnit: string
  /** The columns that carets aim for while they move up and down. */
  columnGoals: readonly number[] | undefined
  /** Touch devices select text and draw the caret themselves. */
  readonly nativeSelection = matchMedia('(pointer: coarse)').matches
  readonly layout: LineLayout

  private readonly gutter: HTMLElement
  private readonly numbers: LineNumbers
  private readonly underLayer: HTMLElement
  private readonly overLayer: HTMLElement
  private readonly caretLayer: HTMLElement
  private readonly layers: HTMLElement[] = []
  /** @internal */
  readonly rows: Rows
  private painter: Painter
  /** @internal */
  readonly input: InputHandler
  /** @internal */
  readonly vertical = new ScrollAxis()
  /** @internal */
  readonly horizontal = new ScrollAxis()
  private readonly resizeObserver = new ResizeObserver(() => {
    const { dom } = this
    // It also calls once at the start, when nothing has changed yet.
    if (dom.clientWidth !== this.width || dom.clientHeight !== this.height) this.resize()
  })
  private readonly cleanups = new Set<() => void>()
  /** What ends with the document that is shown. */
  private readonly documentCleanups = new Set<() => void>()
  private readonly scrollListeners = new Set<() => void>()

  charWidth = 8
  lineHeight = 20
  width = 0
  height = 0
  gutterWidth = 0
  /** Height at the top that something covers, so the caret is not shown below it. */
  topInset = 0
  /** The same for the lines that stay at the top. */
  stickyHeight = 0
  private digits = this.nativeSelection ? DIGITS_ON_TOUCH : DIGITS
  private scrollDirection: -1 | 1 = 1
  private canvasWidth = 0
  private canvasHeight = 0
  private lineCount = 0
  /** Draws the view instead of the DOM. */
  private surface: Surface | undefined
  /** How many colors the surface has. */
  private knownColors = 0
  /** Below the text, above it, and in the gutter. */
  /** @internal */
  under!: Boxes
  /** @internal */
  over!: Boxes
  /** @internal */
  carets!: Boxes
  /** @internal */
  icons!: Boxes
  /** Marks that are shown as boxes. */
  private readonly markSets: MarkSet[] = []
  /** The versions of all marks in rows added up. They only ever grow. */
  private markVersions = 0
  private readonly marks = new MarkBuffer()
  private readonly blocks: Blocks
  private shownModel: EditorModel
  /** Where the next frame starts. Until then, nothing has a place yet. */
  private startsAt: ScrollPlace | undefined
  private blinkTimer = 0
  private isCaretShown = true
  private caretShownAt = 0
  /** @internal */
  readonly plan = new RowPlan()
  /** Columns that lines wrap at, or 0. */
  private columns = 0
  /** The line that stays where it is when the height of those above it changes. */
  private anchorLine = 0
  private anchorTop = 0
  private frame = 0
  private idle = 0
  private textChanged = true
  /** Until the next frame without an edit, which gives the canvas its exact width again. */
  private isTyping = false
  private revealCaret = false
  /** The position to show in the middle instead of the caret, or -1. */
  private revealed = -1
  private caretMoved = true
  /** The line whose gutter the pointer is in, or -1. */
  private hoveredLine = -1
  private isDepthKnown = false
  private isDisposed = false

  constructor(
    parent: HTMLElement,
    model: EditorModel,
    public options: EditorViewOptions = {}
  ) {
    this.shownModel = model
    this.tabSize = options.tabSize ?? 4
    this.indentUnit = options.indentUnit ?? '  '
    this.layout = new LineLayout(this.lineHeight, model.text.lines)
    installStyle()
    this.dom.className = `salp-code${this.nativeSelection ? ' salp-code-native' : ''}`
    this.dom.style.tabSize = String(this.tabSize)
    this.canvas = element('salp-code-canvas', this.dom)
    this.underLayer = this.createLayer()
    this.gutter = element('salp-code-gutter', this.canvas)
    this.gutter.setAttribute('aria-hidden', 'true')
    this.numbers = new LineNumbers(this.gutter)
    this.content = element('salp-code-content', this.canvas)
    this.overLayer = this.createLayer()
    this.caretLayer = this.createLayer()
    this.blockLayer = this.createLayer()
    this.blockLayer.className = 'salp-code-blocks'
    this.blocks = new Blocks(this.blockLayer, this.layout, isUrgent => {
      this.requestRender()
      if (isUrgent) this.flush()
    })
    this.createBoxes()
    this.painter = new SpanPainter(!this.nativeSelection)
    this.rows = new Rows(this.content, this.painter, {
      language: () => this.shownModel.language,
      tabSize: () => this.tabSize,
      colorsBrackets: () => this.colorsBrackets,
      hiddenBelow: line => (this.options.folding === false ? 0 : this.layout.hiddenBelow(line))
    })
    parent.append(this.dom)
    this.input = attachInput(this)
    this.documentCleanups.add(model.subscribe(this.updated))
    this.dom.addEventListener('scroll', this.scrolled, { passive: true })
    // A surface covers the gutter, so the canvas has to tell where the pointer is.
    this.canvas.addEventListener('pointermove', event => {
      if (!this.gutterPartAt(event.clientX)) return this.hoverGutter(-1)
      const y = event.clientY - this.dom.getBoundingClientRect().top + this.vertical.offset
      this.hoverGutter(this.layout.lineAt(y))
    })
    this.canvas.addEventListener('pointerleave', () => this.hoverGutter(-1))
    this.resizeObserver.observe(this.dom)
    this.measure()
  }

  get model(): EditorModel {
    return this.shownModel
  }

  /**
   * Shows another document, in the elements, buffers and with the keyboard of the last one. What
   * was added for that one is gone afterwards: marks, blocks and folds. Its handlers and listeners
   * belong to whoever added them.
   *
   * The page is only read and written with the next frame, where the browser works out its layout
   * anyway.
   */
  open(model: EditorModel, options: EditorViewOptions = this.options, place?: ScrollPlace): void {
    for (const cleanup of this.documentCleanups) cleanup()
    this.documentCleanups.clear()
    this.shownModel = model
    this.documentCleanups.add(model.subscribe(this.updated))
    this.applyOptions(options)
    this.input.open()
    this.layout.open(model.text.lines)
    this.rows.open()
    this.plan.clear()
    this.plan.firstVisible = 0
    this.plan.lastVisible = -1
    clearTimeout(this.idle)
    this.structure++
    this.digits = this.nativeSelection ? DIGITS_ON_TOUCH : DIGITS
    this.lineCount = this.columns = this.anchorLine = this.anchorTop = 0
    this.indentStep = this.hoveredLine = this.revealed = -1
    this.brokenLine = this.pairedAt = this.scopedAt = -1
    this.brokenText = this.pairedText = this.scopedText = this.pair = undefined
    this.breaks = null
    this.columnGoals = undefined
    this.revealCaret = this.isDepthKnown = this.isTyping = false
    this.shownOffset = NaN
    this.textChanged = this.caretMoved = true
    this.startsAt = place ?? { line: 0, offset: 0, left: 0 }
    this.requestRender()
  }

  private hoverGutter(line: number): void {
    const { hoveredLine } = this
    if (line === hoveredLine) return
    this.hoveredLine = line
    if (this.gutterHint || line < 0 !== hoveredLine < 0) this.requestRender()
  }

  private createLayer(): HTMLElement {
    const layer = element('salp-code-layer', this.canvas)
    this.layers.push(layer)
    return layer
  }

  get indentation(): Indentation {
    return { unit: this.model.language.indentUnit ?? this.indentUnit, tabSize: this.tabSize }
  }

  /** Lines that fit on the screen, less one that stays visible when paging. */
  get pageLines(): number {
    return Math.max(1, Math.floor(this.height / this.lineHeight) - 1)
  }

  get hasFocus(): boolean {
    return this.input.focused
  }

  focus(): void {
    if (this.startsAt) return this.input.element.focus({ preventScroll: true })
    // A scroll event that is still on its way must not get lost.
    if (this.dom.scrollTop !== this.vertical.position) this.scrolled()
    this.input.element.focus({ preventScroll: true })
    // WebKit scrolls to the caret all the same.
    this.restoreScroll()
  }

  /** Undoes what the browser scrolled by itself. */
  private restoreScroll(): void {
    const { dom, vertical, horizontal } = this
    if (dom.scrollTop !== vertical.position) dom.scrollTop = vertical.position
    if (dom.scrollLeft !== horizontal.position) dom.scrollLeft = horizontal.position
  }

  /**
   * Has a surface draw from now on, or without one the DOM. The view disposes of the surface.
   * Touch devices do not use it, because their selection handles need the text in the DOM.
   */
  setSurface(surface?: Surface): void {
    if (this.isDisposed || (surface && this.nativeSelection)) return surface?.dispose()
    if (!surface && !this.surface) return
    this.surface?.dispose()
    this.surface = surface
    this.dom.classList.toggle('salp-code-drawn', !!surface)
    if (surface) this.canvas.prepend(surface.element)
    this.createBoxes()
    const dom = new SpanPainter(!this.nativeSelection)
    this.painter = surface?.createPainter(dom) ?? dom
    this.rows.setPainter(this.painter)
    clearTimeout(this.blinkTimer)
    for (const row of this.rows.all) row.gap = row.left = NaN
    this.configureSurface()
    // Waiting for the next frame would show an empty one, unless there was none yet.
    if (this.rows.all.length) this.render()
    else this.requestRender()
  }

  private configureSurface(): void {
    this.knownColors = PALETTE.length
    this.surface?.configure(this.dom, this)
  }

  private createBoxes(): void {
    const create = (layer: HTMLElement) => {
      layer.replaceChildren()
      return this.surface?.createBoxes() ?? new Shapes(layer)
    }
    this.under = create(this.underLayer)
    this.over = create(this.overLayer)
    this.carets = create(this.caretLayer)
    this.icons = create(this.gutter)
  }

  /** Calls a listener when the view is disposed of. */
  onDispose(listener: () => void): void {
    this.cleanups.add(listener)
  }

  dispose(): void {
    if (this.isDisposed) return
    this.isDisposed = true
    cancelAnimationFrame(this.frame)
    clearTimeout(this.idle)
    clearTimeout(this.ahead)
    clearTimeout(this.blinkTimer)
    for (const cleanup of this.documentCleanups) cleanup()
    for (const cleanup of this.cleanups) cleanup()
    this.resizeObserver.disconnect()
    this.input.dispose()
    this.rows.dispose()
    this.blocks.dispose()
    this.surface?.dispose()
    this.dom.remove()
    // The browser keeps the last text that was searched, and with a line of it the whole file.
    ANYTHING.test('')
  }

  /** Changes how the editor looks and behaves. The renderer stays. */
  setOptions(options: EditorViewOptions): void {
    this.applyOptions({ ...this.options, ...options })
    this.gutterWidth = this.columns = this.fittedHeight = 0
    this.indentStep = -1
    if (this.options.folding === false) this.layout.unfoldAll()
    this.layout.reset(this.lineHeight)
    this.rows.widestColumn = 0
    for (const row of this.rows.all) row.stale = true
    this.numbers.clear()
    this.measure()
  }

  private applyOptions(options: EditorViewOptions): void {
    const { tabSize, options: old } = this
    this.options = options
    if (old.lineNumbers !== options.lineNumbers || old.gutter !== options.gutter)
      this.numbers.clear()
    this.tabSize = options.tabSize ?? 4
    this.indentUnit = options.indentUnit ?? '  '
    if (this.tabSize !== tabSize) this.dom.style.tabSize = String(this.tabSize)
    this.input.setReadOnly(options.readOnly ?? false)
  }

  /** What happens before the editor handles a key. Returning true means that it is done. */
  readonly keyHandlers: ((event: KeyboardEvent) => boolean)[] = []
  /** What happens before typed text is inserted. Returning true means that it is done. */
  readonly textHandlers: ((text: string) => boolean)[] = []
  /** Called after text was typed, by whichever keyboard. */
  onTyped: ((text: string) => void) | undefined
  /** What happens on a click in the gutter. Returning true means that it is done. */
  readonly gutterHandlers: ((line: number, part: GutterPart, event: MouseEvent) => boolean)[] = []
  /** What a click on an icon would add, shown while the pointer is there. */
  gutterHint: { readonly paint: number; readonly icon: string } | undefined

  /** Shows marks as boxes and icons. Their values come from `markValue`. */
  showMarks(marks: MarkSet): () => void {
    return this.show(this.markSets, marks)
  }

  /** Gives marked text another color. The values of the marks are token roles. */
  showColors(colors: MarkSet): () => void {
    return this.show(this.rows.colors, colors)
  }

  /** Shows text between the characters. */
  showLabels(labels: LabelSet): () => void {
    return this.show(this.rows.labels, labels)
  }

  private show<T extends MarkSet>(list: T[], marks: T): () => void {
    const untrack = this.model.document.track(marks)
    list.push(marks)
    marks.listeners.push(this.requestRender)
    this.rows.isOutdated = true
    this.requestRender()
    let isShown = true
    const hide = () => {
      if (!isShown) return
      isShown = false
      this.documentCleanups.delete(hide)
      untrack()
      list.splice(list.indexOf(marks), 1)
      marks.listeners.splice(marks.listeners.indexOf(this.requestRender), 1)
      this.rows.isOutdated = true
      this.requestRender()
    }
    this.documentCleanups.add(hide)
    return hide
  }

  /** Puts an element between two lines. */
  addBlock(line: number, isAbove: boolean, content: HTMLElement): BlockHandle {
    return this.addBlocks([{ line, isAbove, render: () => content }])[0]!
  }

  /** Puts elements between lines, of which only those near the screen are created. */
  addBlocks(contents: readonly BlockContent[]): BlockHandle[] {
    return this.blocks.add(contents)
  }

  removeBlocks(blocks: readonly BlockHandle[]): void {
    this.blocks.remove(blocks)
  }

  /** Calls a listener after each frame in which something may have moved on the screen. */
  onRendered(listener: () => void): () => void {
    this.scrollListeners.add(listener)
    return () => this.scrollListeners.delete(listener)
  }

  /** Reads the font and viewport size again, for example after the font or, with a surface, the colors changed. */
  measure(): void {
    const probe = element('salp-code-row', this.content)
    probe.style.cssText = 'position:absolute;visibility:hidden;width:auto;contain:none'
    probe.textContent = '0'.repeat(200)
    const charWidth = probe.getBoundingClientRect().width / 200
    const lineHeight = Math.round(parseFloat(getComputedStyle(this.dom).lineHeight))
    if (charWidth) this.charWidth = charWidth
    if (lineHeight) this.lineHeight = lineHeight
    // Before the probe goes, because the page would work out its layout once more for the size.
    this.readSize()
    probe.remove()
    if (this.lineHeight !== this.layout.lineHeight) {
      const part = this.anchorTop / this.layout.lineHeight
      this.layout.reset(this.lineHeight)
      this.anchorTop = part * this.lineHeight
    }
    // The gutter depends on the font as well.
    this.lineCount = 0
    for (const row of this.rows.all) row.gap = row.left = NaN
    this.configureSurface()
    this.showSize()
  }

  /** Takes over a new size. The font and its colors stay, so no character has to be drawn again. */
  private resize(): void {
    // Hidden from the start, it knows nothing about the font yet.
    if (!this.height) return this.measure()
    this.readSize()
    this.surface?.resize()
    this.showSize()
  }

  private readSize(): void {
    this.width = this.dom.clientWidth
    this.height = this.dom.clientHeight
    this.fitHeight()
  }

  private showSize(): void {
    // Resizing cleared the surface, so waiting for the next frame would flicker.
    if (this.surface) this.render()
    else this.requestRender()
  }

  /** Scrolls the main caret into view with the next frame, or a position into the middle. */
  reveal(position = -1): void {
    this.revealCaret = true
    this.revealed = position
    this.requestRender()
  }

  /** The position to show and its line. */
  private get target(): number {
    const { text, selection } = this.model
    return this.revealed < 0 ? mainRange(selection).head : Math.min(this.revealed, text.length)
  }

  private fitHeight(): void {
    const { mostRows } = this.options
    if (!mostRows) return
    const height = Math.min(this.layout.height, mostRows * this.lineHeight)
    if (height === this.fittedHeight) return
    this.dom.style.height = `${height}px`
    this.height = this.fittedHeight = height
  }
  private fittedHeight = 0

  /** Brings the DOM up to date now instead of with the next frame. */
  flush(): void {
    if (this.frame) this.render()
  }

  readonly requestRender = (): void => {
    this.frame ||= requestAnimationFrame(this.render)
  }

  /** The first visible line, and how many pixels of it are scrolled away. */
  get scrollPosition(): { line: number; offset: number } {
    if (this.startsAt) return this.startsAt
    const line = this.layout.lineAt(this.vertical.offset)
    return { line, offset: this.vertical.offset - this.layout.topOf(line) }
  }

  /** How far the text is scrolled, in pixels of the document. */
  get scrollTop(): number {
    return this.startsAt ? 0 : this.vertical.offset
  }

  get scrollLeft(): number {
    return this.startsAt?.left ?? this.horizontal.offset
  }

  /** Without `left`, the text stays where it is horizontally. */
  scrollToLine(line: number, offset = 0, left?: number): void {
    if (this.startsAt) this.startsAt = { line, offset, left: left ?? this.startsAt.left }
    else this.startAt(line, offset, left)
    this.requestRender()
  }

  private startAt(line: number, offset: number, left?: number): void {
    // The widest line may not be known yet, and the canvas has to be wide enough to scroll there.
    if (left)
      this.rows.widen(
        (left + this.width - this.gutterWidth - CARET_WIDTH) / this.charWidth - COLUMN_MARGIN
      )
    this.resizeCanvas()
    this.updateColumns()
    if (left !== undefined) this.horizontal.scrollTo(left)
    this.anchorAt(Math.min(line, this.layout.lineCount - 1), offset)
    this.restoreScroll()
  }

  /**
   * Puts a line at the top. The lines that are visible then are measured first, because the
   * document would seem to end too early to scroll there.
   */
  private anchorAt(line: number, offset: number): void {
    const { layout } = this
    if (this.columns) {
      const end = offset + this.height
      for (let next = line; next < layout.lineCount; next = layout.moveBy(next, 1)) {
        const rows = this.rowCount(next)
        layout.setRows(next, rows)
        if (layout.topOf(next) + rows * this.lineHeight - layout.topOf(line) >= end) break
      }
    }
    this.resizeCanvas()
    this.anchorLine = line
    this.anchorTop = layout.topOf(line)
    this.scrollVertically(this.anchorTop + offset)
  }

  /** The document position closest to a point on the screen. */
  positionAt(clientX: number, clientY: number): number {
    this.flush()
    const { text } = this.model
    const y = clientY - this.dom.getBoundingClientRect().top + this.vertical.offset
    if (y < 0) return 0
    if (y >= this.layout.height) return text.length
    const line = this.layout.lineAt(y)
    const last = this.layout.rowsOf(line) - 1
    const segment = Math.floor((y - this.layout.topOf(line)) / this.lineHeight)
    const row = this.rows.get(line, Math.max(0, Math.min(segment, last)))
    const column = this.columnAtX(clientX)
    if (!row) return Math.min(text.lineEnd(line), text.lineStart(line) + Math.round(column))
    const offset = row.measurable
      ? row.offsetOf(column - row.firstColumn, this.tabSize)
      : this.closestOffset(row, clientX, clientY)
    // The end of a wrapped row is the start of the next one.
    if (row.isWrapped && !row.endsLine && offset === row.text.length)
      return row.from + characterAt(row.text, offset - 1)[0]
    return row.from + offset
  }

  /** The column at a point on the screen, which may be between two. */
  columnAtX(clientX: number): number {
    const left = this.dom.getBoundingClientRect().left + this.gutterWidth
    return Math.max(0, (clientX - left + this.horizontal.offset) / this.charWidth)
  }

  /** The label at a point on the screen, and the position that it belongs to. */
  labelAt(clientX: number, clientY: number): { label: Label; position: number } | undefined {
    const row = this.rowAt(clientY)
    if (!row?.labels.length) return undefined
    const index = row.labelAt(this.columnAtX(clientX) - row.firstColumn, this.tabSize)
    if (index < 0) return undefined
    return { label: row.labels[index]!, position: row.from + row.labelOffsets[index]! }
  }

  private rowAt(clientY: number): Row | undefined {
    const y = clientY - this.dom.getBoundingClientRect().top + this.vertical.offset
    const line = this.layout.lineAt(y)
    return this.rows.get(line, Math.floor((y - this.layout.topOf(line)) / this.lineHeight))
  }

  gutterPartAt(clientX: number): GutterPart | undefined {
    const x = clientX - this.dom.getBoundingClientRect().left
    if (x < 0 || x >= this.gutterWidth || this.options.gutter === false) return undefined
    if (x < STRIPE_WIDTH * 2) return 'stripe'
    return x < ICON_WIDTH ? 'icon' : x < this.gutterWidth - FOLD_WIDTH ? 'number' : 'fold'
  }

  /**
   * Where a position is on the screen, or null if it is not rendered. A popup next to it goes below
   * `bottom` or above `top`.
   */
  boxOf(position: number): { left: number; top: number; bottom: number } | null {
    this.flush()
    const place = this.placeOf(position)
    if (!place) return null
    const box = this.dom.getBoundingClientRect()
    const left = place.left + this.horizontal.base - this.horizontal.offset
    const top = box.top + place.top + this.vertical.base - this.vertical.offset
    return { left: box.left + this.gutterWidth + left, top, bottom: top + this.lineHeight }
  }

  /** @internal Where a position is in {@link content}. */
  placeOf(position: number): { left: number; top: number } | null {
    const row = this.rowOf(position)
    return row ? { left: this.xOf(row, position - row.from), top: row.top } : null
  }

  /** The element that has the keyboard, for what a screen reader has to know about it. */
  get textbox(): HTMLElement {
    return this.input.element
  }

  /** The visible part of the text. */
  get visibleRange(): { from: number; to: number } {
    const { plan } = this
    const { all } = this.rows
    const first = all[plan.firstVisible]
    const last = all[plan.lastVisible]
    return first && last
      ? { from: first.from, to: last.from + last.text.length }
      : { from: 0, to: 0 }
  }

  /** Where a line wraps, if it does. A very long one wraps at fixed columns instead. */
  breaksOf(line: number): Breaks | null {
    const { text } = this.model
    if (!this.columns) return null
    if (line === this.brokenLine && text === this.brokenText) return this.breaks
    this.brokenLine = line
    this.brokenText = text
    const row = this.rows.get(line)
    if (row && !row.stale) return (this.breaks = row.breaks)
    const from = text.lineStart(line)
    const to = text.lineEnd(line)
    return (this.breaks =
      to - from > LONGEST_WHOLE_LINE
        ? wrapLine(
            text.slice(from, from + Math.min(this.columns, 2000)),
            this.columns,
            this.tabSize,
            true
          )
        : wrapLine(text.slice(from, to), this.columns, this.tabSize))
  }

  /** The last answer, because questions about a line come in a row. */
  private brokenLine = -1
  private brokenText: Text | undefined
  private breaks: Breaks | null = null

  /** The columns that lines wrap at, or 0. */
  get wrapColumns(): number {
    return this.columns
  }

  /** Hides the lines that belong to a line, or shows them again. Returns whether it can. */
  toggleFold(line: number): boolean {
    const { layout } = this
    if (layout.hiddenBelow(line)) layout.unfold(line)
    else {
      const hidden = this.foldableBelow(line)
      if (!hidden) return false
      layout.fold(line, hidden)
      this.keepCaretsVisible(line, hidden)
    }
    this.foldsChanged(line)
    this.options.onFold?.(line, !!layout.hiddenBelow(line))
    return true
  }

  /** Hides lines below another one, for example when restoring a view. */
  fold(line: number, hidden: number): void {
    this.layout.fold(line, hidden)
    this.foldsChanged(line)
  }

  /** Folds everything that is not inside of something else. */
  foldAll(): void {
    const { layout, model } = this
    let isChanged = false
    for (let line = 0; line < model.text.lines; line++) {
      let hidden = layout.hiddenBelow(line)
      if (!hidden) {
        hidden = this.foldableBelow(line)
        if (!hidden) continue
        layout.fold(line, hidden)
        this.keepCaretsVisible(line, hidden)
        isChanged = true
      }
      line += hidden
    }
    if (!isChanged) return
    this.options.onFold?.(-1, true)
    this.rows.isOutdated = true
    this.requestRender()
  }

  /** The closest line above that has another one inside of it, or -1. */
  lineAround(line: number, mostLines = MOST_INDENTED_LINES): number {
    const { text, language } = this.model
    if (language.findBrackets) {
      const opener = text.openerBefore(text.lineStart(line))
      return opener < 0 ? -1 : text.lineAt(opener)
    }
    const indent = indentOf(text, line)
    for (let above = line - 1; above >= Math.max(0, line - mostLines); above--) {
      const outer = indentOf(text, above)
      if (outer >= 0 && outer < indent) return above
    }
    return -1
  }

  unfoldAll(): void {
    if (!this.layout.isFolded) return
    this.layout.unfoldAll()
    this.options.onFold?.(-1, false)
    this.rows.isOutdated = true
    this.requestRender()
  }

  private foldsChanged(line: number): void {
    const row = this.rows.all.find(candidate => candidate.line === line && candidate.endsLine)
    if (row) row.stale = true
    this.requestRender()
  }

  /** How many lines below a line belong to it: up to the bracket that closes, or by indentation. */
  foldableBelow(line: number, mostLines = MOST_INDENTED_LINES): number {
    const { text, language } = this.model
    if (language.lineComment) {
      const comments = commentsBelow(text, line, language.lineComment)
      if (comments) return comments
    }
    if (!language.findBrackets) return indentedBelow(text, line, mostLines)
    const end = text.lineEnd(line)
    if (text.openerBefore(end) < text.lineStart(line)) return 0
    const closer = text.closerAfter(end)
    return closer < 0 ? 0 : Math.max(0, text.lineAt(closer) - line - 1)
  }

  private keepCaretsVisible(line: number, hidden: number): void {
    const { text, selection } = this.model
    const { head } = mainRange(selection)
    const headLine = text.lineAt(head)
    if (headLine <= line || headLine > line + hidden) return
    const end = text.lineEnd(line)
    this.model.select({ ranges: [{ anchor: end, head: end }], main: 0 })
  }

  /**
   * The text node that shows a position, or the row's element if the row is empty. Its offset is
   * in {@link domOffset}. In a line that is only partly rendered, this is the closest character.
   */
  domNode(position: number): Node | null {
    const row = this.rowOf(position)
    if (!row) return null
    this.domOffset = 0
    if (!row.text) return row.element
    return this.nodeAt(row, Math.max(0, Math.min(position - row.from, row.text.length)))
  }
  domOffset = 0

  private rowOf(position: number): Row | undefined {
    const { text } = this.model
    const line = text.lineAt(position)
    return this.rows.containing(line, position - text.lineStart(line))
  }

  /** Goes by the texts in the DOM, because an IME changes them before the row is painted again. */
  private nodeAt({ nodes, element }: Row, offset: number): Node {
    for (const node of nodes) {
      if (offset <= node.length) {
        this.domOffset = offset
        return node
      }
      offset -= node.length
    }
    // The browser put the text into a node of its own.
    let last: Node = element
    while (last.lastChild) last = last.lastChild
    this.domOffset = Math.min(offset, last.nodeValue?.length ?? 0)
    return last
  }

  positionFromDom(node: Node, offset: number): number | null {
    const row = this.rows.holding(node)
    if (!row) return null
    const before = document.createRange()
    before.setStart(row.element, 0)
    before.setEnd(node, offset)
    return row.from + Math.min(before.toString().length, row.text.length)
  }

  /** Whether a range covers every rendered row, as the browser's own Select All does. */
  coversRendered(from: number, to: number): boolean {
    const first = this.rows.holding(this.content.firstElementChild)
    const last = this.rows.holding(this.content.lastElementChild)
    return !!first && !!last && from <= first.from && to >= last.from + last.text.length
  }

  /** Writes a row again after the browser may have changed it, or all rows if it is unknown. */
  repairRows(edited?: Row): void {
    const { all } = this.rows
    for (const row of edited ? [edited] : all) this.rows.repair(row)
    if (!edited || this.content.childNodes.length !== all.length)
      this.content.replaceChildren(...all.map(row => row.element))
    this.textChanged = true
    this.caretMoved = true
    // Rewriting a row drops the browser's caret. Without putting it back right away, its change
    // event would move the model's caret too.
    this.render()
  }

  /**
   * Goes up when a block of several lines may start or end elsewhere. Typing within a line rarely
   * does that, so whoever shows blocks does not have to look for them with every key.
   */
  structure = 0

  private readonly updated = (update: Update): void => {
    const { before, after, changes } = update
    if (before !== after) {
      if (!keepsBlocks(update, this.model.language)) this.structure++
      else if (this.scopedText === before) {
        this.scopedText = after
        this.scopedAt = mapPosition(this.scopedAt, changes, 1)
      }
    }
    if (changes.length) {
      const [first] = changes
      const isAbove = before.lineAt(first!.from) < this.anchorLine
      this.input.follow(changes)
      this.layout.apply(update)
      this.rows.apply(update)
      // Edits above the screen, for example from another editor, must not move what is on it.
      if (isAbove)
        this.anchorLine = Math.max(
          0,
          Math.min(this.anchorLine + after.lines - before.lines, after.lines - 1)
        )
    } else if (before !== after) this.rows.isOutdated = true
    for (const { from, insert } of changes)
      if (from < INDENT_SAMPLE && (insert.length > 1000 || (!this.indentStep && insert.lines > 1)))
        this.indentStep = -1
    if (before !== after) {
      this.textChanged = true
      this.isTyping = this.input.focused
    }
    this.caretMoved = true
    this.requestRender()
  }

  private readonly scrolled = (): void => {
    const top = this.dom.scrollTop
    const left = this.dom.scrollLeft
    const { offset } = this.vertical
    const { offset: oldLeft } = this.horizontal
    const newTop = this.vertical.scrolled(top)
    const newLeft = this.horizontal.scrolled(left)
    if (newTop !== null) this.dom.scrollTop = newTop
    if (newLeft !== null) this.dom.scrollLeft = newLeft
    if (this.vertical.offset !== offset)
      this.scrollDirection = this.vertical.offset > offset ? 1 : -1
    // The last frame scrolled here itself, for example to follow the caret, and shows it already.
    else if (this.horizontal.offset === oldLeft && !this.frame) return
    // Scroll events arrive right before the frame that shows them.
    if (this.frame || this.surface || this.horizontal.offset !== oldLeft || !this.isPrepared)
      return this.render()
    this.keepPlace()
    this.scrollListeners.forEach(listener => listener())
  }

  /** The part of the document that has rows since the last frame. */
  private preparedFrom = 0
  private preparedTo = 0
  private preparedBase = 0

  /** Whether the DOM has the rows of the current place and enough of those ahead. */
  private get isPrepared(): boolean {
    const { offset, base } = this.vertical
    const ahead = FEWEST_ROWS_AHEAD * this.lineHeight
    const bottom = offset + this.height
    return (
      base === this.preparedBase &&
      (this.scrollDirection < 0
        ? bottom <= this.preparedTo && Math.max(0, offset - ahead) >= this.preparedFrom
        : offset >= this.preparedFrom &&
          Math.min(this.layout.height, bottom + ahead) <= this.preparedTo)
    )
  }

  /** Remembers which line is at the top, so that it stays there when lines above it change. */
  private keepPlace(): void {
    const { offset } = this.vertical
    this.anchorLine = this.layout.lineAt(offset)
    this.anchorTop = this.layout.topOf(this.anchorLine)
    this.shownOffset = offset
  }

  private scrollVertically(offset: number): void {
    const top = this.vertical.scrollTo(offset)
    if (top !== null) this.dom.scrollTop = top
  }

  private scrollHorizontally(offset: number): void {
    const left = this.horizontal.scrollTo(offset)
    if (left !== null) this.dom.scrollLeft = left
  }

  /** Where the last frame was, and whether the current one is at least a screen away from it. */
  private shownOffset = NaN
  private isFar = false
  private ahead = 0

  /** Decides which rows to show. Lines that were not on the screen before are measured. */
  private planRows(): void {
    const { plan, layout, model, lineHeight, scrollDirection } = this
    const { offset } = this.vertical
    // A surface only shows what is drawn for the current position, so rows ahead are no use.
    // After a jump, the rows on the screen are all new and come first. Others follow later.
    this.isFar = !(Math.abs(offset - this.shownOffset) < this.height)
    const hasMargins = !this.surface && !this.isFar
    const before = hasMargins ? (scrollDirection < 0 ? ROWS_AHEAD : ROWS_BEHIND) : 0
    const after = hasMargins ? (scrollDirection > 0 ? ROWS_AHEAD : ROWS_BEHIND) : 0
    const from = Math.max(0, offset - before * lineHeight)
    const to = offset + this.height + after * lineHeight
    this.preparedFrom = from
    this.preparedTo = to
    this.preparedBase = this.vertical.base
    plan.clear()
    plan.firstColumn = Math.max(0, this.horizontal.offset / this.charWidth)
    plan.lastColumn = (this.horizontal.offset + this.width) / this.charWidth

    const { pinned } = this.rows
    pinned.first = pinned.last = -1
    let line = layout.lineAt(from)
    let top = layout.topOf(line)
    if (this.columns) layout.setRows(line, this.rowCount(line))
    const firstSegment = Math.max(
      0,
      Math.min(Math.floor((from - top) / lineHeight), layout.rowsOf(line) - 1)
    )
    let lastPin = -1
    // The page needs both ends of its own selection.
    if (this.nativeSelection && this.input.focused) {
      const main = mainRange(model.selection)
      const firstPin = rangeFrom(main)
      lastPin = isCaret(main) ? -1 : rangeTo(main)
      this.pin(firstPin, 'first')
      if (lastPin >= 0) this.pin(lastPin, 'last')
      else {
        pinned.last = pinned.first
        pinned.lastSegment = pinned.firstSegment
      }
      if (isPlacedBefore(pinned.first, pinned.firstSegment, line, firstSegment))
        this.planRow(pinned.first, pinned.firstSegment)
      if (
        (pinned.last !== pinned.first || pinned.lastSegment !== pinned.firstSegment) &&
        isPlacedBefore(pinned.last, pinned.lastSegment, line, firstSegment)
      )
        this.planRow(pinned.last, pinned.lastSegment)
    }
    plan.firstVisible = plan.length
    let segment = firstSegment
    while (line < layout.lineCount && top < to) {
      if (this.columns && segment === 0) layout.setRows(line, this.rowCount(line))
      const rows = layout.rowsOf(line)
      for (; segment < rows && top + segment * lineHeight < to; segment++)
        this.planRow(line, segment, top, rows)
      segment = 0
      line = layout.moveBy(line, 1)
      top = layout.topOf(line)
    }
    plan.lastVisible = plan.length - 1
    const lastLine = plan.lines[plan.lastVisible]!
    const lastSegment = plan.segments[plan.lastVisible]!
    if (isPlacedBefore(lastLine, lastSegment, pinned.first, pinned.firstSegment))
      this.planRow(pinned.first, pinned.firstSegment)
    if (
      (pinned.last !== pinned.first || pinned.lastSegment !== pinned.firstSegment) &&
      isPlacedBefore(lastLine, lastSegment, pinned.last, pinned.lastSegment)
    )
      this.planRow(pinned.last, pinned.lastSegment)
  }

  /** Keeps the row with one end of the selection in the DOM, unless it is folded away. */
  private pin(position: number, end: 'first' | 'last'): void {
    const { text } = this.model
    const { pinned } = this.rows
    const line = text.lineAt(position)
    if (this.layout.isHidden(line)) return
    pinned[end] = line
    pinned[`${end}Segment`] = this.columns
      ? this.segmentOf(line, position - text.lineStart(line))
      : 0
  }

  /** Which row of its line shows an offset. */
  segmentOf(line: number, offset: number): number {
    if (!this.columns) return 0
    const breaks = this.breaksOf(line)
    if (!breaks) return 0
    if (!breaks.length) {
      const indent = breaks.indent!
      const segment = Math.max(
        0,
        Math.min(Math.floor((offset - indent) / (this.columns - indent)), this.rowCount(line) - 1)
      )
      return segment && this.segmentStart(line, segment) > offset ? segment - 1 : segment
    }
    let segment = 0
    while (segment < breaks.length && breaks[segment]! <= offset) segment++
    return segment
  }

  /** Where a row of a line starts. Behind the last one, this is the end of the line. */
  segmentStart(line: number, segment: number): number {
    if (!segment) return 0
    const breaks = this.breaksOf(line)
    const { text } = this.model
    const from = text.lineStart(line)
    const length = text.lineEnd(line) - from
    if (!breaks || breaks.length) return breaks?.[segment - 1] ?? length
    const start = segment * this.columns - (segment - 1) * breaks.indent!
    if (start >= length) return length
    return start + Number(text.slice(from + start - 1, from + start + 1).codePointAt(0)! > 65535)
  }

  private rowCount(line: number): number {
    const breaks = this.breaksOf(line)
    if (!breaks) return 1
    if (breaks.length) return breaks.length + 1
    const { text } = this.model
    const indent = breaks.indent!
    const count = Math.ceil(
      (text.lineEnd(line) - text.lineStart(line) - indent) / (this.columns - indent)
    )
    return count > 1 &&
      this.segmentStart(line, count - 1) === text.lineEnd(line) - text.lineStart(line)
      ? count - 1
      : count
  }

  private planRow(
    line: number,
    segment: number,
    lineTop = this.layout.topOf(line),
    rows = this.layout.rowsOf(line)
  ): void {
    if (rows === 1 && !segment) this.plan.add(line, 0, 0, -1, null, lineTop)
    else
      this.plan.add(
        line,
        segment,
        this.segmentStart(line, segment),
        this.segmentStart(line, segment + 1),
        this.breaksOf(line),
        lineTop + segment * this.lineHeight
      )
  }

  private readonly render = (): void => {
    const start = performance.now()
    if (this.frame) cancelAnimationFrame(this.frame)
    this.frame = 0
    if (!this.height) return
    // Features bring their own colors, and may load after the editor.
    if (
      this.surface &&
      (this.surface.scale !== devicePixelRatio || this.knownColors !== PALETTE.length)
    )
      return this.measure()
    const { text } = this.model
    const { rows, layout, options, startsAt } = this
    if (startsAt) {
      this.startsAt = undefined
      this.startAt(startsAt.line, startsAt.offset, startsAt.left)
    }
    if (this.revealCaret && layout.isHidden(text.lineAt(this.target))) {
      layout.reveal(text.lineAt(this.target))
      rows.isOutdated = true
    }
    this.resizeCanvas()
    this.updateColumns()
    this.fitHeight()
    if (this.revealCaret) this.scrollToCaret()
    this.checkMarks()
    // Measuring lines above the anchor moves it, and the rows that are visible then may be new.
    for (let attempt = 0; attempt < 4; attempt++) {
      this.planRows()
      const moved = layout.topOf(this.anchorLine) - this.anchorTop
      const { offset } = this.vertical
      this.resizeCanvas()
      if (moved) {
        this.anchorTop += moved
        this.scrollVertically(offset + moved)
      } else if (this.vertical.offset === offset) break
    }
    this.readBrackets()
    const { widestColumn } = rows
    // The browser owns the row that it edits until the composition ends.
    if (!this.input.composing || !this.nativeSelection)
      rows.update(text, this.plan, this.textChanged)
    this.textChanged = false
    if (rows.widestColumn !== widestColumn && !this.columns) {
      this.resizeCanvas()
      // The browser only does this after the frame, which would be drawn for the old place.
      this.scrollHorizontally(this.horizontal.offset)
    }
    this.keepPlace()
    if (!this.surface) {
      clearTimeout(this.ahead)
      if (this.isFar) this.ahead = window.setTimeout(() => this.requestRender(), AHEAD_DELAY_MS)
    }
    this.placeRows()
    this.renderBoxes()
    this.blocks.place(
      Math.min(this.preparedFrom, this.vertical.offset - this.height / 2),
      Math.max(this.preparedTo, this.vertical.offset + this.height * 1.5),
      this.vertical.base,
      this.horizontal.offset - this.horizontal.base,
      this.width - this.gutterWidth
    )
    if (this.caretMoved || !this.input.focused) this.blink()
    this.drawSurface()
    if (this.caretMoved) this.input.syncSelection()
    this.caretMoved = this.isTyping = false
    this.scrollListeners.forEach(listener => listener())
    options.onRender?.(performance.now() - start)
  }

  /** Draws again if the glyphs did not fit, which makes room for them. */
  private drawSurface(): void {
    this.surface?.draw(this)
    if (this.surface?.incomplete) this.surface.draw(this)
  }

  /** @internal Whether brackets get colors by their depth, and it is known already. */
  get colorsBrackets(): boolean {
    return this.isDepthKnown
  }

  /**
   * The depth of a bracket depends on all brackets before it. Those are read bit by bit, so that a
   * jump to the end of an enormous file does not wait. Until then, brackets have no colors.
   */
  private readBrackets(): void {
    const { plan, model } = this
    if (!model.language.findBrackets || this.options.bracketColors === false) {
      this.isDepthKnown = false
      return
    }
    const last = plan.length - 1
    const to = model.text.lineStart(plan.lines[last]!) + plan.starts[last]!
    const isKnown = model.text.readBrackets(this.isFar ? PIECES_AFTER_JUMP : PIECES_PER_FRAME, to)
    if (isKnown !== this.isDepthKnown) this.rows.isOutdated = true
    this.isDepthKnown = isKnown
    if (isKnown) return
    const readMore = () => {
      const { text } = this.model
      this.idle = 0
      if (text.readBrackets(PIECES_WHEN_IDLE, Math.min(to, text.length))) this.requestRender()
      else this.idle = window.setTimeout(readMore)
    }
    clearTimeout(this.idle)
    this.idle = window.setTimeout(readMore)
  }

  private checkMarks(): void {
    const { colors, labels } = this.rows
    let versions = 0
    for (let index = 0; index < colors.length; index++) versions += colors[index]!.version
    for (let index = 0; index < labels.length; index++) versions += labels[index]!.version
    if (versions === this.markVersions) return
    this.markVersions = versions
    this.rows.isOutdated = true
  }

  private updateColumns(): void {
    // A hidden view has no width. Its rows stay as they are until it is back.
    if (!this.options.wraps || (!this.width && this.columns)) return
    const space = this.width - this.gutterWidth - this.charWidth
    const columns = Math.max(FEWEST_COLUMNS, Math.floor(space / this.charWidth))
    if (columns === this.columns) return
    const offset = this.vertical.offset - this.anchorTop
    this.columns = columns
    this.brokenLine = -1
    // Every line is measured again once it is visible.
    for (const row of this.rows.all) row.stale = true
    this.layout.reset(this.lineHeight)
    this.anchorAt(this.anchorLine, offset)
    this.restoreScroll()
  }

  private resizeCanvas(): void {
    const { lines, length } = this.model.text
    if (lines !== this.lineCount || !this.gutterWidth) {
      this.lineCount = lines
      const loaded = length ? Math.min(1, length / this.model.document.expectedLength) : 1
      // Never shrinks, because deleting and undoing would move the text back and forth.
      this.digits = Math.max(this.digits, Math.floor(Math.log10(lines / loaded)) + 1)
      const numberWidth = this.options.lineNumbers === false ? 0 : this.digits * this.charWidth
      const gutterWidth =
        this.options.gutter === false
          ? FIELD_PADDING
          : Math.ceil(numberWidth) + ICON_WIDTH + FOLD_WIDTH
      if (gutterWidth !== this.gutterWidth) {
        this.gutterWidth = gutterWidth
        const left = `${gutterWidth}px`
        this.gutter.style.width = this.content.style.left = left
        for (const layer of this.layers) layer.style.left = left
      }
    }
    // Nothing to scroll sideways while the longest line and the caret behind it fit.
    let across = this.gutterWidth + Math.ceil(this.rows.widestColumn * this.charWidth) + CARET_WIDTH
    if (this.options.wraps || across <= this.width) across = 0
    else {
      across += COLUMN_MARGIN * this.charWidth
      const spare = SPARE_COLUMNS * this.charWidth
      if (this.isTyping && this.canvasWidth !== across)
        across =
          this.canvasWidth > across && this.canvasWidth <= across + spare
            ? this.canvasWidth
            : across + spare
      across = Math.ceil(across)
    }
    const top = this.vertical.resize(
      this.layout.height +
        (this.options.scrollBeyondLastLine ? Math.max(0, this.height - this.lineHeight) : 0),
      this.height
    )
    const left = this.horizontal.resize(across, this.width)
    const height = this.vertical.elementSize
    const width = this.horizontal.elementSize
    if (this.canvasHeight !== height) this.canvas.style.height = `${(this.canvasHeight = height)}px`
    if (this.canvasWidth !== width) this.canvas.style.width = `${(this.canvasWidth = width)}px`
    if (top !== null) this.dom.scrollTop = top
    if (left !== null) this.dom.scrollLeft = left
  }

  private scrollToCaret(): void {
    const { text } = this.model
    const { layout, lineHeight } = this
    const topInset = Math.min(Math.max(this.topInset, this.stickyHeight), this.height / 2)
    const head = this.target
    const isCentered = this.revealed >= 0
    this.revealCaret = false
    this.revealed = -1
    const line = text.lineAt(head)
    const from = text.lineStart(line)
    if (this.columns) layout.setRows(line, this.rowCount(line))
    const segment = this.segmentOf(line, head - from)
    const lineTop = layout.topOf(line)
    const top = lineTop + segment * lineHeight
    const { offset } = this.vertical
    const space = this.height - lineHeight
    const isFar = top < offset - this.height || top > offset + this.height * 2
    let newOffset = offset
    if (isFar || isCentered) newOffset = top - space / 2
    else if (top < offset + topInset) newOffset = top - topInset
    else if (top > offset + space) newOffset = top - space
    if (newOffset !== offset) {
      // Lines in between may turn out to be higher, but the caret has to be on the screen.
      this.anchorAt(line, newOffset - lineTop)
    }
    if (this.columns) return

    const length = text.lineEnd(line) - from
    const row = this.rows.get(line)
    const column =
      length > LONGEST_WHOLE_LINE
        ? head - from
        : row && !row.stale
          ? row.columnOf(head - from, this.tabSize)
          : head - from
    const x = column * this.charWidth
    const margin = COLUMN_MARGIN * this.charWidth
    const visible = this.width - this.gutterWidth
    // The line may be longer than any line rendered so far.
    if (column > this.rows.widestColumn) {
      this.rows.widen(column, line)
      this.resizeCanvas()
    }
    const { offset: leftOffset } = this.horizontal
    let newLeft = leftOffset
    if (x < leftOffset + margin) newLeft = x <= visible - margin ? 0 : x - margin
    else if (x > leftOffset + visible - margin) newLeft = x - visible + margin
    this.scrollHorizontally(newLeft)
  }

  /** A place on the canvas. Rows that are far away stay just outside of it. */
  /** @internal */
  onCanvas(top: number): number {
    return Math.max(-this.lineHeight, Math.min(top - this.vertical.base, this.vertical.elementSize))
  }

  private placeRows(): void {
    const { rows, plan, options } = this
    const { all } = rows
    let bottom = 0
    for (let index = 0; index < all.length; index++) {
      const row = all[index]!
      const top = (row.top = this.onCanvas(plan.tops[index]!))
      if (!row.isInPage) continue
      // Rows follow each other in the page, so scrolling only moves the first one.
      const gap = top - bottom
      bottom = top + this.lineHeight
      const left = Math.round((row.firstColumn * this.charWidth - this.horizontal.base) * 64) / 64
      if (gap !== row.gap) row.element.style.marginTop = `${(row.gap = gap)}px`
      if (left !== row.left) row.element.style.marginLeft = `${(row.left = left)}px`
      if (row.isDomDrawn) {
        // It is above the surface, but must not cover the gutter there.
        const hidden = Math.max(0, this.horizontal.offset - this.horizontal.base - left)
        row.element.style.clipPath = hidden ? `inset(0 0 0 ${hidden}px)` : ''
      }
    }
    if (this.surface || options.lineNumbers === false || options.gutter === false) return
    const { text, selection } = this.model
    const active = rows.get(text.lineAt(mainRange(selection).head))
    const { firstVisible, lastVisible } = plan
    const { version } = this.layout
    this.numbers.update(all, firstVisible, lastVisible, this.lineHeight, version, active)
  }

  /** Everything but the text: selections, marks, guides, icons and carets. */
  private renderBoxes(): void {
    const { under, over, carets, icons } = this
    under.start()
    over.start()
    carets.start()
    icons.start()
    if (this.plan.lastVisible >= this.plan.firstVisible) {
      this.placeActiveLine()
      this.placeMarks()
      if (this.options.indentGuides !== false) this.placeGuides()
      this.placeSelection()
      this.placeBracketPair()
      this.placeUnusual()
      if (this.options.whitespace) this.placeWhitespace()
      this.placeFolds()
      const hinted = this.gutterHint && this.rows.get(this.hoveredLine)
      if (hinted) this.placeIcon(this.gutterHint!.paint, this.gutterHint!.icon, hinted)
      const composed = this.input.composed
      if (composed && !this.nativeSelection)
        this.placeRange(composed.from, composed.to, over, PLAIN, this.lineHeight - 3, 1, false)
    }
    under.finish()
    over.finish()
    carets.finish()
    icons.finish()
  }

  private placeActiveLine(): void {
    const { ranges } = this.model.selection
    if (ranges.length > 1 || !isCaret(ranges[0]!) || this.options.activeLine === false) return
    const row = this.rowOf(ranges[0]!.head)
    if (row) this.placeLine(this.under, ACTIVE_LINE, row)
  }

  private placeLine(boxes: Boxes, paint: number, row: Row): void {
    const width = Math.max(this.canvasWidth, this.width)
    boxes.place(paint, -this.gutterWidth, row.top, width, this.lineHeight)
  }

  private placeMarks(): void {
    const { marks, rows, plan, lineHeight, under, over, icons } = this
    const { all } = rows
    const visibleFrom = all[plan.firstVisible]!.from
    const visibleTo = all[plan.lastVisible]!.from + all[plan.lastVisible]!.text.length
    for (let at = 0; at < this.markSets.length; at++) {
      const set = this.markSets[at]!
      if (!set.length) continue
      marks.clear()
      set.collect(visibleFrom, visibleTo, marks)
      for (let index = 0; index < marks.length; index++) {
        const { place, paint, icon } = markStyle(marks.value[index]!)
        const from = marks.from[index]!
        const to = marks.to[index]!
        if (place === 'text') this.placeRange(from, to, under, paint, 0, lineHeight, false)
        else if (place === 'under') {
          const height = paint > 255 ? WAVE_HEIGHT : UNDERLINE_HEIGHT
          this.placeRange(from, to, over, paint, lineHeight - height - 1, height, true)
        } else if (place === 'through')
          this.placeRange(from, to, over, paint, lineHeight / 2, UNDERLINE_HEIGHT, true)
        else
          for (let at = this.firstRowFrom(from); at <= plan.lastVisible; at++) {
            const row = all[at]!
            if (row.from > to) break
            if (place === 'line') this.placeLine(under, paint, row)
            else if (place === 'stripe') icons.place(paint, 0, row.top, STRIPE_WIDTH, lineHeight)
            else if (place === 'seam') {
              const edge = row.from === from ? 0 : lineHeight
              const top = row.top + edge - STRIPE_WIDTH / 2
              icons.place(paint, 0, top, STRIPE_WIDTH * 2, STRIPE_WIDTH)
              break
            } else if (row.from <= from && !row.segment) {
              this.placeIcon(paint, icon ?? '●', row)
              break
            }
          }
      }
    }
  }

  private placeIcon(paint: number, icon: string, row: Row): void {
    this.icons.place(paint, STRIPE_WIDTH + 1, row.top, ICON_WIDTH, this.lineHeight, icon)
  }

  /** The first visible row that shows a position or something behind it. */
  private firstRowFrom(position: number): number {
    const { all } = this.rows
    let low = this.plan.firstVisible
    let high = this.plan.lastVisible
    while (low < high) {
      const middle = (low + high) >> 1
      const row = all[middle]!
      if (row.from + row.text.length < position) low = middle + 1
      else high = middle
    }
    return low
  }

  /** Places a box for the part of a range in each row. */
  private placeRange(
    from: number,
    to: number,
    boxes: Boxes,
    paint: number,
    offset: number,
    height: number,
    showsEmpty: boolean,
    showsBreaks = false
  ): void {
    const { all } = this.rows
    for (let index = this.firstRowFrom(from); index <= this.plan.lastVisible; index++) {
      const row = all[index]!
      if (row.from > to) return
      const rowTo = row.from + row.text.length
      const start = Math.max(from, row.from)
      const end = Math.min(to, rowTo)
      if (end < start) continue
      if (row.isJoined && end > start) {
        const range = this.shapedRange(row, start - row.from)
        range.setEnd(this.nodeAt(row, end - row.from), this.domOffset)
        const left = this.content.getBoundingClientRect().left
        for (const rect of range.getClientRects())
          if (rect.width) boxes.place(paint, rect.left - left, row.top + offset, rect.width, height)
        if (showsBreaks && to > rowTo && row.endsLine)
          boxes.place(
            paint,
            this.xOf(row, row.text.length),
            row.top + offset,
            this.charWidth / 2,
            height
          )
        continue
      }
      const x1 = this.xOf(row, start - row.from, true)
      let x2 = end > start ? this.xOf(row, end - row.from) : x1
      // Shows that the line break is selected too.
      if (showsBreaks && to > rowTo && row.endsLine) x2 += this.charWidth / 2
      // Problems at a single place still have to be visible, but not next to those in the text.
      if (x2 <= x1 && showsEmpty && from === to) x2 = x1 + this.charWidth
      if (x2 > x1) boxes.place(paint, x1, row.top + offset, x2 - x1, height)
    }
  }

  private placeSelection(): void {
    const { rows, plan, carets, lineHeight } = this
    const { ranges } = this.model.selection
    const visibleFrom = rows.all[plan.firstVisible]!.from
    const last = rows.all[plan.lastVisible]!
    const visibleTo = last.from + last.text.length
    // Ranges are sorted, so the first visible one can be found without looking at all of them.
    let index = 0
    for (let high = ranges.length; index < high;) {
      const middle = (index + high) >> 1
      if (rangeTo(ranges[middle]!) < visibleFrom) index = middle + 1
      else high = middle
    }
    for (; index < ranges.length; index++) {
      const range = ranges[index]!
      const from = rangeFrom(range)
      if (from > visibleTo) break
      if (!isCaret(range))
        this.placeRange(from, rangeTo(range), this.under, SELECTION, 0, lineHeight, false, true)
      const { head } = range
      if (head < visibleFrom || head > visibleTo) continue
      const row = this.rowOf(head)
      if (!row) continue
      const x = this.xOf(row, head - row.from)
      const top = row.top
      carets.place(paintOf(CARET, BLINKING), Math.max(0, x - 1), top, CARET_WIDTH, lineHeight)
    }
  }

  /** Frames the bracket next to the caret and the one that it belongs to. */
  private placeBracketPair(): void {
    const { text, selection } = this.model
    const range = mainRange(selection)
    if (!this.model.language.findBrackets || !isCaret(range) || !this.input.focused) return
    const { pair } = this
    // The other one may have come into view.
    const isUnknown = pair && pair.to < 0 && this.endOfView > this.pairSoughtTo
    if (range.head !== this.pairedAt || text !== this.pairedText || isUnknown) {
      this.pairedAt = range.head
      this.pairedText = text
      this.pairSoughtTo = Math.min(text.length, this.endOfView + SOUGHT_AHEAD)
      this.pair = bracketPair(text, range.head, this.pairSoughtTo)
    }
    if (!this.pair) return
    this.placeFrame(this.pair.from)
    if (this.pair.to >= 0) this.placeFrame(this.pair.to)
  }

  /** What is much farther away than this is not looked for, because that could be a lot to read. */
  private get endOfView(): number {
    const { text } = this.model
    const line = this.layout.moveBy(this.plan.lines[this.plan.lastVisible]!, 2)
    return line < text.lines ? text.lineEnd(line) : text.length
  }
  private pairedAt = -1
  private pairedText: Text | undefined
  private pairSoughtTo = 0
  private pair: { readonly from: number; readonly to: number } | undefined

  private placeFrame(position: number): void {
    const { all } = this.rows
    const { firstVisible, lastVisible } = this.plan
    const last = all[lastVisible]!
    if (position < all[firstVisible]!.from || position >= last.from + last.text.length) return
    const paint = paintOf(BRACKET_PAIR, OUTLINE)
    this.placeRange(position, position + 1, this.under, paint, 1, this.lineHeight - 2, false)
  }

  /** Points out characters that nobody could see otherwise. */
  private placeUnusual(): void {
    const { plan, over, lineHeight } = this
    for (let index = plan.firstVisible; index <= plan.lastVisible; index++) {
      const row = this.rows.all[index]!
      const { unusual } = row
      for (let at = 0; at < unusual.length; at++) {
        const offset = unusual[at]!
        const left = this.xOf(row, offset)
        const width = Math.max(3, this.xOf(row, offset + 1) - left)
        over.place(UNUSUAL_PAINT, left, row.top + 2, width, lineHeight - 4)
      }
    }
  }

  /** Shows a dot for every space and an arrow for every tab. */
  private placeWhitespace(): void {
    const { plan, over, lineHeight } = this
    for (let index = plan.firstVisible; index <= plan.lastVisible; index++) {
      const row = this.rows.all[index]!
      const top = row.top
      const { text } = row
      for (let at = 0; at < text.length; at++) {
        const code = text.charCodeAt(at)
        if (code !== 32 && code !== 9) continue
        const from = at
        if (code === 32) while (text.charCodeAt(at + 1) === 32) at++
        const shown = code === 9 ? '→' : '·'.repeat(at + 1 - from)
        over.place(FADED, this.xOf(row, from, true), top, 0, lineHeight, shown)
      }
    }
  }

  /** Vertical lines at each level of indentation. Lines next to each other share theirs. */
  private placeGuides(): void {
    const { plan, under, lineHeight, charWidth } = this
    const { all } = this.rows
    if (this.indentStep < 0) this.indentStep = indentStep(this.model.text, this.tabSize)
    const step = this.indentStep || this.tabSize
    const { guideTops } = this
    let open = 0
    let bottom = 0
    for (let index = plan.firstVisible; index <= plan.lastVisible + 1; index++) {
      const row = index <= plan.lastVisible ? all[index]! : undefined
      let depth = 0
      if (row) {
        // Empty lines continue the guides of the lines around them.
        let next = index
        while (next <= plan.lastVisible && all[next]!.indent < 0 && next < index + 8) next++
        const { indent } = all[Math.min(next, plan.lastVisible)]!
        depth = row.segment ? open : Math.max(0, Math.ceil(indent / step))
      }
      const top = row ? row.top : bottom
      // A block between two lines interrupts the guides.
      const kept = top === bottom ? Math.min(depth, open) : 0
      while (open > kept) {
        open--
        const x = Math.round(open * step * charWidth) - this.horizontal.base
        under.place(GUIDE, x, guideTops[open]!, 1, bottom - guideTops[open]!)
      }
      while (open < depth) guideTops[open++] = top
      bottom = top + lineHeight
    }
    this.placeActiveGuide(step)
  }
  private readonly guideTops: number[] = []
  /** Columns per level in this file, 0 without any, or -1 if that has to be found out. */
  private indentStep = -1

  /** Points out the guide of the block that the caret is in. */
  private placeActiveGuide(step: number): void {
    const { text, selection } = this.model
    const { head } = mainRange(selection)
    // The end of the block may have come into view.
    const isUnknown = this.scopeEnd === text.lines && this.endOfView > this.scopeSoughtTo
    if (head !== this.scopedAt || text !== this.scopedText || isUnknown) {
      this.scopedAt = head
      this.scopedText = text
      this.scopeSoughtTo = Math.min(text.length, Math.max(head, this.endOfView) + SOUGHT_AHEAD)
      this.findScope(head)
    }
    const { scopedLine: line, scopeEnd, layout } = this
    if (line < 0 || layout.isHidden(line + 1)) return
    const top = Math.max(this.preparedFrom, layout.topOf(line + 1))
    const bottom = Math.min(this.preparedTo, layout.topOf(scopeEnd))
    if (bottom <= top) return
    const indent = Math.max(0, columnsOf(text, line, this.tabSize))
    const x = Math.round(Math.ceil(indent / step) * step * this.charWidth) - this.horizontal.base
    this.under.place(GUIDE_ACTIVE, x, this.onCanvas(top), 1, bottom - top)
  }
  private scopedAt = -1
  private scopedText: Text | undefined
  /** First and last line of the block around the caret, if there is more than one between them. */
  private scopedLine = -1
  private scopeEnd = -1
  private scopeSoughtTo = 0

  private findScope(head: number): void {
    const { text, language } = this.model
    this.scopedLine = this.scopeEnd = -1
    if (language.findBrackets) {
      const to = this.scopeSoughtTo
      let from = head
      for (let opener = text.openerBefore(head); opener >= 0; opener = text.openerBefore(opener)) {
        const closer = text.closerAfter(from, to)
        const line = text.lineAt(opener)
        const end = closer < 0 ? text.lines : text.lineAt(closer)
        if (end - line > 1) {
          this.scopedLine = line
          this.scopeEnd = end
          return
        }
        if (closer < 0) return
        from = closer + 1
      }
      return
    }
    const line = text.lineAt(head)
    const header = this.lineAround(line, MOST_GUIDED_LINES)
    if (header < 0) return
    const end = header + 1 + indentedBelow(text, header, line - header + MOST_GUIDED_LINES)
    if (end - header < 2) return
    this.scopedLine = header
    this.scopeEnd = Math.min(end, text.lines - 1)
  }

  private placeFolds(): void {
    if (this.options.folding === false) return
    const { layout, plan, icons, lineHeight } = this
    const { all } = this.rows
    const hoversGutter = this.hoveredLine >= 0
    if (!hoversGutter && !layout.isFolded) return
    const hasBrackets = this.colorsBrackets
    for (let index = plan.firstVisible; index <= plan.lastVisible; index++) {
      const row = all[index]!
      if (row.segment) continue
      const isFolded = layout.hiddenBelow(row.line) > 0
      if (!isFolded) {
        if (!hoversGutter) continue
        const below = all[index + 1]
        const isOpening = hasBrackets
          ? row.isOpening
          : row.indent >= 0 && !!below && below.indent > row.indent
        if (!isOpening) continue
      }
      icons.place(
        isFolded ? PLAIN : FADED,
        this.gutterWidth - FOLD_WIDTH + 3,
        row.top,
        FOLD_WIDTH,
        lineHeight,
        isFolded ? '›' : '⌄'
      )
    }
  }

  /** @internal */
  get showsCaret(): boolean {
    return this.isCaretShown
  }

  /** Shows the caret and starts blinking anew, or stops without focus. */
  private blink(): void {
    this.showCaret(this.input.focused)
    this.caretShownAt = performance.now()
    this.blinkTimer ||= window.setTimeout(this.blinkAgain, CARET_BLINK_MS)
  }

  /** Keys come faster than this, so they do not start a timer each. */
  private readonly blinkAgain = (): void => {
    this.blinkTimer = 0
    if (!this.input.focused) return
    const rest = this.caretShownAt + CARET_BLINK_MS - performance.now()
    if (rest <= 1) {
      this.caretShownAt = performance.now()
      this.showCaret(!this.isCaretShown)
      // Nothing else changed, unless a frame is on its way already.
      if (!this.frame) {
        this.resizeCanvas()
        this.drawSurface()
      }
    }
    this.blinkTimer = window.setTimeout(this.blinkAgain, rest > 1 ? rest : CARET_BLINK_MS)
  }

  /** An animation in CSS would keep the page busy with every frame. */
  private showCaret(isShown: boolean): void {
    if (isShown === this.isCaretShown) return
    this.isCaretShown = isShown
    this.caretLayer.style.visibility = isShown ? '' : 'hidden'
  }

  /** Horizontal place of an offset in a row, in front of labels there or `behind` them. */
  /** @internal */
  xOf(row: Row, offset: number, behind = false): number {
    offset = Math.max(0, Math.min(offset, row.text.length))
    const start = row.firstColumn * this.charWidth
    if (!row.measurable && this.surface && !row.isDomDrawn)
      return start + this.surface.xOf(row, offset) - this.horizontal.base
    if (row.isJoined)
      return (
        this.shapedRange(row, offset).getBoundingClientRect().left -
        this.content.getBoundingClientRect().left
      )
    if (!row.measurable && offset) {
      const range = document.createRange()
      range.setStart(row.element, 0)
      range.setEnd(this.nodeAt(row, offset), this.domOffset)
      return row.left + range.getBoundingClientRect().width
    }
    const column = row.columnOf(offset, this.tabSize, behind)
    return start + column * this.charWidth - this.horizontal.base
  }

  private shapedRange(row: Row, offset: number) {
    const range = document.createRange()
    range.setStart(this.nodeAt(row, offset), this.domOffset)
    return range
  }

  /** Visual movement only affects arrows. Deletion still follows logical order. */
  adjacent(position: number, direction: -1 | 1): number {
    const row = this.rowOf(position)
    if (!row?.isJoined || row.stale || position < row.from || position > row.from + row.text.length)
      return moveByCharacter(this.model.text, position, direction)
    const x = this.shapedRange(row, position - row.from).getBoundingClientRect().left
    const offset = this.visualOffset(row, x, direction)
    return offset < 0
      ? moveByCharacter(
          this.model.text,
          row.from + (direction < 0 ? 0 : row.text.length),
          direction
        )
      : row.from + offset
  }

  /** The positions of mixed runs need not increase from left to right. */
  private visualOffset(row: Row, x: number, direction = 0) {
    let best = Infinity
    let offset = -1
    const range = document.createRange()
    let base = 0,
      pos = 0
    const segments = graphemes(row.text)
    for (const node of row.nodes) {
      while (pos <= base + node.length) {
        const at = pos - base
        range.setStart(node, at)
        range.collapse(true)
        const delta = range.getBoundingClientRect().left - x
        if ((!direction || delta * direction > 0) && Math.abs(delta) < best) {
          best = Math.abs(delta)
          offset = pos
        }
        if (pos === row.text.length) return offset
        pos += segments.containing(pos)!.segment.length
      }
      base += node.length
    }
    return offset
  }

  /** Finds the offset in a row by measuring, for text whose characters differ in width. */
  private closestOffset(row: Row, clientX: number, clientY: number): number {
    if (row.isJoined) {
      const hit = document.caretPositionFromPoint?.(clientX, clientY)
      if (hit && this.rows.holding(hit.offsetNode) === row)
        return this.positionFromDom(hit.offsetNode, hit.offset)! - row.from
      return this.visualOffset(row, clientX)
    }
    const x = clientX - this.content.getBoundingClientRect().left
    let low = 0
    let high = row.text.length
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (this.xOf(row, middle) <= x) low = middle
      else high = middle - 1
    }
    const [from, to] = characterAt(row.text, low)
    return x - this.xOf(row, from) < this.xOf(row, to) - x ? from : to
  }
}

/** Whether the row of a pin comes before another row. A pin at line -1 comes nowhere. */
const isPlacedBefore = (line: number, segment: number, other: number, otherSegment: number) =>
  line >= 0 && other >= 0 && (line < other || (line === other && segment < otherSegment))

/** Characters behind the screen that are searched too, so that few frames of a scroll have to. */
const SOUGHT_AHEAD = 16_384
/** Folding by indentation gives up behind this many lines. */
const MOST_INDENTED_LINES = 10_000
/** This has to be found out whenever the caret moves, so farther than a few screens is too far. */
const MOST_GUIDED_LINES = 300

/** Columns of white space at the start of a line. */
function columnsOf(text: Text, line: number, tabSize: number): number {
  const from = text.lineStart(line)
  const start = text.slice(from, Math.min(text.lineEnd(line), from + 256))
  return columnAt(start, Math.max(0, start.search(/\S/)), tabSize)
}

/** How many comments follow the one in a line, if that is the first of them. */
function commentsBelow(text: Text, line: number, marker: string): number {
  const isComment = (number: number) => {
    if (number < 0 || number >= text.lines) return false
    const from = text.lineStart(number)
    const start = text.slice(from, Math.min(text.lineEnd(number), from + 256))
    return start.trimStart().startsWith(marker)
  }
  if (!isComment(line) || isComment(line - 1)) return 0
  let last = line
  while (isComment(last + 1) && last - line < MOST_INDENTED_LINES) last++
  return last - line
}

/** The lines that a line has below it with more indentation, for languages without brackets. */
function indentedBelow(text: Text, line: number, mostLines = MOST_INDENTED_LINES): number {
  const indent = indentOf(text, line)
  if (indent < 0) return 0
  let last = line
  const end = Math.min(text.lines, line + mostLines)
  for (let next = line + 1; next < end; next++) {
    const inner = indentOf(text, next)
    if (inner < 0) continue
    if (inner <= indent) break
    last = next
  }
  return last - line
}
