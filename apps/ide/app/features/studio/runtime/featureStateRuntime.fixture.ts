import { useToast } from '~/composables/useToast'
import { useIdePrefs } from '~/composables/useIdePrefs'
import { createEditorPanelLayout } from '~/workbench/panels/createEditorPanelLayout'
import { editorPanelsOf } from '~/workbench/panels/editorPanelLayoutCache'
import { useFooterHintBinding } from '~/workbench/panels/useFooterHintBinding'
import { usePreviewResourceBinding } from '~/workbench/resources/usePreviewResourceBinding'
import { useFeatureTranslations } from '../../../../solid/features/studio/useFeatureTranslations'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { FeatureRuntime } from './featureRuntime'

/** Host services only; each studio owns its native Solid graph directly. */
export function featureStateRuntime(
  document?: DocumentResource<unknown>,
  viewState?: Record<string, unknown>
): FeatureRuntime {
  return {
    document: () => document,
    viewState: () => viewState ?? null,
    updateViewState(edit) {
      if (viewState) edit(viewState)
    },
    preview: usePreviewResourceBinding,
    panels: (descriptors, options) =>
      createEditorPanelLayout(typeof descriptors === 'function' ? descriptors : () => descriptors, {
        ...options,
        memory: { load: () => editorPanelsOf(viewState) ?? null, save() {} }
      }),
    footerHints: useFooterHintBinding,
    expressionVariables: () => {},
    notify: message => useToast().add(message as never),
    previewLocale: useIdePrefs().previewLocale,
    translations: useFeatureTranslations
  }
}
