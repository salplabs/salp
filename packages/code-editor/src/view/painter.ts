import {
  AFTER_LABEL,
  PLAIN,
  runEnd,
  runRole,
  TOKEN_ROLES,
  type TokenRuns
} from '../language/tokens'
import type { Row } from './row'

/** Writes the text of rows and colors its syntax. */
export interface Painter {
  /** Whether a row stays one text node that an IME can edit while the row is painted. */
  readonly keepsNodes: boolean
  /** Whether the page shows the rows. Otherwise, only those that hold the selection are in it. */
  readonly inPage: boolean
  /** While `composing`, the browser's changes to the row's nodes are left as they are. */
  paint(row: Row, runs: TokenRuns, composing: boolean): void
  /** Forgets what a row shows, so the next paint writes it again. */
  clear(row: Row): void
}

const roleClass = (role: number) => `salp-code-${TOKEN_ROLES[role]!}`
const ROLE_CLASSES = TOKEN_ROLES.map((_, role) => roleClass(role))

export const TOKEN_CSS = ROLE_CLASSES.slice(1)
  .map(name => `.${name}{color:var(--${name})}::highlight(${name}){color:var(--${name})}`)
  .join('')

/** Makes a row a single text node, without touching nodes that already show the text. */
function writeText({ element, text }: Row, composing: boolean): globalThis.Text {
  const { firstChild, childNodes } = element
  if (firstChild instanceof Text) {
    // An empty row needs a line break to hold the caret.
    const isIntact = childNodes.length === (text ? 1 : 2)
    if (firstChild.data === text && (isIntact || composing)) return firstChild
    if (isIntact) {
      firstChild.data = text
      return firstChild
    }
  }
  const node = document.createTextNode(text)
  element.replaceChildren(node, ...(text ? [] : [document.createElement('br')]))
  return node
}

/**
 * Colors ranges of text without adding elements, so a row stays a single text node.
 * All editors of a page share one highlight per role.
 */
class HighlightPainter implements Painter {
  readonly keepsNodes = true
  readonly inPage = true
  private readonly spans = new SpanPainter()
  /** By role. */
  private readonly highlights = ROLE_CLASSES.map((name, role) => {
    const highlight = new Highlight()
    if (role !== PLAIN) CSS.highlights.set(name, highlight)
    return highlight
  })

  paint(row: Row, runs: TokenRuns, composing: boolean): void {
    // A label splits the text, which spans can do as well.
    if (row.labels.length || row.hasPaintedLabels) {
      if (composing) return
      this.clear(row)
      if (row.labels.length) return this.spans.paint(row, runs)
      row.hasPaintedLabels = false
    }
    const node = writeText(row, composing)
    const { ranges, painted } = row
    const isSameNode = row.nodes[0] === node
    row.nodes[0] = node
    let from = 0
    let oldFrom = 0
    for (let index = 0; index < runs.length; index++) {
      const run = runs.data[index]!
      const old = index < painted.length ? painted.data[index]! : -1
      if (run !== old || from !== oldFrom || !isSameNode) {
        this.remove(ranges, index, old)
        const role = runRole(run)
        if (role !== PLAIN) {
          const range = new StaticRange({
            startContainer: node,
            startOffset: from,
            endContainer: node,
            endOffset: runEnd(run)
          })
          this.highlights[role]!.add(range)
          ranges[index] = range
        }
      }
      from = runEnd(run)
      oldFrom = runEnd(old)
    }
    for (let index = runs.length; index < painted.length; index++)
      this.remove(ranges, index, painted.data[index]!)
    painted.copy(runs)
  }

  clear({ ranges, painted, nodes }: Row): void {
    for (let index = 0; index < painted.length; index++)
      this.remove(ranges, index, painted.data[index]!)
    painted.reset()
    nodes.length = 0
  }

  private remove(ranges: (AbstractRange | null)[], index: number, run: number): void {
    const range = ranges[index]
    if (range) this.highlights[runRole(run)]!.delete(range)
    ranges[index] = null
  }
}

/**
 * Wraps tokens in elements. Most lines of a file have similar tokens, so it reuses the nodes and
 * only writes the runs whose text or role differs, without reading anything back from the page.
 */
class SpanPainter implements Painter {
  readonly keepsNodes = false
  readonly inPage = true

  paint(row: Row, runs: TokenRuns): void {
    if (row.labels.length || row.hasPaintedLabels) this.clear(row)
    row.hasPaintedLabels = row.labels.length > 0
    const { element, nodes, painted, paintedText, text } = row
    if (!runs.length) {
      this.clear(row)
      element.append(document.createElement('br'))
      return
    }
    if (!painted.length) element.textContent = ''
    // Runs that lie in the shared start or end of both texts have not changed.
    const shorter = Math.min(text.length, paintedText.length)
    let start = 0
    while (start < shorter && text.charCodeAt(start) === paintedText.charCodeAt(start)) start++
    const grown = text.length - paintedText.length
    let end = text.length
    while (
      end > start &&
      end - grown > start &&
      text.charCodeAt(end - 1) === paintedText.charCodeAt(end - grown - 1)
    )
      end--
    let from = 0
    let oldFrom = 0
    for (let index = 0; index < runs.length; index++) {
      const run = runs.data[index]!
      const to = runEnd(run)
      const role = runRole(run)
      if (index < painted.length) {
        const old = painted.data[index]!
        const oldTo = runEnd(old)
        const oldRole = runRole(old)
        const node = nodes[index]!
        if ((role === PLAIN) === (oldRole === PLAIN)) {
          if (role !== oldRole) node.parentElement!.className = ROLE_CLASSES[role]!
          const isSame =
            (to <= start && from === oldFrom && to === oldTo) ||
            (from >= end && from === oldFrom + grown && to === oldTo + grown)
          if (!isSame) {
            const part = text.slice(from, to)
            if (oldTo - oldFrom !== to - from || !paintedText.startsWith(part, oldFrom))
              node.data = part
          }
        } else {
          const outer = oldRole === PLAIN ? node : node.parentElement!
          outer.replaceWith(create(row, index, from, to, role))
        }
        oldFrom = oldTo
      } else element.append(create(row, index, from, to, role))
      from = to
    }
    for (let index = painted.length - 1; index >= runs.length; index--) element.lastChild!.remove()
    nodes.length = runs.length
    painted.copy(runs)
    row.paintedText = text
  }

  clear(row: Row): void {
    row.painted.reset()
    row.nodes.length = 0
    row.paintedText = ''
    row.element.textContent = ''
  }
}

function create(row: Row, index: number, from: number, to: number, role: number): Node {
  const node = (row.nodes[index] = document.createTextNode(row.text.slice(from, to)))
  if (role === PLAIN) return node
  const span = document.createElement('span')
  span.className = ROLE_CLASSES[role & ~AFTER_LABEL]!
  span.append(node)
  if (role & AFTER_LABEL) addLabels(row, from, span)
  return span
}

/** Shows labels in front of a run, but keeps them out of the text that the page can select. */
function addLabels({ labels, labelOffsets }: Row, offset: number, span: HTMLElement): void {
  const here = labels.filter((_, index) => labelOffsets[index] === offset)
  span.dataset.label = here.map(({ text }) => text).join('')
  const swatch = here.find(label => label.swatch)?.swatch
  if (swatch) span.style.setProperty('--salp-code-swatch', swatch)
}

/** Keeps the tokens for a surface that draws them. The page only gets the text, for the IME. */
export class SurfacePainter implements Painter {
  readonly keepsNodes = true
  readonly inPage = false

  paint(row: Row, runs: TokenRuns, composing: boolean): void {
    if (row.element.parentNode) row.nodes[0] = writeText(row, composing)
    row.painted.copy(runs)
    row.prepared = 0
  }

  clear({ painted, nodes, element }: Row): void {
    painted.reset()
    nodes.length = 0
    element.textContent = ''
  }
}

export type PaintMode = 'highlights' | 'spans'

let highlightPainter: HighlightPainter | undefined

export const supportsHighlights = () => typeof CSS !== 'undefined' && 'highlights' in CSS

/**
 * Highlights take less script time and leave the row to the IME. But for every line it paints,
 * WebKit compares all highlighted ranges, which drops frames with a screen full of tokens. That is
 * fixed in WebKit 324157@main (https://bugs.webkit.org/show_bug.cgi?id=323171); use highlights
 * there too once the versions we ship on have it.
 */
export function defaultPaintMode(): PaintMode {
  const isWebKit = /AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent)
  return supportsHighlights() && !isWebKit ? 'highlights' : 'spans'
}

export function createPainter(mode: PaintMode = defaultPaintMode()): Painter {
  if (mode === 'spans' || !supportsHighlights()) return new SpanPainter()
  return (highlightPainter ??= new HighlightPainter())
}
