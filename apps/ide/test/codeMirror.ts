import { forceParsing } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

/** A fresh state can exhaust its short parse budget under load. */
export function parsedState(initial: EditorState, length: number, timeout: number) {
  const view = new EditorView({ state: initial })
  forceParsing(view, length, timeout)
  const { state } = view
  view.destroy()
  return state
}
