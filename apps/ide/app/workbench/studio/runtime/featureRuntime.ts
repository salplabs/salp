import type { LanguageServerConnection } from '@salplabs/ide-runtime/browser'
import type { EditorPanelDescriptor } from '@salplabs/ui/editor-panel-model'
import type {
  EditorPanelLayoutModel,
  PanelLayoutOptions
} from '~/workbench/editorPanels/createEditorPanelLayout'
import type { useFooterHintBinding } from '~/workbench/editorPanels/useFooterHintBinding'
import type { usePreviewResourceBinding } from '~/workbench/resources/usePreviewResourceBinding'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { Accessor } from '@solidjs/signals'

export type PreviewBinding<T> = ReturnType<typeof usePreviewResourceBinding<T>>
export type TranslationInputs = {
  values(): unknown
  connection(): LanguageServerConnection | null | undefined
  uri(): string | null | undefined
  locale(): string | null | undefined
}
export type FeatureRuntime = {
  document: Accessor<DocumentResource | undefined>
  viewState: Accessor<Readonly<Record<string, unknown>> | null | undefined>
  updateViewState(edit: (draft: Record<string, unknown>) => void): void
  preview: typeof usePreviewResourceBinding
  /** The panels of the studio, as they were left in this tab or the last one of its file. */
  panels(
    descriptors: readonly EditorPanelDescriptor[] | (() => readonly EditorPanelDescriptor[]),
    options?: PanelLayoutOptions
  ): EditorPanelLayoutModel
  footerHints: typeof useFooterHintBinding
  expressionVariables(read: () => readonly { name: string; detail: string }[]): void
  notify(message: { title: string; description?: string; color?: string; icon?: string }): void
  previewLocale: Accessor<string>
  translations(input: TranslationInputs): { translations: Accessor<Record<string, string>> }
}
