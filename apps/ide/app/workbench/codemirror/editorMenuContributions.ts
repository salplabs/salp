import { Facet } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { CodeMirrorMenuGroup } from './runtime/types'

/** Extra context-menu groups from optional, lazily loaded editor extensions. */
export const editorMenuContributions =
  Facet.define<(view: EditorView) => CodeMirrorMenuGroup | null>()
