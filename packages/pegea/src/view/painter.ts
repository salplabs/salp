import { AFTER_LABEL, PLAIN, runEnd, runRole, TOKEN_ROLES, TokenRuns } from '../language/tokens'
import { colorVariable } from './palette'
import type { Row } from './row'

/** Writes the text of rows and colors its syntax. */
export interface Painter {
  /** Whether the DOM shows the rows. */
  readonly inPage: boolean
  paint(row: Row, runs: TokenRuns): void
  /** Forgets what a row shows, so the next paint writes it again. */
  clear(row: Row): void
}

/** What a row consists of. Labels are only written anew, never updated. */
const SPANS = 0
const GRADIENT = 1
const LABELED = 2

const ROLE_CLASSES = TOKEN_ROLES.map(role => `pegea-${role}`)
const ROLE_VARIABLES = TOKEN_ROLES.map((_, role) => colorVariable(role))
const ROLE_COLORS = ROLE_VARIABLES.map(name => `var(${name})`)

export const TOKEN_CSS = ROLE_VARIABLES.map(
  (name, role) =>
    `.${ROLE_CLASSES[role]!}{color:var(${name});font-style:var(${name}-style,normal);font-weight:var(${name}-weight,normal);letter-spacing:calc(var(--pegea-cell,1ch) - 1ch)}`
).join('')

/** Bits used by both painters. A glyph atlas only needs tables for the faces it sees. */
export function readFaces(style: CSSStyleDeclaration, faces: Uint8Array): number {
  let styled = 0
  for (let i = 1; i < ROLE_VARIABLES.length; i++) {
    const name = ROLE_VARIABLES[i]!
    const weight = style.getPropertyValue(name + '-weight').trim()
    faces[i] =
      Number(weight === 'bold' || weight === '700') |
      (style.getPropertyValue(name + '-style').trim() === 'italic' ? 2 : 0)
    if (faces[i]) styled |= 1 << i
  }
  return styled
}

function usesFace(mask: number, runs: TokenRuns) {
  for (let i = 0; i < runs.length; i++) if (mask & (1 << runRole(runs.data[i]!))) return true
  return false
}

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
  constructor(
    private readonly usesGradients: boolean,
    private readonly fonts?: { styled: number }
  ) {}

  paint(row: Row, runs: TokenRuns): void {
    runs.joinSpaces(row.text)
    const { element, painted, text } = row
    if (!runs.length) {
      this.clear(row)
      element.append(document.createElement('br'))
      return
    }
    const look = row.labels.length
      ? LABELED
      : this.usesGradients &&
          row.measurable &&
          !row.hasTabs &&
          (!this.fonts?.styled || !usesFace(this.fonts.styled, runs))
        ? GRADIENT
        : SPANS
    if (look !== row.look || look === LABELED) {
      this.clear(row)
      row.look = look
      element.classList.toggle('pegea-gradient', look === GRADIENT)
      if (look !== GRADIENT) element.style.backgroundImage = ''
    }
    if (look === GRADIENT) paintGradient(row, runs)
    else paintSpans(row, runs)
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

// Adjacent rows often differ only in the characters. Share the latest
// gradient declaration without retaining a row, its text or resolved colors.
const pattern = new TokenRuns()
let gradient = ''

function paintGradient({ element, nodes, painted, text, paintedText }: Row, runs: TokenRuns): void {
  if (!painted.length) {
    element.textContent = text
    nodes[0] = element.firstChild as globalThis.Text
  } else if (text !== paintedText) nodes[0]!.data = text
  const { data, length } = runs
  const last = length - 1
  const color = ROLE_COLORS[runRole(data[last]!)]!
  // Where the last run ends makes no difference.
  let isSame = painted.length === length && runRole(painted.data[last]!) === runRole(data[last]!)
  for (let index = 0; isSame && index < last; index++) isSame = painted.data[index] === data[index]
  if (isSame) return
  let image = gradient
  if (!pattern.equals(runs)) {
    image = 'linear-gradient(90deg,'
    for (let index = 0; index < last; index++)
      image += `${ROLE_COLORS[runRole(data[index]!)]!} 0 ${runEnd(data[index]!)}ch,`
    image += `${color} 0,${color} 0)`
    if (length <= 64) {
      gradient = image
      pattern.copy(runs)
    }
  }
  // Identical inline declarations can share the browser's parsed style on new rows.
  if (!element.hasAttribute('style'))
    element.setAttribute('style', `margin: 0px; background-image: ${image};`)
  else element.style.backgroundImage = image
}

function paintSpans(row: Row, runs: TokenRuns): void {
  const { element, nodes, painted, paintedText, text } = row
  if (!painted.length) element.textContent = ''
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
  nodes.length = runs.length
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
  if (swatch) span.style.setProperty('--pegea-swatch', swatch)
}
