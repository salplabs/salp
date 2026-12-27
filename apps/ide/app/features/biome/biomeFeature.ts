import type { IdeFeatureRegistration } from '~/workbench/editor/ideComposition'

/**
 * Biome owns tint models + settings. Texture and Model (and server preview)
 * consume the shared tint store; there is no dedicated biome pane yet.
 */
export const biomeFeature: IdeFeatureRegistration = {
  id: 'biome',
  settings: { label: 'Biome', category: 'Biome' }
}
