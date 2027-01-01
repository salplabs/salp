import type { CodeEditorHost, CodeEditorOptions } from '../codeEditor/types'
type EditorPaneIdentity = {
  key: string
  /** Stable across input updates; replaced when the session adapter is recreated. */
  connectionId: symbol
}
export type TextPane = EditorPaneIdentity & {
  type: 'text'
  options: CodeEditorOptions
  /**
   * Connects the mounted editor to its document. The returned function disconnects it without
   * closing the document.
   */
  connect(editor: CodeEditorHost): () => void
}
/** Each editor defines the inputs and commands its component reads. */
export type PaneModel = object
export type FeaturePane = EditorPaneIdentity & {
  type: 'feature'
  renderer: string
  model: PaneModel
}
export type EditorPane =
  | TextPane
  | FeaturePane
  | {
      type: 'loading' | 'error'
      key: string
      message: string
      retry?(): void
    }
