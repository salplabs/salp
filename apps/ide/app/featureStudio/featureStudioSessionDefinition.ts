import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import { createFeatureStudioTab, type IdeFeatureStudioTab } from './featureStudioTab'

/** Create Feature owns no resources; its drafts live in the pane. */
export const featureStudioSessionDefinition: SessionDefinition<IdeFeatureStudioTab> = {
  kind: 'create-feature',
  recovery: {
    restoreTab: stored =>
      typeof stored.id === 'string' && stored.id ? createFeatureStudioTab(stored.id) : null
  },
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: emptyActionAdapter
}
