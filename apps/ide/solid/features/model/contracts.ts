import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import type { NativeFeatureModel } from '../../editor/nativePane'
import type { ModelPreviewSelection } from '../../../app/features/model/types'
import type {
  ModelEditPanelProps,
  ModelEditPanelEmits
} from '../../../app/features/model/runtime/useModelEditPanel'
import type { ModelResource } from '../../../app/features/model/modelEditorResource'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import type { EditorPanelCachePort } from '../../../app/workbench/panels/editorPanelLayoutCache'

type ModelPaneEvents = ModelEditPanelEmits & {
  'selection-change': [ModelPreviewSelection | null]
}
export type ModelPaneSnapshot = {
  kind: 'model-edit' | 'model-preview'
  props: ModelEditPanelProps
}
export type ModelPaneModel = NativeFeatureModel<
  ModelPaneSnapshot,
  {
    codeOptions?(): Partial<CodeMirrorRuntimeInput>
    isCurrent(): boolean
    resource(): ModelResource | undefined
    viewState(): Record<string, unknown> | null
    updateViewState(edit: (draft: Record<string, unknown>) => void): void
    emit<K extends keyof ModelPaneEvents>(event: K, ...args: ModelPaneEvents[K]): void
    panelCache?: EditorPanelCachePort
    connect(handle: EditorPaneHandle, panels: EditorPanelLayoutModel | undefined): () => void
  }
>
