import sprites from '../../../../../crates/bedrock/bedrock_data/studio/particle/sprites.json'
import templates from '../../../../../crates/bedrock/bedrock_data/studio/particle/templates.json'
import type {
  ParticlePreviewSettings,
  ParticleSpriteLayout,
  ParticleTemplateRecipe
} from '@salplabs/editor-particle'

// Vite resolves the maintained PNGs directly from the data source directory.
const textureImports = import.meta.glob<string>(
  '../../../../../crates/bedrock/bedrock_data/studio/particle/textures/*.png',
  { eager: true, query: '?url', import: 'default' }
)
const textureUrls = Object.fromEntries(
  Object.entries(textureImports).map(([path, url]) => [path.split('/').at(-1)!, url])
)
function particleStudioTextureUrl(name: string): string {
  const url = textureUrls[name]
  if (!url) throw new Error(`Unknown Particle Studio texture: ${name}`)
  return url
}

export const PARTICLE_SPRITE_LAYOUT: ParticleSpriteLayout & { atlasRows: number } = sprites.layout

export type ParticleStudioSprite = {
  value: string
  label: string
  description: string
  icon: string
  tone: string
  swatch: string
  mode: 'static' | 'animated'
  texture: string
  atlasRow: number | undefined
  assetUrl: string
}
export const PARTICLE_SPRITES: readonly ParticleStudioSprite[] = sprites.sprites.map(sprite => ({
  ...sprite,
  mode: sprite.mode as ParticleStudioSprite['mode'],
  atlasRow: 'atlasRow' in sprite ? sprite.atlasRow : undefined,
  assetUrl: particleStudioTextureUrl(sprite.texture)
}))

export type ParticleStudioTemplate = ParticleTemplateRecipe & {
  value: string
  label: string
  description: string
  icon: string
  tone: string
  sprite: ParticleStudioSprite
  /** What the effect is attached to and how that moves, where the effect needs it. */
  preview?: Partial<Pick<ParticlePreviewSettings, 'parentMode' | 'movement'>>
}
export const PARTICLE_TEMPLATES: readonly ParticleStudioTemplate[] = templates.templates.map(
  template => {
    const sprite = PARTICLE_SPRITES.find(entry => entry.value === template.sprite)
    if (!sprite) throw new Error(`Template ${template.value} names an unknown sprite.`)
    return { ...template, sprite } as ParticleStudioTemplate
  }
)

export const PARTICLE_CURVE_TYPES = [
  { label: 'Linear', value: 'linear' },
  { label: 'Bézier', value: 'bezier' },
  { label: 'Catmull-Rom', value: 'catmull_rom' },
  { label: 'Bézier chain', value: 'bezier_chain' }
] as const

export const PARTICLE_MATERIALS = [
  { label: 'Alpha test', value: 'particles_alpha' },
  { label: 'Blend', value: 'particles_blend' },
  { label: 'Additive', value: 'particles_add' },
  { label: 'Opaque', value: 'particles_opaque' }
] as const

/**
 * Vanilla's particle materials, then the project's own. The `current` one shows
 * even when nothing defines it, so it is not mistaken for another.
 */
export function particleMaterialOptions(
  project: readonly string[],
  current: unknown
): { label: string; value: string }[] {
  const own = new Set(typeof current === 'string' ? [...project, current] : project)
  for (const { value } of PARTICLE_MATERIALS) own.delete(value)
  return [...PARTICLE_MATERIALS, ...[...own].map(name => ({ label: name, value: name }))]
}

export const PARTICLE_FACING_MODES = [
  { label: 'Face camera', value: 'rotate_xyz' },
  { label: 'Face camera, upright', value: 'rotate_y' },
  { label: 'Look at camera (XYZ)', value: 'lookat_xyz' },
  { label: 'Look at camera (Y)', value: 'lookat_y' },
  { label: 'Look at camera (direction)', value: 'lookat_direction' },
  { label: 'Direction X', value: 'direction_x' },
  { label: 'Direction Y', value: 'direction_y' },
  { label: 'Direction Z', value: 'direction_z' },
  { label: 'Emitter transform XY', value: 'emitter_transform_xy' },
  { label: 'Emitter transform XZ', value: 'emitter_transform_xz' },
  { label: 'Emitter transform YZ', value: 'emitter_transform_yz' }
] as const

export const PARTICLE_PREVIEW_PARENT_MODES = [
  { label: 'World', value: 'world' },
  { label: 'Entity', value: 'entity' },
  { label: 'Locator', value: 'locator' }
] as const

export const PARTICLE_EVENT_TYPES = [
  { label: 'Expression', value: 'expression' },
  { label: 'Pre-effect expression', value: 'pre_effect_expression' },
  { label: 'Particle effect', value: 'particle_effect' },
  { label: 'Sound effect', value: 'sound_effect' },
  { label: 'Sequence', value: 'sequence' },
  { label: 'Randomize', value: 'randomize' },
  { label: 'Log', value: 'log' }
] as const
