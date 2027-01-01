import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { textureFileOpeners } from '~/features/texture/textureFileOpener'

/** Texture owns cold metadata and the lazy implementation boundary. */
export const textureFeature: LazyIdeFeatureContribution = {
  id: 'texture',
  editorKinds: ['image'],
  openers: textureFileOpeners,
  settings: { label: 'Texture Studio', category: 'Texture Studio' },
  load: async () =>
    (await import('./texture/textureFeatureContribution')).textureFeatureContribution
}
