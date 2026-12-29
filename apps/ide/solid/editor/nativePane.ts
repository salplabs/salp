import type { NativeEditorRenderer } from './nativeRegistrations'
import type { CodeEditorHost, CodeEditorOptions } from '../../app/workbench/codeEditor/types'
type EditorPaneIdentity = {
  key: string
  /** Stable across input updates; replaced when the session adapter is recreated. */
  connectionId: symbol
}
export type NativeTextPane = EditorPaneIdentity & {
  type: 'text'
  options: CodeEditorOptions
  /** A presentation borrows a host session; connecting it never owns the document. */
  connect(editor: CodeEditorHost): () => void
}
export type NativeFeatureModel<Snapshot = unknown, Commands = unknown> = {
  getSnapshot(): Snapshot
  subscribe(listener: () => void): () => void
  commands: Commands
}
/** `state` reads its owner through getters, so whoever reads a field follows that field alone. */
export type LiveModel<State = unknown, Commands = unknown> = {
  readonly state: State
  readonly commands: Commands
}
export type NativeEditorModel = NativeFeatureModel | LiveModel
export type NativeFeaturePane = EditorPaneIdentity & {
  type: 'feature'
  renderer: string
  model: NativeEditorModel
}
export type NativePane =
  | NativeTextPane
  | NativeFeaturePane
  | {
      type: 'loading' | 'error'
      key: string
      message: string
      retry?(): void
    }
export type NativePaneServices = {
  getNativeRenderer?(id: string): NativeEditorRenderer | undefined
  subscribeNativeRenderers?(listener: () => void): () => void
  getNativePane(): NativePane | null
  subscribeNativePane(listener: () => void): () => void
}
