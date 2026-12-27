import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import type { EditorPanelCachePort } from '../../../app/workbench/panels/editorPanelLayoutCache'
import type { DocumentResource } from '../../../app/workbench/resources/editorResources'
import type { NativeFeatureModel } from '../../editor/nativePane'

export type CanonicalFeatureSnapshot<P extends object> = { kind: string; props: P; locale: string }
export type CanonicalFeatureModel<P extends object> = NativeFeatureModel<
  CanonicalFeatureSnapshot<P>,
  {
    isCurrent(): boolean
    document(): DocumentResource<unknown> | undefined
    viewState(): Readonly<Record<string, unknown>> | null
    updateViewState(edit: (draft: Record<string, unknown>) => void): void
    panelCache?: EditorPanelCachePort
    emit(name: string, ...args: unknown[]): void
    setLocale(locale: string): void
    codeOptions(): Partial<CodeMirrorRuntimeInput>
    connect(handle: EditorPaneHandle, layout: EditorPanelLayoutModel | undefined): () => void
  }
>
