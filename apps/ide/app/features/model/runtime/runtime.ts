import type { EditorPanelDescriptor } from '@salplabs/ui/editor-panel-model'
import type { BiomeTintPreviewState } from '~/features/biome/model/biomeTintStore'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import type {
  EditorPanelLayoutModel,
  PanelLayoutOptions
} from '~/workbench/editorPanels/createEditorPanelLayout'
import type { FooterHintApi, FooterHintProvider } from '~/workbench/editorPanels/footerHints'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import type { Accessor, Signal } from '@solidjs/signals'
import type { ModelResource } from '../modelEditorResource'

export type CSSProperties = Record<string, string | number | undefined>
export type Emit<T extends Record<string, unknown[]>> = <K extends keyof T>(
  event: K,
  ...args: T[K]
) => void
/** The viewer of a tab. Each load starts a generation, which ends with the next one. */
export type PreviewSession<T> = {
  current: Accessor<T | null>
  snapshot(): T | null
  begin(): number
  generation(): number
  isCurrent(value: number): boolean
  attach(value: T, generation: number): unknown
  reset(): void
}
export type ModelRuntime = {
  /** Whether the studio shows. One that waits behind another tab stands still. */
  isShown: Accessor<boolean>
  /** Whether a key press is for this studio and not for another editor or the sidebar. */
  ownsKey(event: KeyboardEvent): boolean
  resource: Accessor<ModelResource | null | undefined>
  viewState: Accessor<Record<string, unknown> | null | undefined>
  updateViewState(edit: (draft: Record<string, unknown>) => void): void
  panels(
    descriptors: readonly EditorPanelDescriptor[],
    options?: PanelLayoutOptions
  ): EditorPanelLayoutModel
  footerHints(
    get: () => FooterHintApi | null | undefined,
    provider: FooterHintProvider
  ): { invalidate(): void }
  biomeTint(
    context: () => ModelPreviewContext | null | undefined,
    path: () => string
  ): { [K in keyof BiomeTintPreviewState]: Signal<BiomeTintPreviewState[K]> }
  preview<T>(get: () => PreviewResource<T>): PreviewSession<T>
}
