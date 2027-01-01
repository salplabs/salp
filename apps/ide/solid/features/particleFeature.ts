import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { particleFileOpeners } from '~/features/particle/particleFileOpeners'

/** Particle owns opening policy and its cold implementation boundary. */
export const particleFeature: LazyIdeFeatureContribution = {
  id: 'particle',
  editorKinds: ['particle-preview', 'particle-edit'],
  openers: particleFileOpeners,
  settings: { label: 'Particle Studio', category: 'Particle Studio' },
  load: async () =>
    (await import('./particle/particleFeatureContribution')).particleFeatureContribution
}
