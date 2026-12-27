import type { EditorPaneHandle } from '../../app/workbench/editor/editorRegistry'
import type { NativeEditorRenderer } from './nativeRegistrations'
import type {
  CodeMirrorRuntime,
  CodeMirrorRuntimeOptions
} from '../../app/workbench/codemirror/runtime/types'
type EditorPaneIdentity = {
  key: string
  /** Stable across input updates; replaced when the session adapter is recreated. */
  connectionId: symbol
}
export type NativeTextPane = EditorPaneIdentity & {
  type: 'text'
  options: CodeMirrorRuntimeOptions
  /** A presentation borrows a host session; connecting it never owns the document. */
  connect(presentation: CodeMirrorRuntime): () => void
}
export type NativeFeatureModel<Snapshot = unknown, Commands = unknown> = {
  getSnapshot(): Snapshot
  subscribe(listener: () => void): () => void
  commands: Commands
}
export type NativeFeaturePane = EditorPaneIdentity & {
  type: 'feature'
  renderer: string
  model: NativeFeatureModel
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
/** Editor types share this handle rather than leaking renderer-specific commands. */
export function codeMirrorPaneHandle(runtime: CodeMirrorRuntime): EditorPaneHandle {
  return { ...runtime.handle, beforeClose: runtime.handle.persistTransientState }
}
