import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { structureFileOpeners } from '~/features/structure/structureFileOpeners'
import '~/features/structure/structureContracts'

/** Structures and jigsaws. Worlds open in the same studio, with a feature of their own. */
export const spatialFeature: LazyIdeFeatureContribution = {
  id: 'spatial',
  editorKinds: ['structure'],
  openers: structureFileOpeners,
  settings: { label: 'Structure', category: 'Structure' },
  /** Voxel studio image IO uses the raw texture ImageEditContext, not the texture-host wrapper. */
  editorContext: { key: 'structure', source: 'textureImage' },
  load: async () =>
    (await import('./spatial/spatialFeatureContribution')).spatialFeatureContribution
}
