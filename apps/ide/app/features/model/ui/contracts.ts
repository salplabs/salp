import type { CodeEditorInput } from '~/workbench/codeEditor/types'
import type { ModelPreviewSelection } from '../types'
import type { ModelEditPanelProps, ModelEditPanelCallbacks } from '../runtime/useModelEditPanel'
import type { ModelResource } from '../modelEditorResource'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '~/workbench/editorPanels/createEditorPanelLayout'
import type { EditorPanelMemory } from '~/workbench/editorPanels/editorPanelLayoutCache'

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
