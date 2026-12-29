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
  /** Whether the DOM shows the rows. */
  readonly inPage: boolean
  paint(row: Row, runs: TokenRuns): void
  /** Forgets what a row shows, so the next paint writes it again. */
  clear(row: Row): void
}

const ROW_CLASS = 'salp-code-row'
const ROLE_CLASSES = TOKEN_ROLES.map(role => `salp-code-${role}`)
const ROLE_COLORS = TOKEN_ROLES.map(
  (role, index) => `var(--salp-code-${index === PLAIN ? 'punctuation' : role})`
)

export const TOKEN_CSS = ROLE_CLASSES.map((name, role) => `.${name}{color:${ROLE_COLORS[role]!}}`)
  .slice(1)
  .join('')

/**
 * Writes rows to the DOM. A row whose characters are all equally wide stays a single text node, and
 * a gradient behind it that only the letters let through has the colors, so the page has a tenth of
 * the elements to lay out. Custom highlights would do as well, but browsers go through all
 * highlighted ranges of the page again whenever one of them changes.
 *
 * In other rows, tokens are elements. Most lines of a file have similar tokens, so it reuses the
 * nodes and only writes the runs whose text or role differs, without reading from the DOM.
 */
export class SpanPainter implements Painter {
  readonly inPage = true

  /** Touch devices show their own selection, which needs letters that have their color themselves. */
  constructor(private readonly usesGradients: boolean) {}

  paint(row: Row, runs: TokenRuns): void {
    runs.joinSpaces(row.text)
    const { element, nodes, painted, text } = row
    if (!runs.length) {
      this.clear(row)
      element.append(document.createElement('br'))
      return
    }
    const hasLabels = row.labels.length > 0
    const isGradient = this.usesGradients && row.measurable && !row.hasTabs && !hasLabels
    if (isGradient !== row.isGradient || hasLabels || row.hasPaintedLabels) this.clear(row)
    row.hasPaintedLabels = hasLabels
    row.isGradient = isGradient
    if (!painted.length) element.textContent = ''
    if (isGradient) paintGradient(row, runs)
    else paintSpans(row, runs)
    nodes.length = isGradient ? 1 : runs.length
    painted.copy(runs)
    row.paintedText = text
  }

  clear(row: Row): void {
    row.painted.reset()
    row.nodes.length = 0
    row.paintedText = ''
    row.element.textContent = ''
    if (!row.isGradient) return
    row.isGradient = false
    row.element.className = ROW_CLASS
    row.element.style.backgroundImage = ''
  }
}

function paintGradient(row: Row, { data, length }: TokenRuns): void {
  const { element, nodes, painted, text } = row
  if (!painted.length) element.append((nodes[0] = document.createTextNode(text)))
  else if (text !== row.paintedText) nodes[0]!.data = text
  const last = length - 1
  const role = runRole(data[last]!)
  // Where the last run ends makes no difference.
  let isSame = painted.length === length && runRole(painted.data[last]!) === role
  for (let index = 0; isSame && index < last; index++) isSame = painted.data[index] === data[index]
  if (isSame) return
  let image = ''
  for (let index = 0; index < last; index++) {
    const color = ROLE_COLORS[runRole(data[index]!)]!
    const end = runEnd(data[index]!)
    image += `${color} 0 ${end}ch,`
  }
  element.className = `${ROW_CLASS} ${last ? 'salp-code-gradient' : ROLE_CLASSES[role]!}`
  element.style.backgroundImage = image && `linear-gradient(90deg,${image}${ROLE_COLORS[role]!} 0)`
}

function paintSpans(row: Row, runs: TokenRuns): void {
  const { element, nodes, painted, paintedText, text } = row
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
        let at = oldTo - oldFrom === to - from ? from : to + 1
        while (at < to && text.charCodeAt(at) === paintedText.charCodeAt(oldFrom + at - from)) at++
        if (at !== to) node.data = text.slice(from, to)
      } else {
        const outer = oldRole === PLAIN ? node : node.parentElement!
        outer.replaceWith(create(row, index, from, to, role))
      }
      oldFrom = oldTo
    } else element.append(create(row, index, from, to, role))
    from = to
  }
  for (let index = painted.length - 1; index >= runs.length; index--) element.lastChild!.remove()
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
