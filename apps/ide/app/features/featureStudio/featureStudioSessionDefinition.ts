import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { IdeFeatureStudioTab } from './featureStudioTab'

/** Create Feature owns no resources; its drafts live in the pane. */
export const featureStudioSessionDefinition: SessionDefinition<IdeFeatureStudioTab> = {
  kind: 'create-feature',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: emptyActionAdapter
}
