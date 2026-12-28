import { EditorSelection, type EditorState } from '@codemirror/state'
import type { EditorView, ViewUpdate } from '@codemirror/view'
import type { CodeMirrorContext } from './context'
import type { CodeMirrorViewState, CodeMirrorViewStatePort } from './types'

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

// Undo/redo in a shared document moves the cursor only in the view the user
// last worked in; other views of the same document just map their selection.
let lastFocusedView: WeakRef<EditorView> | null = null

export function recordFocus(update: ViewUpdate): void {
  if (update.focusChanged && update.view.hasFocus) lastFocusedView = new WeakRef(update.view)
}

export function isActiveView(view: EditorView): boolean {
  return view.hasFocus || lastFocusedView?.deref() === view
}

/** Lets the owner of the document read where the caret and the scroll position are. */
export function bindViewState(context: CodeMirrorContext) {
  const { view } = context
  let port: CodeMirrorViewStatePort | undefined
  let disconnect = () => {}
  let scroll = { top: 0, left: 0 }
  /** From before the document could no longer be edited. */
  let kept: CodeMirrorViewState = {}
  const read = (): CodeMirrorViewState =>
    context.input.readonly || !view
      ? kept
      : { textSelection: view.state.selection.toJSON(), textScroll: scroll }
  // The element forgets its position when it leaves the page.
  const scrolled = () => {
    if (view) scroll = { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft }
  }
  const restore = () => {
    const { top, left } = port?.scroll() ?? {}
    scroll = { top: Number.isFinite(top) ? top! : 0, left: Number.isFinite(left) ? left! : 0 }
    if (!view || !port?.scroll()) return
    view.scrollDOM.scrollTop = scroll.top
    view.scrollDOM.scrollLeft = scroll.left
  }
  view?.scrollDOM.addEventListener('scroll', scrolled, { passive: true })
  const connect = () => {
    port = context.options.viewState?.()
    kept = {}
    restore()
    disconnect = port?.connect(read) ?? (() => {})
  }
  connect()
  return {
    /** Has to run before the view shows another document, while it still knows the old one. */
    prepare(next: { readonly?: boolean }): void {
      kept = next.readonly ? read() : {}
      if (context.options.viewState?.() === port) return
      disconnect()
      disconnect = () => {}
    },
    follow(): void {
      if (context.options.viewState?.() !== port) connect()
    },
    dispose(): void {
      view?.scrollDOM.removeEventListener('scroll', scrolled)
      disconnect()
    }
  }
}
