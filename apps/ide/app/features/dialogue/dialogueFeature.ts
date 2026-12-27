import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { dialogueFileOpeners } from './dialogueFileOpeners'

/** Cold feature metadata and the implementation loading boundary. */
export const dialogueFeature: LazyIdeFeatureContribution = {
  id: 'dialogue',
  editorKinds: ['dialogue'],
  openers: dialogueFileOpeners,
  settings: { label: 'Dialogue Studio', category: 'Dialogue Studio' },
  load: async () => (await import('./dialogueFeatureContribution')).dialogueFeatureContribution
}
