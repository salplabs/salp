import type { CodeEditorInput } from '../../../workbench/codeEditor/types'
import type { EditorPaneHandle } from '../../../workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../workbench/panels/createEditorPanelLayout'
import type { EditorPanelMemory } from '../../../workbench/panels/editorPanelLayoutCache'
import type { DocumentResource } from '../../../workbench/resources/editorResources'

export type DocumentStudioModel<P extends object> = {
  kind: string
  props(): P
  /** Undefined once the pane is closed. */
  callbacks(): P | undefined
  locale(): string
  commands: {
    isCurrent(): boolean
    document(): DocumentResource | undefined
    viewState(): Readonly<Record<string, unknown>> | null
    updateViewState(edit: (draft: Record<string, unknown>) => void): void
    panelMemory?: EditorPanelMemory
    codeOptions(): Partial<CodeEditorInput>
    connect(handle: EditorPaneHandle, layout: EditorPanelLayoutModel | undefined): () => void
  }
}
