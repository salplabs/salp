import { createEditorPanelLayout } from '~/workbench/editorPanels/createEditorPanelLayout'
import { useFooterHintBinding } from '~/workbench/editorPanels/useFooterHintBinding'
import { usePreviewResourceBinding } from '~/workbench/resources/usePreviewResourceBinding'
import { useBiomeTintPreviewState } from '~/features/biome'
import type { ModelRuntime } from './runtime/runtime'

/** Canonical services borrowed by the native model controller. */
export function modelStateRuntime(viewState?: Record<string, unknown>): ModelRuntime {
  return {
    isShown: () => true,
    ownsKey: () => true,
    resource: () => undefined,
    viewState: () => viewState ?? null,
    updateViewState: edit => {
      if (viewState) edit(viewState)
    },
    panels: (descriptors, options) => createEditorPanelLayout(() => descriptors, options),
    footerHints: useFooterHintBinding,
    preview: usePreviewResourceBinding,
    biomeTint: useBiomeTintPreviewState
  }
}
