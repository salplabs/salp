import { MarkBuffer, MarkSet, type EditorView } from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import { AfterPause } from './afterPause'
import type { LspConnection } from './connection'
import { LONGEST_EXAMINED, type OpenDocument } from './documents'

/** Which lines the server lets people fold. They move with the text until its next answer. */
export function showFolds(
  view: EditorView,
  file: OpenDocument,
  connection: LspConnection
): () => void {
  // From the start of the first line to the end of the last one, also when that grows.
  const folds = new MarkSet({ grows: true })
  const found = new MarkBuffer()
  const untrack = file.document.track(folds)
  const load = new AfterPause<lsp.FoldingRange[] | null>(
    file,
    450,
    () => connection.request('textDocument/foldingRange', { textDocument: { uri: file.uri } }),
    (text, answer) => {
      found.clear()
      const ranges = answer?.slice().sort((a, b) => a.startLine - b.startLine) ?? []
      for (const [index, { startLine, endLine }] of ranges.entries())
        // Of several that start in a line, the last one counts.
        if (
          startLine >= 0 &&
          endLine > startLine &&
          endLine < text.lines &&
          ranges[index + 1]?.startLine !== startLine
        )
          found.push(text.lineStart(startLine), text.lineEnd(endLine), 0)
      folds.replace(0, Infinity, found)
    },
    undefined,
    LONGEST_EXAMINED
  )
  // Their arrows only show under the pointer, and entering the gutter draws anyway.
  folds.listeners.push(() => {
    if (view.canvas.matches(':hover')) view.requestRender()
  })
  view.foldSource = line => {
    const { text } = file.document
    const fold = folds.nearest(text.lineStart(line), 1)
    return fold && fold.from <= text.lineEnd(line) ? text.lineAt(fold.to) - line : 0
  }
  return () => {
    load.dispose()
    untrack()
    view.foldSource = undefined
  }
}
