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
  .map(name => `.${name}{color:var(--${name})}`)
  .join('')

/** Makes a row a single text node, without touching nodes that already show the text. */
export function writeText({ element, text }: Row, composing: boolean): globalThis.Text {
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
 * Wraps tokens in elements. Custom highlights would leave the row a single text node, but browsers
 * go through all highlighted ranges of the page again whenever one of them changes. Most lines of
 * a file have similar tokens, so it reuses the nodes and only writes the runs whose text or role
 * differs, without reading anything back from the page.
 */
export class SpanPainter implements Painter {
  readonly keepsNodes = false
  readonly inPage = true

  paint(row: Row, runs: TokenRuns): void {
    runs.joinSpaces(row.text)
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

/** @internal */
export const isWebKit = (): boolean =>
  /AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent)
