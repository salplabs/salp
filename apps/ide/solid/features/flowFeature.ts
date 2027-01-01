import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { flowFileOpeners } from '~/features/flow/flowFileOpeners'

/** Flow's cold entry point owns metadata and the implementation loading boundary. */
export const flowFeature: LazyIdeFeatureContribution = {
  id: 'flow',
  editorKinds: ['flow'],
  openers: flowFileOpeners,
  settings: { label: 'Flow', category: 'Flow' },
  load: async () => (await import('./flow/flowFeatureContribution')).flowFeatureContribution
}
