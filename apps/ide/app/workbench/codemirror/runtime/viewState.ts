import { EditorSelection, type EditorState } from '@codemirror/state'
import type { EditorView, ViewUpdate } from '@codemirror/view'
import type { CodeMirrorContext } from './context'

export function restoreSelection(context: CodeMirrorContext, state: EditorState): EditorState {
  const selection = context.options.viewState?.()?.selection()
  if (selection && !context.input.readonly) {
    try {
      const restored = EditorSelection.fromJSON(selection)
      if (
        restored.ranges.every(
          range => range.anchor <= state.doc.length && range.head <= state.doc.length
        )
      )
        return state.update({ selection: restored }).state
    } catch {
      /* Ignore cursor state written by an incompatible editor version. */
    }
  }
  return state
}

export function recordSelection(context: CodeMirrorContext, update: ViewUpdate): void {
  if (context.input.readonly) return
  context.options.viewState?.()?.setSelection(update.state.selection.toJSON())
}

// Undo/redo in a shared document moves the cursor only in the view the user
// last worked in; other views of the same document just map their selection.
let lastFocusedView: WeakRef<EditorView> | null = null

export function recordFocus(update: ViewUpdate): void {
  if (update.focusChanged && update.view.hasFocus) lastFocusedView = new WeakRef(update.view)
}

export function isActiveView(view: EditorView): boolean {
  return view.hasFocus || lastFocusedView?.deref() === view
}

export function bindScrollState(context: CodeMirrorContext): () => void {
  const view = context.view
  if (!view) return () => {}
  const scroll = context.options.viewState?.()?.scroll()
  if (scroll) {
    view.scrollDOM.scrollTop = Number.isFinite(scroll.top) ? scroll.top! : 0
    view.scrollDOM.scrollLeft = Number.isFinite(scroll.left) ? scroll.left! : 0
  }
  const record = () => {
    if (!context.input.readonly)
      context.options
        .viewState?.()
        ?.setScroll({ top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft })
  }
  view.scrollDOM.addEventListener('scroll', record)
  return () => view.scrollDOM.removeEventListener('scroll', record)
}
