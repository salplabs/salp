import { highlightingFor, syntaxTree } from '@codemirror/language'
import { EditorSelection, Facet, type EditorState, type Extension } from '@codemirror/state'
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { highlightTree } from '@lezer/highlight'
import { bracketColorRanges, hasBracketPairColors } from './bracketColors'
import { indentationScopes, indentStepField, treeMarksBrackets } from './codeStructure'
import { scopePathAt } from './scopePath'

/** Default and upper bound for how many header lines stay pinned, outermost first. */
const DEFAULT_STICKY_LINES = 3
const MAX_STICKY_LINES = 5
/** Pinned rows never cover more than this share of the visible editor height. */
const MAX_HEIGHT_SHARE = 1 / 4
/**
 * Scopes shorter than this (header and closer included) are never pinned: the
 * whole scope fits on screen, and pinning it only flashes a row in and out.
 */
const MIN_SCOPE_LINES = 6
/** Pinned rows show at most this much of a header line; minified files have huge ones. */
const MAX_RENDERED_CHARS = 1000
/** Header lines made only of brackets and separators say nothing a row could add. */
const BARE_HEADER = /^[\s{}[\](),:;]*$/

type StickyScope = {
  /** 1-based line of the scope's header. */
  line: number
  /** 1-based line where the scope closes. */
  endLine: number
}

type StickyScopeOptions = {
  /** Most headers returned, outermost first. */
  max?: number
  /** Shortest scope, in lines, worth pinning. */
  minLines?: number
}

function worthPinning(state: EditorState, scope: StickyScope, minLines: number): boolean {
  if (scope.endLine - scope.line + 1 < minLines) return false
  const text = state.doc.line(scope.line).text
  return !BARE_HEADER.test(
    text.length > MAX_RENDERED_CHARS ? text.slice(0, MAX_RENDERED_CHARS) : text
  )
}

/**
 * Headers of the scopes that enclose `line` but started above it. A scope that
 * shares its header line with an outer one (`"a": { "b": {`) keeps the outer
 * header. Short scopes and headers made only of brackets (an array element's
 * lone `{`) are skipped, so pinned rows stay few and informative.
 */
export function stickyScopesAt(
  state: EditorState,
  line: number,
  { max = MAX_STICKY_LINES, minLines = MIN_SCOPE_LINES }: StickyScopeOptions = {}
): StickyScope[] {
  const doc = state.doc
  if (line < 1 || line > doc.lines || max < 1) return []
  const scopes: StickyScope[] = []
  // Grammars without bracket nodes (Molang, mcfunction, contributed languages,
  // plain text) pin the headers of their indentation blocks instead.
  if (!treeMarksBrackets(state)) {
    for (const block of indentationScopes(state, line)) {
      const scope = { line: block.line, endLine: Math.min(block.endLine, doc.lines) }
      if (!worthPinning(state, scope, minLines)) continue
      scopes.push(scope)
      if (scopes.length === max) break
    }
    return scopes
  }
  let previous = 0
  for (const segment of scopePathAt(state, doc.line(line).from)) {
    if (!segment.container) continue
    const header = doc.lineAt(segment.from).number
    if (header >= line) break
    const endLine = doc.lineAt(segment.to).number
    if (endLine < line || header === previous) continue
    previous = header
    const scope = { line: header, endLine }
    if (!worthPinning(state, scope, minLines)) continue
    scopes.push(scope)
    if (scopes.length === max) break
  }
  return scopes
}

/** Where lines sit in the document, in pixels from its top. */
export type StickyGeometry = {
  /** 1-based number of the line drawn at height `y`. */
  lineAt(y: number): number
  /** Height of the top of 1-based line `line`. */
  lineTop(line: number): number
}

/**
 * Fills the pinned rows slot by slot, outermost first. Row `depth` holds the
 * `depth`-th header of the line drawn right under it, so each row depends only
 * on the rows above it: scrolling one pixel never adds a row and then takes
 * it back. The last row slides up as its closing line arrives under it.
 */
export function layoutStickyRows(
  state: EditorState,
  geometry: StickyGeometry,
  top: number,
  lineHeight: number,
  max: number
): { scopes: StickyScope[]; push: number } {
  const scopes: StickyScope[] = []
  if (top <= 0) return { scopes, push: 0 }
  for (let depth = 0; depth < max; depth++) {
    const slot = top + depth * lineHeight
    const chain = stickyScopesAt(state, geometry.lineAt(slot), { max: depth + 1 })
    const next = chain[depth]
    if (!next) break
    let matches = true
    for (let index = 0; index < depth && matches; index++)
      matches = chain[index]!.line === scopes[index]!.line
    if (!matches) break
    const closing = geometry.lineTop(next.endLine)
    if (closing <= slot) break
    scopes.push(next)
    if (closing < slot + lineHeight) return { scopes, push: slot + lineHeight - closing }
  }
  return { scopes, push: 0 }
}

type StickyLayout = {
  scopes: StickyScope[]
  /** How far the last row slides up as its scope's closing line arrives. */
  push: number
  top: number
  width: number
  lineHeight: number
  scrollLeft: number
  gutterWidth: number
  numbers: { left: number; width: number } | null
  font: string | null
}

const MEASURE_KEY = {}

/** Rows allowed for an editor of this height: the setting, within a share of the view. */
export function stickyRowLimit(maxLines: number, viewHeight: number, lineHeight: number): number {
  if (lineHeight <= 0) return 0
  return Math.max(0, Math.min(maxLines, Math.floor((viewHeight * MAX_HEIGHT_SHARE) / lineHeight)))
}

/**
 * Renders a header line with its syntax highlighting and, when `brackets` is
 * set, the editor's bracket pair colors: a bracket wraps its highlighted span
 * the way the editor's mark decoration does, so the same theme rules apply.
 */
export function renderLine(state: EditorState, number: number, brackets = false): HTMLElement {
  const { from } = state.doc.line(number)
  const line = { from, to: Math.min(state.doc.line(number).to, from + MAX_RENDERED_CHARS) }
  const element = document.createElement('div')
  element.className = 'cm-line'
  const marks = brackets ? bracketColorRanges(state, line.from, line.to) : []
  let mark = 0
  const piece = (from: number, to: number, classes: string): Node => {
    const content = state.sliceDoc(from, to)
    if (!classes) return document.createTextNode(content)
    const span = document.createElement('span')
    span.className = classes
    span.textContent = content
    return span
  }
  // Splits `[from, to)` at bracket boundaries; marks and calls both run in document order.
  const emit = (from: number, to: number, classes: string) => {
    for (let pos = from; pos < to;) {
      while (mark < marks.length && marks[mark]!.to <= pos) mark++
      const next = marks[mark]
      if (next && next.from <= pos) {
        const end = Math.min(to, next.to)
        const wrapper = document.createElement('span')
        wrapper.className = next.className
        wrapper.append(piece(pos, end, classes))
        element.append(wrapper)
        pos = end
      } else {
        const end = next ? Math.min(to, next.from) : to
        element.append(piece(pos, end, classes))
        pos = end
      }
    }
  }
  let pos = line.from
  highlightTree(
    syntaxTree(state),
    { style: tags => highlightingFor(state, tags) },
    (from, to, classes) => {
      emit(pos, from, '')
      emit(from, to, classes)
      pos = to
    },
    line.from,
    line.to
  )
  emit(pos, line.to, '')
  if (!element.firstChild) element.append(document.createElement('br'))
  return element
}

/** The bracket color classes of the header lines, in order. */
function bracketSignature(state: EditorState, scopes: readonly StickyScope[]): string {
  let signature = ''
  for (const scope of scopes) {
    const line = state.doc.line(scope.line)
    const to = Math.min(line.to, line.from + MAX_RENDERED_CHARS)
    for (const range of bracketColorRanges(state, line.from, to)) signature += `${range.className} `
    signature += '|'
  }
  return signature
}

const stickyLines = Facet.define<number, number>({
  combine: values => values[0] ?? DEFAULT_STICKY_LINES
})

const stickyPlugin = ViewPlugin.fromClass(
  class {
    readonly dom = document.createElement('div')
    private rows: HTMLElement[] = []
    /** Header lines of the current rows; their text decides when rows rebuild. */
    private pinned: readonly StickyScope[] = []
    private key = ''
    /** Bracket color classes of the pinned rows; an edit anywhere can change them. */
    private brackets = ''
    private bracketsDirty = false
    private font: string | null = null
    private styleDirty = true
    margin = 0
    private readonly onScroll = () => this.schedule()

    constructor(private readonly view: EditorView) {
      this.dom.className = 'cm-salp-sticky'
      this.dom.setAttribute('aria-hidden', 'true')
      this.dom.hidden = true
      // Keep focus and selection in the editor; the click handler moves the cursor.
      this.dom.addEventListener('mousedown', event => event.preventDefault())
      this.dom.addEventListener('click', event => this.reveal(event))
      // The rows sit outside the scroller, so wheel and trackpad scrolling over
      // them would otherwise scroll whatever is behind the editor.
      this.dom.addEventListener(
        'wheel',
        event => {
          if (event.ctrlKey) return
          const scale =
            event.deltaMode === 1
              ? view.defaultLineHeight
              : event.deltaMode === 2
                ? view.scrollDOM.clientHeight
                : 1
          view.scrollDOM.scrollBy(event.deltaX * scale, event.deltaY * scale)
          event.preventDefault()
        },
        { passive: false }
      )
      view.dom.appendChild(this.dom)
      view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true })
      this.schedule()
    }

    update(update: ViewUpdate) {
      if (update.geometryChanged) this.styleDirty = true
      const treeChanged = syntaxTree(update.state) !== syntaxTree(update.startState)
      // Highlighting changes without a text change when a background parse
      // finishes or the theme changes; edits elsewhere keep header colors valid.
      const reconfigured = update.transactions.some(tr => tr.reconfigured)
      if ((treeChanged && !update.docChanged) || reconfigured) this.key = ''
      // An edit to a pinned header line changes its row; edits elsewhere only
      // change its bracket colors (depth above, a deleted closer below), which
      // `write` compares instead of rebuilding the rows on every keystroke.
      if (update.docChanged && this.key) {
        this.bracketsDirty = true
        const doc = update.startState.doc
        for (const scope of this.pinned) {
          if (scope.line > doc.lines) continue
          const line = doc.line(scope.line)
          if (update.changes.touchesRange(line.from, line.to)) {
            this.key = ''
            break
          }
        }
      }
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.geometryChanged ||
        update.heightChanged ||
        treeChanged ||
        reconfigured
      ) {
        this.schedule()
      }
    }

    /** Coalesces scroll events into one read and one write per frame. */
    schedule() {
      this.view.requestMeasure<StickyLayout | null>({
        key: MEASURE_KEY,
        read: view => this.read(view),
        write: layout => this.write(layout)
      })
    }

    private read(view: EditorView): StickyLayout | null {
      const scroller = view.scrollDOM
      const lineHeight = view.defaultLineHeight
      const height = scroller.getBoundingClientRect().top - view.documentTop
      const { doc } = view.state
      const { scopes, push } = layoutStickyRows(
        view.state,
        {
          lineAt: y => doc.lineAt(view.lineBlockAtHeight(y).from).number,
          lineTop: line => view.lineBlockAt(doc.line(line).from).top
        },
        height,
        lineHeight,
        stickyRowLimit(view.state.facet(stickyLines), scroller.clientHeight, lineHeight)
      )
      if (!scopes.length) return null
      const gutters = view.dom.querySelector<HTMLElement>('.cm-gutters')
      const guttersRect = gutters?.getBoundingClientRect()
      const numbersRect = gutters?.querySelector('.cm-lineNumbers')?.getBoundingClientRect()
      let font: string | null = null
      if (this.styleDirty) {
        const style = getComputedStyle(view.contentDOM)
        font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize}/${lineHeight}px ${style.fontFamily}`
      }
      return {
        scopes,
        push,
        top: scroller.offsetTop,
        width: scroller.clientWidth,
        lineHeight,
        scrollLeft: scroller.scrollLeft,
        gutterWidth: guttersRect?.width ?? 0,
        numbers:
          guttersRect && numbersRect
            ? { left: numbersRect.left - guttersRect.left, width: numbersRect.width }
            : null,
        font
      }
    }

    private write(layout: StickyLayout | null) {
      if (!layout) {
        this.margin = 0
        if (!this.dom.hidden) this.dom.hidden = true
        return
      }
      const { scopes, lineHeight } = layout
      const height = Math.max(0, scopes.length * lineHeight - layout.push)
      this.margin = height
      if (layout.font) {
        this.font = layout.font
        this.styleDirty = false
      }
      // Line numbers key the rows; `update` clears the key when a pinned line's text changes.
      let key = `${layout.gutterWidth}:${layout.numbers?.left}`
      for (const scope of scopes) key += `:${scope.line}`
      const brackets = hasBracketPairColors(this.view)
      if (brackets && (this.bracketsDirty || key !== this.key)) {
        const signature = bracketSignature(this.view.state, scopes)
        if (signature !== this.brackets) this.key = ''
        this.brackets = signature
      }
      this.bracketsDirty = false
      if (key !== this.key) {
        this.key = key
        this.pinned = scopes
        this.rows = scopes.map(scope => this.row(scope.line, layout))
        this.dom.replaceChildren(...this.rows)
      }
      const style = this.dom.style
      style.top = `${layout.top}px`
      style.width = `${layout.width}px`
      style.height = `${height}px`
      if (this.font) style.font = this.font
      this.rows.forEach((row, index) => {
        row.style.height = `${lineHeight}px`
        const code = row.lastElementChild as HTMLElement
        ;(code.firstElementChild as HTMLElement).style.transform =
          `translateX(${-layout.scrollLeft}px)`
        row.style.transform =
          index === this.rows.length - 1 && layout.push ? `translateY(${-layout.push}px)` : ''
      })
      if (this.dom.hidden) this.dom.hidden = false
    }

    private row(line: number, layout: StickyLayout): HTMLElement {
      const row = document.createElement('div')
      row.className = 'cm-salp-sticky-row'
      row.dataset.line = String(line)
      const gutter = document.createElement('div')
      gutter.className = 'cm-salp-sticky-gutter'
      gutter.style.width = `${layout.gutterWidth}px`
      if (layout.numbers) {
        // Reuse the line-number gutter's own class so padding follows the theme.
        const numbers = document.createElement('div')
        numbers.className = 'cm-lineNumbers'
        numbers.style.marginLeft = `${layout.numbers.left}px`
        numbers.style.width = `${layout.numbers.width}px`
        const number = document.createElement('div')
        number.className = 'cm-gutterElement'
        number.textContent = String(line)
        numbers.append(number)
        gutter.append(numbers)
      }
      const code = document.createElement('div')
      code.className = 'cm-salp-sticky-code'
      code.style.tabSize = String(this.view.state.tabSize)
      code.append(renderLine(this.view.state, line, hasBracketPairColors(this.view)))
      row.append(gutter, code)
      return row
    }

    private reveal(event: MouseEvent) {
      const row = (event.target as HTMLElement).closest<HTMLElement>('[data-line]')
      const number = Number(row?.dataset.line)
      if (!number || number > this.view.state.doc.lines) return
      const line = this.view.state.doc.line(number)
      const head = line.from + /^\s*/.exec(line.text)![0].length
      this.view.dispatch({
        selection: EditorSelection.cursor(head),
        effects: EditorView.scrollIntoView(line.from, { y: 'start' }),
        userEvent: 'select'
      })
      this.view.focus()
    }

    destroy() {
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll)
      this.dom.remove()
    }
  }
)

/**
 * Pins the header lines of the scopes around the top of the viewport. Rows are
 * rebuilt only when the set of header lines changes; scrolling within a scope
 * only moves them.
 */
export function editorStickyScroll(maxLines = DEFAULT_STICKY_LINES): Extension {
  return [
    stickyLines.of(Math.max(1, Math.min(MAX_STICKY_LINES, Math.round(maxLines)))),
    indentStepField,
    stickyPlugin,
    // Revealed targets land below the pinned headers rather than underneath them.
    EditorView.scrollMargins.of(view => {
      const margin = view.plugin(stickyPlugin)?.margin ?? 0
      return margin ? { top: margin } : null
    })
  ]
}
