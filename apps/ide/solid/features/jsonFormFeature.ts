import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { jsonFormFileOpeners } from '~/features/json-form/jsonFormFileOpeners'

/** Cold feature metadata and the implementation loading boundary. */
export const jsonFormFeature: LazyIdeFeatureContribution = {
  id: 'json-form',
  editorKinds: ['json-form'],
  openers: jsonFormFileOpeners,
  settings: { label: 'Visual Editor', category: 'Visual Editor' },
  load: async () =>
    (await import('./json-form/jsonFormFeatureContribution')).jsonFormFeatureContribution
}
