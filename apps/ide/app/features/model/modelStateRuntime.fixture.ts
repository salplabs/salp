import { createEditorPanelLayout } from '~/workbench/panels/createEditorPanelLayout'
import { useFooterHintBinding } from '~/workbench/panels/useFooterHintBinding'
import { usePreviewResourceBinding } from '~/workbench/resources/usePreviewResourceBinding'
import { useBiomeTintPreviewState } from '~/features/biome'
import type { ModelRuntime } from './runtime/runtime'

/** Canonical services borrowed by the native model controller. */
export function modelStateRuntime(): ModelRuntime {
  return {
    resource: () => undefined,
    viewState: () => null,
    updateViewState: () => {},
    panels: (descriptors, saved, options) =>
      createEditorPanelLayout(() => descriptors, saved, options, saved),
    footerHints: useFooterHintBinding,
    preview: usePreviewResourceBinding,
    biomeTint: useBiomeTintPreviewState
  }
}
