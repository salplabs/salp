import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, type EditorState, type SelectionRange } from '@codemirror/state'
import { jsoncLanguage } from './languageSupport'

/** Continue JSONC block comments before applying the editor's brace indentation. */
export function jsoncCommentNewline(state: EditorState, range: SelectionRange) {
  // Resolve the host comment rather than the transformer tree mounted in its
  // body. Comment continuation still belongs to JSONC inside that language.
  const comment = ensureSyntaxTree(state, range.to)?.resolve(range.from, -1)
  if (comment?.name !== 'BlockComment' || range.from < comment.from + 2) return null
  if (!jsoncLanguage.isActiveAt(state, comment.from, 1)) return null

  const closed = state.sliceDoc(comment.to - 2, comment.to) === '*/'
  if (range.to > comment.to - (closed ? 2 : 0)) return null

  const line = state.doc.lineAt(range.from)
  const openerLine = state.doc.lineAt(comment.from)
  const opening = line.from === openerLine.from
  const baseIndent = /^[\t ]*/.exec(openerLine.text)![0]
  const starIndent = !opening
    ? /^([\t ]*)\*(?!\/)/.exec(line.text.slice(0, range.from - line.from))?.[1]
    : undefined
  const indent = starIndent ?? `${baseIndent} `
  const prefix = `${indent}* `
  let to = range.to
  const endLine = state.doc.lineAt(to)
  while (to < endLine.to && /[\t ]/.test(state.sliceDoc(to, to + 1))) to++

  let insert = state.lineBreak + prefix
  if (state.sliceDoc(to, to + 2) === '*/') {
    // Split an existing pair without adding another closing delimiter.
    insert += state.lineBreak + indent
  } else if (opening && !closed && to === endLine.to) {
    insert += state.lineBreak + indent + '*/'
  }

  return {
    changes: { from: range.from, to, insert },
    range: EditorSelection.cursor(range.from + 1 + prefix.length)
  }
}
