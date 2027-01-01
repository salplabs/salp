import { getContext } from '@solidjs/signals'
import type { EditorPaneHandle } from '../../app/workbench/editor/editorRegistry'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { useStudioPane } from './editor/studioPane'
import { FeatureStudioKey, type FeatureStudioModel } from './featureStudio'

export type FeatureStudioPaneModel = {
  studio: FeatureStudioModel
  /** The tab's focus and unsaved draft. Returns the disconnect. */
  connect(handle: EditorPaneHandle): () => void
}

/** The pane of the Create Feature tab. It uses the shared model of the session. */
export function useFeatureStudioPane(input: PaneAdapterInput) {
  const studio = getContext(FeatureStudioKey)
  return useStudioPane(
    input,
    'create-feature',
    session => !!studio && !!input.context() && session.tab.kind === 'create-feature',
    (_, { commands }): FeatureStudioPaneModel => ({ studio: studio!, connect: commands.connect })
  )
}
