import type { EditorView } from '../view/editorView'
import type { LineChanges } from './diff/lineChanges'

/** These two layers keep only visible marks. Index their sources instead. */
export const gitChanges = new WeakMap<EditorView, LineChanges>()
export const selectedText = new WeakMap<EditorView, string>()
