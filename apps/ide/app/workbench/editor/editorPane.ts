import type { Component } from 'solid-js'
import type { CodeEditorHost, CodeEditorOptions } from '~/workbench/codeEditor/types'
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
  /** From the definition of the editor. */
  component: Component<{ model: PaneModel }>
  model: PaneModel
}
/** What shows in place of an editor that still loads or did not open. */
export type PaneStatus = {
  type: 'loading' | 'error'
  key: string
  message: string
  retry?(): void
}
export type EditorPane = TextPane | FeaturePane | PaneStatus
