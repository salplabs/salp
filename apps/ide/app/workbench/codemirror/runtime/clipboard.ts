import { EditorSelection } from '@codemirror/state'
import {
  cutEditorSelection,
  selectedEditorText,
  writeEditorClipboardText
} from '../editorClipboard'
import type { CodeMirrorContext } from './context'

/** Async clipboard work belongs to the exact view/document that accepted it. */
export function createEditorClipboard(context: CodeMirrorContext) {
  const hasSelection = () => !!context.view?.state.selection.ranges.some(range => !range.empty)
  const capture = () => {
    const view = context.view
    const document = context.document
    const key = context.input.documentKey
    return {
      view,
      current: () =>
        context.view === view && context.document === document && context.input.documentKey === key
    }
  }
  const copyOrCut = async (kind: 'copy' | 'cut'): Promise<boolean> => {
    const { view, current } = capture()
    if (!view || !hasSelection() || (kind === 'cut' && view.state.readOnly)) return false
    view.focus()
    const selection = view.state.selection
    const before = view.state.doc
    const clipboard = typeof navigator === 'undefined' ? null : navigator.clipboard
    if (!(await writeEditorClipboardText(selectedEditorText(view.state), clipboard)) || !current())
      return false
    if (kind === 'cut') {
      if (!view.state.doc.eq(before)) return false
      view.dispatch({ ...cutEditorSelection(view.state, selection), userEvent: 'delete.cut' })
    }
    view.focus()
    return true
  }
  const paste = async (): Promise<boolean> => {
    const { view, current } = capture()
    if (!view || view.state.readOnly) return false
    view.focus()
    if (typeof document !== 'undefined') {
      try {
        if (document.execCommand('paste')) return true
      } catch {
        /* Use the modern clipboard fallback. */
      }
    }
    // Keyboard paste must not reach this path: WebKit turns readText() into a
    // Paste prompt. Menu and command invocations still need a programmatic read.
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return false
    try {
      const text = await navigator.clipboard.readText()
      if (!current() || view.state.readOnly) return false
      view.dispatch({ ...view.state.replaceSelection(text), userEvent: 'input.paste' })
      view.focus()
      return true
    } catch {
      return false
    }
  }
  return {
    hasSelection,
    copyOrCut,
    paste,
    selectAll() {
      const view = context.view
      if (!view) return
      view.dispatch({ selection: EditorSelection.range(0, view.state.doc.length) })
      view.focus()
    }
  }
}
export type EditorClipboard = ReturnType<typeof createEditorClipboard>
