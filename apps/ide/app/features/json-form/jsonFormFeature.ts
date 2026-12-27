import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { jsonFormFileOpeners } from './jsonFormFileOpeners'

/** Cold feature metadata and the implementation loading boundary. */
export const jsonFormFeature: LazyIdeFeatureContribution = {
  id: 'json-form',
  editorKinds: ['json-form'],
  openers: jsonFormFileOpeners,
  settings: { label: 'Visual Editor', category: 'Workbench' },
  load: async () => (await import('./jsonFormFeatureContribution')).jsonFormFeatureContribution
}
