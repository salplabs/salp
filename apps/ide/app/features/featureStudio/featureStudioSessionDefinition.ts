import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { FeatureStudioTab } from './featureStudioTab'

/** Create Feature owns no resources; its drafts live in the pane. */
export const featureStudioSessionDefinition: SessionDefinition<FeatureStudioTab> = {
  kind: 'create-feature',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: emptyActionAdapter
}
