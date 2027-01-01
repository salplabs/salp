import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { worldFileOpeners } from '~/features/world/worldFileOpeners'
import '~/features/world/worldContracts'

/** Worlds open in the studio of structures, but only they load what reads and edits a world. */
export const worldFeature: LazyIdeFeatureContribution = {
  id: 'world',
  editorKinds: ['world'],
  openers: worldFileOpeners,
  settings: { label: 'World', category: 'World' },
  load: async () => (await import('./world/worldFeatureContribution')).worldFeatureContribution
}
