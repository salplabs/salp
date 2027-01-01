import type { LanguageServerConnection } from '@salplabs/ide-runtime/browser'
import type { EditorPanelDescriptor } from '@salplabs/ui/editor-panel-model'
import type {
  EditorPanelLayoutModel,
  PanelLayoutOptions
} from '~/workbench/editorPanels/createEditorPanelLayout'
import type { FooterHintApi, FooterHintProvider } from '~/workbench/editorPanels/footerHints'
import type { DocumentResource, PreviewResource } from '~/workbench/resources/editorResources'
import type { Accessor } from '@solidjs/signals'

export type PreviewBinding<T> = {
  current: Accessor<T | null>
  snapshot(): T | null
  begin(): number
  generation(): number
  isCurrent(generation: number): boolean
  attach(value: T, generation: number): unknown
  reset(): void
}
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
  preview<T>(read: () => PreviewResource<T>): PreviewBinding<T>
  /** The panels of the studio, as they were left in this tab or the last one of its file. */
  panels(
    descriptors: readonly EditorPanelDescriptor[] | (() => readonly EditorPanelDescriptor[]),
    options?: PanelLayoutOptions
  ): EditorPanelLayoutModel
  footerHints(
    read: () => FooterHintApi | null | undefined,
    provider: FooterHintProvider
  ): { invalidate(): void }
  expressionVariables(read: () => readonly { name: string; detail: string }[]): void
  notify(message: { title: string; description?: string; color?: string; icon?: string }): void
  previewLocale: Accessor<string>
  translations(input: TranslationInputs): { translations: Accessor<Record<string, string>> }
}
