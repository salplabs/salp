import type { CodeEditorInput } from '../../../app/workbench/codeEditor/types'
import type { ModelPreviewSelection } from '../../../app/features/model/types'
import type {
  ModelEditPanelProps,
  ModelEditPanelCallbacks
} from '../../../app/features/model/runtime/useModelEditPanel'
import type { ModelResource } from '../../../app/features/model/modelEditorResource'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import type { EditorPanelMemory } from '../../../app/workbench/panels/editorPanelLayoutCache'

export type ModelPaneCallbacks = ModelEditPanelCallbacks & {
  onSelectionChange?(selection: ModelPreviewSelection | null): void
}
export type ModelPaneModel = {
  kind: 'model-edit' | 'model-preview'
  props(): ModelEditPanelProps
  callbacks(): ModelPaneCallbacks | undefined
  commands: {
    codeOptions?(): Partial<CodeEditorInput>
    isCurrent(): boolean
    resource(): ModelResource | undefined
    viewState(): Record<string, unknown> | null
    updateViewState(edit: (draft: Record<string, unknown>) => void): void
    panelMemory?: EditorPanelMemory
    connect(handle: EditorPaneHandle, panels: EditorPanelLayoutModel | undefined): () => void
  }
}
