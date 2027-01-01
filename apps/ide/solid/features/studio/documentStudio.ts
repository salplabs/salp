import type { CodeEditorInput } from '../../../app/workbench/codeEditor/types'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import type { EditorPanelMemory } from '../../../app/workbench/panels/editorPanelLayoutCache'
import type { DocumentResource } from '../../../app/workbench/resources/editorResources'

export type DocumentStudioModel<P extends object> = {
  kind: string
  props(): P
  /** Undefined once the pane is closed. */
  callbacks(): P | undefined
  locale(): string
  commands: {
    isCurrent(): boolean
    document(): DocumentResource<unknown> | undefined
    viewState(): Readonly<Record<string, unknown>> | null
    updateViewState(edit: (draft: Record<string, unknown>) => void): void
    panelMemory?: EditorPanelMemory
    codeOptions(): Partial<CodeEditorInput>
    connect(handle: EditorPaneHandle, layout: EditorPanelLayoutModel | undefined): () => void
  }
}
