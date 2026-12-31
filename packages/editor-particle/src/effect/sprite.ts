import { childPointer, isJsonObject } from '@salpland/json-source'
import type { EffectDraft } from './effectDraft'
import { particleComponentPointer } from './recipe'

/** How the billboard samples its texture. */
export type ParticleUvMode = 'full' | 'static' | 'animated'

/** The bundled sprite sheets: square frames laid out left to right. */
export type ParticleSpriteLayout = {
  frameSize: number
  frameCount: number
  framesPerSecond: number
}

export type ParticleTemplateRecipe = {
  material: string
  components: Record<string, unknown>
  curves?: Record<string, unknown>
}

const COMPONENTS = '/particle_effect/components'
const UV = particleComponentPointer('particle_appearance_billboard', 'uv')
const FLIPBOOK = childPointer(UV, 'flipbook')
const TEXTURE = '/particle_effect/description/basic_render_parameters/texture'
const MATERIAL = '/particle_effect/description/basic_render_parameters/material'

export function readParticleUvMode(source: unknown): ParticleUvMode {
  const effect = (source as { particle_effect?: { components?: Record<string, unknown> } })
    ?.particle_effect
  const billboard = effect?.components?.['minecraft:particle_appearance_billboard'] as
    | { uv?: Record<string, unknown> }
    | undefined
  if (!billboard?.uv || typeof billboard.uv !== 'object') return 'full'
  return 'flipbook' in billboard.uv ? 'animated' : 'static'
}

function defaultFlipbook() {
  return {
    base_UV: [0, 0],
    size_UV: [16, 16],
    step_UV: [16, 0],
    frames_per_second: 8,
    max_frame: 1,
    loop: true
  }
}

/** Removes what the other UV mode samples with. */
const unsetOtherMode = (draft: EffectDraft, mode: Exclude<ParticleUvMode, 'full'>) =>
  mode === 'static'
    ? draft.unset(FLIPBOOK)
    : draft.unset(childPointer(UV, 'uv')) && draft.unset(childPointer(UV, 'uv_size'))

/** Switch UV sampling; values shared between modes stay as authored. */
export function setParticleUvMode(draft: EffectDraft, mode: ParticleUvMode): boolean {
  if (mode === 'full') return draft.unset(UV)
  if (!draft.has(UV) && !draft.set(UV, {})) return false
  if (!unsetOtherMode(draft, mode)) return false
  return mode === 'static' || draft.has(FLIPBOOK) || draft.set(FLIPBOOK, defaultFlipbook())
}

function spriteUvValue(
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): { flipbook?: object; [setting: string]: unknown } {
  const frames = mode === 'animated' ? layout.frameCount : 1
  if (mode === 'static') {
    return {
      texture_width: layout.frameSize * frames,
      texture_height: layout.frameSize,
      uv: [0, 0],
      uv_size: [layout.frameSize, layout.frameSize]
    }
  }
  return {
    texture_width: layout.frameSize * frames,
    texture_height: layout.frameSize,
    flipbook: {
      base_UV: [0, 0],
      size_UV: [layout.frameSize, layout.frameSize],
      step_UV: [layout.frameSize, 0],
      frames_per_second: layout.framesPerSecond,
      max_frame: layout.frameCount,
      loop: true,
      stretch_to_lifetime: true
    }
  }
}

/**
 * Point the effect at a bundled sprite: texture reference and UVs only.
 * Size, tint, material and expressions stay as authored.
 */
export function setParticleSprite(
  draft: EffectDraft,
  texture: string,
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): boolean {
  const { flipbook = {}, ...uv } = spriteUvValue(mode, layout)
  const setAll = (pointer: string, values: object) =>
    Object.entries(values).every(([key, value]) => draft.set(childPointer(pointer, key), value))
  return (
    unsetOtherMode(draft, mode) &&
    setAll(UV, uv) &&
    setAll(FLIPBOOK, flipbook) &&
    draft.set(TEXTURE, texture)
  )
}

/**
 * The effect's events stay when a template replaces its components, so the
 * components that trigger them come along: lifetime-event components as they
 * were, and collision events when the template also collides.
 */
function keepEventTriggers(draft: EffectDraft, components: Record<string, unknown>): void {
  for (const name of ['emitter_lifetime_events', 'particle_lifetime_events']) {
    const events = draft.read(particleComponentPointer(name))
    if (events !== undefined) components[`minecraft:${name}`] = events
  }
  const name = 'particle_motion_collision'
  const collision = components[`minecraft:${name}`]
  const events = draft.read(particleComponentPointer(name, 'events'))
  if (events !== undefined && isJsonObject(collision))
    components[`minecraft:${name}`] = { ...collision, events }
}

/**
 * Start from a template: components (and curves it declares) are replaced as
 * a whole, except the triggers of the effect's events; identifier, events and
 * unrelated description data stay, so the effect remains the same file in game.
 */
export function applyParticleTemplate(
  draft: EffectDraft,
  template: ParticleTemplateRecipe,
  texture: string,
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): boolean {
  const components = { ...template.components }
  keepEventTriggers(draft, components)
  const isVersioned = draft.has('/format_version') || draft.set('/format_version', '1.10.0')
  return (
    isVersioned &&
    draft.set(COMPONENTS, components) &&
    (!template.curves || draft.set('/particle_effect/curves', template.curves)) &&
    draft.set(MATERIAL, template.material) &&
    setParticleSprite(draft, texture, mode, layout)
  )
}
