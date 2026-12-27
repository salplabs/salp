import { isolateHistory } from '@codemirror/commands'
import { indentService, indentUnit } from '@codemirror/language'
import {
  countColumn,
  EditorSelection,
  EditorState,
  Facet,
  Prec,
  type Extension,
  type SelectionRange
} from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { ExtensionLanguageIndentation } from '@salpland/ide-runtime/protocol'
import { jsoncCommentNewline } from './jsoncCommentIndent'
import { blockValueColumn, bracketContext, bracketScanState, bracketSyntax } from './bracketScan'

/** The indentation unit unless the project uses spaces. Tabs render at the user's configured width. */
export const SALP_INDENT_UNIT = '\t'

const languageIndentation = Facet.define<
  ExtensionLanguageIndentation,
  ExtensionLanguageIndentation | undefined
>({
  combine: values => values[0]
})

/** Opt a contributed language into space indentation independently of tab display width. */
export function contributedIndentation(
  indentation?: ExtensionLanguageIndentation | null,
  lineComment?: string | null
): Extension {
  if (
    !indentation ||
    !Number.isInteger(indentation.width) ||
    indentation.width < 1 ||
    indentation.width > 16
  )
    return []
  return Prec.high([
    indentUnit.of(' '.repeat(indentation.width)),
    languageIndentation.of(indentation),
    indentation.onEnter
      ? bracketSyntax.of({
          ...indentation.onEnter,
          lineComment: lineComment ?? undefined,
          openingSuffixes: indentation.increaseAfter
        })
      : []
  ])
}

const OPENERS = '{[('
const CLOSERS = '}])'

function leadingWhitespace(line: string): string {
  return /^\s*/.exec(line)?.[0] ?? ''
}

/**
 * Express existing indentation in whole units. Other widths (e.g. two-space
 * files where tabs are used) are kept verbatim so new lines still line up with
 * their neighbours.
 */
function normalizeIndent(state: EditorState, ws: string): string {
  const tabSize = Math.max(state.tabSize, 1)
  const columns = countColumn(ws, tabSize)
  if (state.facet(languageIndentation)) return ' '.repeat(columns)
  const unit = state.facet(indentUnit)
  const width = countColumn(unit, tabSize)
  return columns % width === 0 ? unit.repeat(columns / width) : ws
}

/** Indentation of the line holding the bracket at `opener`. */
function openerLineIndent(state: EditorState, opener: number): string {
  return normalizeIndent(state, leadingWhitespace(state.doc.lineAt(opener).text))
}

/**
 * Exact leading whitespace for a line whose first character is a closing
 * bracket at `pos`: the indent of the line holding the matching opener.
 */
function salpCloserIndentText(state: EditorState, pos: number): string {
  const opener = bracketContext(state, pos).openers.at(-1)
  return opener === undefined ? '' : openerLineIndent(state, opener)
}

/**
 * Exact leading whitespace to insert on a new line at `pos`.
 *
 * Indents one tab past the line that opened the innermost bracket. When the
 * previous line is a sibling inside that same bracket (e.g. after `"a": 1,`
 * or `},`), its indent is reused so the new line stays aligned, even in files
 * authored with spaces.
 */
export function salpNewlineIndentText(state: EditorState, pos: number): string {
  const policy = state.facet(languageIndentation)
  const unit = state.facet(indentUnit)
  const context = bracketContext(state, pos)
  const stack = context.openers
  const opener = stack.at(-1)
  if (opener === undefined) {
    if (!policy) return ''
    const line = state.doc.lineAt(pos)
    const before = line.text.slice(0, pos - line.from)
    if (context.literalHeader !== undefined && !state.sliceDoc(pos, line.to).trim()) {
      const { column, width } = context.literalHeader
      return ' '.repeat(column) + (width === undefined ? unit : ' '.repeat(width))
    }
    const code =
      context.commentAt === undefined ? before : state.sliceDoc(line.from, context.commentAt)
    const text = code.trim()
    const comment = state.languageDataAt<{ line?: string }>('commentTokens', pos)[0]?.line
    const increase =
      !context.inString &&
      !context.inLiteral &&
      (!comment || !text.startsWith(comment)) &&
      policy.increaseAfter?.some(suffix => text.endsWith(suffix))
    const indentation = leadingWhitespace(before)
    const prefix = policy.onEnter?.continuePrefix
    if (increase && prefix && !indentation.includes('\t')) {
      return ' '.repeat(blockValueColumn(code, prefix)) + unit
    }
    return normalizeIndent(state, indentation) + (increase ? unit : '')
  }
  const nested = openerLineIndent(state, opener) + unit
  if (pos <= 0) {
    return nested
  }

  // Nearest non-blank line before the insertion point.
  let refLine = state.doc.lineAt(pos - 1)
  let refText = refLine.text.slice(0, pos - refLine.from)
  while (!refText.trim() && refLine.number > 1) {
    refLine = state.doc.line(refLine.number - 1)
    refText = refLine.text
  }
  if (opener >= refLine.from) {
    return nested
  }
  const ws = leadingWhitespace(refText)
  const closers = /^[\]})]*/.exec(refText.slice(ws.length))?.[0].length ?? 0
  if (bracketContext(state, refLine.from + ws.length + closers).openers.length === stack.length) {
    return normalizeIndent(state, ws)
  }
  return nested
}

/** Position of the closing bracket that starts the line at `pos`, if any. */
function leadingCloserAt(state: EditorState, pos: number): number | null {
  const line = state.doc.lineAt(pos)
  if (pos !== line.from) {
    return null
  }
  const start = line.from + leadingWhitespace(line.text).length
  return closingBracket(state, start) ? start : null
}

function closingBracket(state: EditorState, pos: number) {
  const ch = state.sliceDoc(pos, pos + 1)
  if (!ch || !CLOSERS.includes(ch)) return null
  const context = bracketContext(state, pos)
  if (context.inString || context.inLiteral) return null
  const pairs = state.facet(languageIndentation)?.onEnter?.flowBrackets
  if (pairs) {
    const opener = context.openers.at(-1)
    if (opener === undefined || !pairs.includes(state.sliceDoc(opener, opener + 1) + ch)) {
      return null
    }
  }
  return context
}

/**
 * Brace-aware indent service for indentOnInput / indentMore. Lines that start
 * with a closing bracket line up with their opener; others get newline indent.
 */
export function salpIndentService(): Extension {
  return [
    bracketScanState,
    // Editors outside a project have no unit of their own.
    Prec.lowest(indentUnit.of(SALP_INDENT_UNIT)),
    indentService.of((context, pos) => {
      const closer = leadingCloserAt(context.state, pos)
      const text =
        closer === null
          ? salpNewlineIndentText(context.state, pos)
          : salpCloserIndentText(context.state, closer)
      return countColumn(text, context.state.tabSize)
    })
  ]
}

/**
 * What one level inserts, and how wide tabs look.
 *
 * The project decides, not the open file: choosing a style from each buffer
 * makes format on save alternate between spaces and tabs.
 */
export function projectIndentation(spaces: number | null, tabSize: number): Extension {
  return [
    indentUnit.of(spaces === null ? SALP_INDENT_UNIT : ' '.repeat(spaces)),
    EditorState.tabSize.of(tabSize)
  ]
}

/** Continue a manifest-declared prefix at the end of a simple block line. */
function continueLine(state: EditorState, selection: SelectionRange) {
  const policy = state.facet(languageIndentation)
  const rule = policy?.onEnter
  if (!rule || !selection.empty) return null
  const line = state.doc.lineAt(selection.head)
  const prefix = rule.continuePrefix
  const marker = prefix.trimEnd()
  const indent = leadingWhitespace(line.text)
  const body = line.text.slice(indent.length)
  if (
    selection.head !== line.to ||
    !marker ||
    indent.includes('\t') ||
    (body.trimEnd() !== marker && !body.startsWith(prefix))
  )
    return null

  const comment = state.languageDataAt<{ line?: string }>('commentTokens', line.from)[0]?.line
  const context = bracketContext(state, line.to)
  if (context.openers.length || context.inString || context.inLiteral) return null
  const start = bracketContext(state, line.from)
  if (start.inString || start.openers.length) return null
  const code = (
    context.commentAt === undefined
      ? body
      : state.sliceDoc(line.from + indent.length, context.commentAt)
  ).trimEnd()
  if (
    context.literalHeader !== undefined ||
    policy.increaseAfter?.some(suffix => code.endsWith(suffix))
  )
    return null

  // Existing children belong to the current item. Leave their parent in place.
  for (let number = line.number + 1; number <= state.doc.lines; number++) {
    const below = state.doc.line(number).text
    const content = below.trimStart()
    if (!content || (comment && content.startsWith(comment))) continue
    const childIndent = leadingWhitespace(below)
    if (childIndent.length > indent.length) {
      const insert = state.toText(state.lineBreak + normalizeIndent(state, childIndent))
      return {
        changes: { from: line.to, insert },
        range: EditorSelection.cursor(line.to + insert.length)
      }
    }
    break
  }
  if (body.trimEnd() === marker) {
    if (
      state.selection.ranges.some(
        range => range !== selection && range.to >= line.from && range.from <= line.to
      )
    )
      return null
    let outer = ''
    for (let number = line.number - 1; number > 0; number--) {
      const above = state.doc.line(number)
      const text = above.text.trimStart()
      if (!text || (comment && text.startsWith(comment))) continue
      const width = leadingWhitespace(above.text).length
      if (width > indent.length) continue
      const parentContext = bracketContext(state, above.to)
      if (parentContext.inLiteral || parentContext.inString || parentContext.openers.length)
        continue
      const parent = state.sliceDoc(above.from, parentContext.commentAt ?? above.to).trimEnd()
      if (policy.increaseAfter?.some(suffix => parent.endsWith(suffix))) {
        outer = ' '.repeat(Math.min(indent.length, blockValueColumn(parent, prefix)))
        break
      }
      if (width < indent.length) {
        outer = normalizeIndent(state, leadingWhitespace(above.text))
        break
      }
    }
    return {
      changes: { from: line.from, to: line.to, insert: outer },
      range: EditorSelection.cursor(line.from + outer.length)
    }
  }
  const content = code.slice(prefix.length).trimStart()
  if (!content || content === marker || content.startsWith(prefix)) return null
  const insert = state.toText(state.lineBreak + indent + prefix)
  return {
    changes: { from: line.to, insert },
    range: EditorSelection.cursor(line.to + insert.length)
  }
}

/**
 * Enter runs the contributed continuation rule or inserts an indented newline.
 * A closing bracket moved onto its own line aligns with its opener.
 */
export function salpInsertNewlineAndIndent(view: EditorView): boolean {
  return insertNewlineAndIndent(view, true)
}

export function salpInsertPlainNewlineAndIndent(view: EditorView): boolean {
  return insertNewlineAndIndent(view, false)
}

function insertNewlineAndIndent(view: EditorView, smart: boolean): boolean {
  if (view.state.readOnly) {
    return false
  }
  const { state } = view
  let continued = false
  const changes = state.changeByRange(range => {
    const comment = jsoncCommentNewline(state, range)
    if (comment) return comment
    const continuation = smart ? continueLine(state, range) : null
    if (continuation) {
      continued = true
      return continuation
    }

    const from = range.from
    const line = state.doc.lineAt(from)
    let to = range.to
    while (to < line.to && /\s/.test(line.text[to - line.from] ?? '')) {
      to += 1
    }
    let start = from
    if (
      from > line.from &&
      from < line.from + 100 &&
      !/\S/.test(line.text.slice(0, from - line.from))
    ) {
      start = line.from
    }
    const indent = salpNewlineIndentText(state, start)
    const next = state.sliceDoc(to, to + 1)
    const closer = closingBracket(state, to)
    if (closer) {
      const outer = salpCloserIndentText(state, to)
      const opener = closer.openers.at(-1)
      // Cursor directly after the opener: open a blank line between the pair.
      const between =
        opener !== undefined &&
        !/\S/.test(state.sliceDoc(opener + 1, start)) &&
        state.sliceDoc(opener, opener + 1) === OPENERS[CLOSERS.indexOf(next)]
      if (between) {
        return {
          changes: { from: start, to, insert: state.lineBreak + indent + state.lineBreak + outer },
          range: EditorSelection.cursor(start + 1 + indent.length)
        }
      }
      return {
        changes: { from: start, to, insert: state.lineBreak + outer },
        range: EditorSelection.cursor(start + 1 + outer.length)
      }
    }
    return {
      changes: { from: start, to, insert: state.lineBreak + indent },
      range: EditorSelection.cursor(start + 1 + indent.length)
    }
  })
  view.dispatch(
    state.update(changes, {
      scrollIntoView: true,
      userEvent: continued ? 'input.smartEnter' : 'input',
      annotations: continued ? isolateHistory.of('full') : undefined
    })
  )
  return true
}
