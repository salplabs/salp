import { syntaxTree } from '@codemirror/language'
import { RangeSetBuilder, type EditorState, type Extension } from '@codemirror/state'
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate
} from '@codemirror/view'
import { NodeProp, type SyntaxNode, type Tree } from '@lezer/common'
import { bracketScanState, visitBrackets } from './bracketScan'
import { treeMarksBrackets } from './codeStructure'

/**
 * Colors cycle through this many depths, one per theme `editor.brackets`
 * entry (`EDITOR_BRACKET_COLOR_COUNT`; a test keeps the two equal).
 */
export const BRACKET_COLOR_COUNT = 3
const colorClasses = Array.from(
  { length: BRACKET_COLOR_COUNT },
  (_, depth) => `cm-salp-bracket-${depth}`
)
const unmatchedClass = 'cm-salp-bracket-unmatched'
const marks = colorClasses.map(className => Decoration.mark({ class: className }))
const unmatchedMark = Decoration.mark({ class: unmatchedClass })

/**
 * Siblings scanned for a partner bracket after an operand (`a[0]`, `f(x)`,
 * `string[]`), where the partner sits a few nodes away. Bounded so an
 * unclosed bracket in a huge array stays cheap; it is then shown unmatched.
 */
const PARTNER_SCAN = 16

function partners(bracket: SyntaxNode, candidate: SyntaxNode, opening: boolean): boolean {
  const names = candidate.type.prop(opening ? NodeProp.openedBy : NodeProp.closedBy)
  return !!names?.includes(bracket.name)
}

/** Whether the node holding `bracket` also holds its partner on the other side. */
function paired(bracket: SyntaxNode, opening: boolean): boolean {
  const parent = bracket.parent
  if (!parent) return false
  // Objects, arrays and blocks put their brackets first and last.
  const edge = opening ? parent.lastChild : parent.firstChild
  if (edge && edge.from !== bracket.from && partners(bracket, edge, opening)) return true
  let sibling = opening ? bracket.nextSibling : bracket.prevSibling
  for (let steps = 0; sibling && steps < PARTNER_SCAN; steps++) {
    if (partners(bracket, sibling, opening)) return true
    sibling = opening ? sibling.nextSibling : sibling.prevSibling
  }
  return false
}

/** Whether `node` has an open bracket before `pos` whose pair is still open there. */
function opensBefore(node: SyntaxNode, inner: SyntaxNode | null, pos: number): boolean {
  const first = node.firstChild
  if (!first || first.from >= pos) return false
  if (first.type.prop(NodeProp.closedBy)) return true
  // Brackets after an operand: look back from the child that holds `pos`.
  let sibling = inner ? inner.prevSibling : node.childBefore(pos)
  for (let steps = 0; sibling && steps < PARTNER_SCAN; steps++) {
    if (sibling.type.prop(NodeProp.openedBy)) return false
    if (sibling.type.prop(NodeProp.closedBy)) return true
    sibling = sibling.prevSibling
  }
  return false
}

/** Open brackets before `pos` whose pair is still open there. */
function depthAt(tree: Tree, pos: number): number {
  let depth = 0
  let inner: SyntaxNode | null = null
  for (let node: SyntaxNode | null = tree.resolve(pos, 1); node; node = node.parent) {
    if (opensBefore(node, inner, pos)) depth++
    inner = node
  }
  return depth
}

/**
 * Bracket tokens in `[from, to)` with their nesting depth and whether the
 * syntax tree pairs them. Brackets come from the grammar's
 * `closedBy`/`openedBy` props, so brackets inside strings and comments are
 * never tokens and never colored. One walk up from `from` seeds the depth;
 * one tree iteration over the range does the rest. A stray closer leaves the
 * depth alone, so one typo does not recolor everything after it.
 */
export function bracketDepths(
  state: EditorState,
  from: number,
  to: number,
  visit: (from: number, to: number, depth: number, matched: boolean) => void
): void {
  const tree = syntaxTree(state)
  let depth = depthAt(tree, from)
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.from < from) return
      const type = node.type
      if (type.prop(NodeProp.closedBy)) {
        visit(node.from, node.to, depth, paired(node.node, true))
        depth++
        return false
      }
      if (type.prop(NodeProp.openedBy)) {
        const matched = paired(node.node, false)
        if (matched) depth = Math.max(0, depth - 1)
        visit(node.from, node.to, depth, matched)
        return false
      }
      return undefined
    }
  })
}

/**
 * Colored brackets in `[from, to)` in document order, with their color slot
 * (`null` for an unmatched bracket). Requires {@link bracketPairColors}'s state.
 */
function visitBracketColors(
  state: EditorState,
  from: number,
  to: number,
  visit: (from: number, to: number, color: number | null) => void
): void {
  if (treeMarksBrackets(state))
    bracketDepths(state, from, to, (start, end, depth, matched) =>
      visit(start, end, matched ? depth % BRACKET_COLOR_COUNT : null)
    )
  // Without a grammar the scanner cannot tell prose like `1)` from a typo,
  // so a closer with nothing open stays uncolored rather than flagged.
  else
    visitBrackets(state, from, to, (position, depth, opening, partner) => {
      if (opening || partner !== null) visit(position, position + 1, depth % BRACKET_COLOR_COUNT)
    })
}

/** Bracket color classes in `[from, to)`, matching what the editor paints, for read-only copies of lines. */
export function bracketColorRanges(
  state: EditorState,
  from: number,
  to: number
): { from: number; to: number; className: string }[] {
  const ranges: { from: number; to: number; className: string }[] = []
  visitBracketColors(state, from, to, (start, end, color) =>
    ranges.push({
      from: start,
      to: end,
      className: color === null ? unmatchedClass : colorClasses[color]!
    })
  )
  return ranges
}

function build(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  for (const { from, to } of view.visibleRanges)
    visitBracketColors(view.state, from, to, (start, end, color) =>
      builder.add(start, end, color === null ? unmatchedMark : marks[color]!)
    )
  return builder.finish()
}

const colorsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = build(view)
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.transactions.some(tr => tr.reconfigured) ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      )
        this.decorations = build(update.view)
    }
  },
  { decorations: plugin => plugin.decorations }
)

/** Whether bracket pair colors are active in `view`. */
export function hasBracketPairColors(view: EditorView): boolean {
  return view.plugin(colorsPlugin) !== null
}

/**
 * Colors matching bracket pairs by depth, for the visible ranges only: from
 * the syntax tree where the grammar marks brackets, otherwise from the shared
 * incremental text scan, so every language gets colors.
 */
export function bracketPairColors(): Extension {
  return [bracketScanState, colorsPlugin]
}
