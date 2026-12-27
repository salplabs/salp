import { syntaxTree } from '@codemirror/language'
import { RangeSetBuilder, type EditorState, type Extension } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import { NodeProp, type SyntaxNode } from '@lezer/common'
import {
  blankLevel,
  indentationScopes,
  indentStep,
  indentStepField,
  lineLevel,
  treeMarksBrackets
} from './codeStructure'

/** Bracketed block around the cursor; its guide is highlighted on the lines inside it. */
type ActiveIndentScope = {
  /** 1-based line holding the open bracket. */
  startLine: number
  /** 1-based line holding the close bracket. */
  endLine: number
  /** Guide index (0-based indent level) of the block's header line. */
  level: number
}

/**
 * Guide count for each line in `[fromLine, toLine]`. One pass; a run of blank
 * lines reuses the levels found around it instead of rescanning per line.
 */
export function indentLevels(state: EditorState, fromLine: number, toLine: number): number[] {
  const { doc } = state
  const unit = indentStep(state)
  const levels: number[] = []
  let blankRun = 0
  let before: number | null = null
  for (let number = fromLine; number <= toLine; number++) {
    const level = lineLevel(doc.line(number).text, state.tabSize, unit)
    if (level === null) {
      blankRun++
      continue
    }
    if (blankRun) {
      const above = before ?? blankLevel(doc, number - blankRun, state.tabSize, unit)
      const fill = Math.max(above, level)
      for (; blankRun; blankRun--) levels.push(fill)
    }
    levels.push(level)
    before = level
  }
  if (blankRun) {
    const first = toLine - blankRun + 1
    const fill = blankLevel(doc, first, state.tabSize, unit)
    for (; blankRun; blankRun--) levels.push(before === null ? fill : Math.max(before, fill))
  }
  return levels
}

/**
 * Innermost bracketed node spanning several lines around `pos`; by
 * indentation in languages whose grammar has no bracket nodes.
 */
export function activeIndentScope(state: EditorState, pos: number): ActiveIndentScope | null {
  const { doc } = state
  if (!treeMarksBrackets(state)) {
    const [scope] = indentationScopes(state, doc.lineAt(pos).number, true)
    return scope && scope.endLine - scope.line >= 2
      ? { startLine: scope.line, endLine: scope.endLine, level: scope.level }
      : null
  }
  const unit = indentStep(state)
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 0);
    node;
    node = node.parent
  ) {
    const open = node.firstChild,
      close = node.lastChild
    if (!open || !close || open === close) continue
    if (!open.type.prop(NodeProp.closedBy) || !close.type.prop(NodeProp.openedBy)) continue
    const startLine = doc.lineAt(open.from).number
    const endLine = doc.lineAt(close.from).number
    if (endLine - startLine < 2) continue
    const header = doc.line(startLine).text
    return {
      startLine,
      endLine,
      level: lineLevel(header, state.tabSize, unit) ?? 0
    }
  }
  return null
}

const lineDecorations = new Map<string, Decoration>()
/** Shared instances per (levels, active guide), so unchanged lines diff as equal. */
function guideDecoration(levels: number, active: number | null): Decoration {
  const key = `${levels}:${active}`
  let decoration = lineDecorations.get(key)
  if (!decoration) {
    decoration = Decoration.line({
      class: active === null ? 'cm-salp-guides' : 'cm-salp-guides cm-salp-guides-active',
      attributes: {
        style:
          active === null
            ? `--salp-guides:${levels}`
            : `--salp-guides:${levels};--salp-guide-active:${active}`
      }
    })
    lineDecorations.set(key, decoration)
  }
  return decoration
}

function sameScope(left: ActiveIndentScope | null, right: ActiveIndentScope | null) {
  return (
    left === right ||
    (!!left &&
      !!right &&
      left.startLine === right.startLine &&
      left.endLine === right.endLine &&
      left.level === right.level)
  )
}

function build(view: EditorView, active: ActiveIndentScope | null): DecorationSet {
  const { state } = view
  const { doc } = state
  const builder = new RangeSetBuilder<Decoration>()
  let last = 0
  for (const range of view.visibleRanges) {
    const fromLine = Math.max(doc.lineAt(range.from).number, last + 1)
    const toLine = doc.lineAt(range.to).number
    if (fromLine > toLine) continue
    const levels = indentLevels(state, fromLine, toLine)
    for (let number = fromLine; number <= toLine; number++) {
      const count = levels[number - fromLine]!
      const highlighted =
        active && number > active.startLine && number < active.endLine && count > active.level
          ? active.level
          : null
      if (count > 0)
        builder.add(
          doc.line(number).from,
          doc.line(number).from,
          guideDecoration(count, highlighted)
        )
    }
    last = toLine
  }
  return builder.finish()
}

const guidesPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    private active: ActiveIndentScope | null
    constructor(view: EditorView) {
      this.active = activeIndentScope(view.state, view.state.selection.main.head)
      this.decorations = build(view, this.active)
    }
    update(update: ViewUpdate) {
      const treeChanged = syntaxTree(update.state) !== syntaxTree(update.startState)
      // The unit changes on its own after a reload or document switch re-detects indentation.
      const unitChanged = indentStep(update.state) !== indentStep(update.startState)
      let rebuild = update.docChanged || update.viewportChanged || treeChanged || unitChanged
      if (rebuild || update.selectionSet) {
        const active = activeIndentScope(update.state, update.state.selection.main.head)
        if (!sameScope(active, this.active)) {
          this.active = active
          rebuild = true
        }
      }
      if (rebuild) this.decorations = build(update.view, this.active)
    }
  },
  { decorations: plugin => plugin.decorations }
)

/**
 * Indent guides drawn as a background on visible lines, plus a highlighted
 * guide for the bracketed block around the cursor. Guides are sized in `ch`,
 * so no layout is measured and wrapped lines keep their guides.
 */
export function indentGuides(): Extension {
  return [
    indentStepField,
    guidesPlugin,
    EditorView.contentAttributes.of(view => ({
      style: `--salp-indent-unit:${indentStep(view.state)}ch`
    }))
  ]
}
