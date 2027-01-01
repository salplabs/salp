import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { modelFileOpeners } from '~/features/model/modelFileOpeners'

/** Model owns cold metadata, opening policy and its lazy implementation boundary. */
export const modelFeature: LazyIdeFeatureContribution = {
  id: 'model',
  editorKinds: ['model-preview', 'model-edit'],
  openers: modelFileOpeners,
  settings: { label: 'Model Studio', category: 'Model Studio' },
  load: async () => (await import('./model/modelFeatureContribution')).modelFeatureContribution
}
