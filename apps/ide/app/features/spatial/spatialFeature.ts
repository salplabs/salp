import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { structureFileOpeners } from '../structure/structureFileOpeners'
import { worldFileOpeners } from '../world/worldFileOpeners'
import '../structure/structureContracts'
import '../world/worldContracts'

/**
 * One spatial feature owns world + structure editor kinds and the shared
 * voxel-studio native registration (renderer + panels) exactly once.
 */
export const spatialFeature: LazyIdeFeatureContribution = {
  id: 'spatial',
  editorKinds: ['structure', 'world'],
  openers: [...structureFileOpeners, ...worldFileOpeners],
  settings: { label: 'Spatial', category: 'Spatial' },
  /** Voxel studio image IO uses the raw texture ImageEditContext, not the texture-host wrapper. */
  editorContext: { key: 'structure', source: 'textureImage' },
  load: async () => (await import('./spatialFeatureContribution')).spatialFeatureContribution
}
