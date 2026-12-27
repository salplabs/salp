import { EditorView } from '@codemirror/view'
import { canFormatDocument, formatDocument } from '../../lsp/lspFormatting'
import type { CodeMirrorContext } from './context'
import type { CodeMirrorEditorHandle } from './types'
import type { TextProjection } from './projection'
import type { EditorClipboard } from './clipboard'
import type { createEditorActions } from './actions'

export function createEditorHandle(
  context: CodeMirrorContext,
  projection: TextProjection,
  clipboard: EditorClipboard,
  actions: ReturnType<typeof createEditorActions>,
  runHistory: (direction: 'undo' | 'redo') => void,
  active: () => boolean
): CodeMirrorEditorHandle {
  return {
    canFormat: () => active() && !!context.view && canFormatDocument(context.view),
    format(scope = 'auto') {
      if (!active() || !context.view) return Promise.resolve(false)
      projection.flush()
      return formatDocument(context.view, scope)
    },
    undo() {
      if (!active()) return
      projection.flush()
      runHistory('undo')
    },
    redo() {
      if (!active()) return
      projection.flush()
      runHistory('redo')
    },
    canUndo: () => active() && actions.canUndoNow(),
    canRedo: () => active() && actions.canRedoNow(),
    canCopySelection: () => active() && clipboard.hasSelection(),
    canCutSelection: () => active() && clipboard.hasSelection() && !context.view?.state.readOnly,
    canPasteClipboard: () => active() && !!context.view && !context.view.state.readOnly,
    selectAll: () => {
      if (active()) clipboard.selectAll()
    },
    copySelection: () => (active() ? clipboard.copyOrCut('copy') : Promise.resolve(false)),
    cutSelection: () => (active() ? clipboard.copyOrCut('cut') : Promise.resolve(false)),
    pasteClipboard: () => (active() ? clipboard.paste() : Promise.resolve(false)),
    isDirty() {
      if (!active()) return false
      projection.flush()
      return projection.dirty()
    },
    markClean: () => {
      if (active()) projection.markClean()
    },
    focusEditor: () => {
      if (active()) context.view?.focus()
    },
    persistTransientState: () => {
      if (active()) projection.flush()
    },
    hasPendingEdits: () => active() && projection.pending(),
    async flush() {
      if (!active()) return
      projection.flush()
      await context.document?.flush()
    },
    revealPosition(line = 1, column = 1) {
      const view = context.view
      if (!active() || !view) return
      const target = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines))
      const position = target.from + Math.min(Math.max(column - 1, 0), target.length)
      view.dispatch({
        selection: { anchor: position, head: position },
        effects: EditorView.scrollIntoView(position, { y: 'center' })
      })
      view.focus()
    }
  }
}
