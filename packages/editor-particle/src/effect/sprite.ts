import {
  childPointer,
  hasJsoncValue,
  jsoncNodeValue,
  removeJsoncProperty
} from '@salpland/json-source'
import { particleComponentPointer } from './recipe'
import { setJsoncPath } from './jsonc'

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

const UV = particleComponentPointer('particle_appearance_billboard', 'uv')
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

function removeChildren(source: string, pointer: string, names: readonly string[]) {
  let result: string | null = source
  for (const name of names) {
    const child = childPointer(pointer, name)
    if (!result || !hasJsoncValue(result, child)) continue
    result = removeJsoncProperty(result, child)
  }
  return result
}

/** Switch UV sampling; values shared between modes stay as authored. */
export function applyParticleUvMode(source: string, mode: ParticleUvMode): string | null {
  if (mode === 'full')
    return removeChildren(source, particleComponentPointer('particle_appearance_billboard'), ['uv'])
  let result = hasJsoncValue(source, UV) ? source : setJsoncPath(source, UV, {})
  if (!result) return null
  if (mode === 'static') return removeChildren(result, UV, ['flipbook'])
  result = removeChildren(result, UV, ['uv', 'uv_size'])
  if (!result) return null
  const flipbook = childPointer(UV, 'flipbook')
  return hasJsoncValue(result, flipbook)
    ? result
    : setJsoncPath(result, flipbook, {
        base_UV: [0, 0],
        size_UV: [16, 16],
        step_UV: [16, 0],
        frames_per_second: 8,
        max_frame: 1,
        loop: true
      })
}

/**
 * Point the effect at a bundled sprite: texture reference and UVs only.
 * Size, tint, material and expressions stay as authored.
 */
export function applyParticleSprite(
  source: string,
  texture: string,
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): string | null {
  const frames = mode === 'animated' ? layout.frameCount : 1
  let result = applyParticleUvMode(source, mode)
  const set = (pointer: string, value: unknown) => {
    if (result) result = setJsoncPath(result, pointer, value)
  }
  set(childPointer(UV, 'texture_width'), layout.frameSize * frames)
  set(childPointer(UV, 'texture_height'), layout.frameSize)
  if (mode === 'static') {
    set(childPointer(UV, 'uv'), [0, 0])
    set(childPointer(UV, 'uv_size'), [layout.frameSize, layout.frameSize])
  } else {
    const flipbook = childPointer(UV, 'flipbook')
    set(childPointer(flipbook, 'base_UV'), [0, 0])
    set(childPointer(flipbook, 'size_UV'), [layout.frameSize, layout.frameSize])
    set(childPointer(flipbook, 'step_UV'), [layout.frameSize, 0])
    set(childPointer(flipbook, 'frames_per_second'), layout.framesPerSecond)
    set(childPointer(flipbook, 'max_frame'), layout.frameCount)
    set(childPointer(flipbook, 'loop'), true)
    set(childPointer(flipbook, 'stretch_to_lifetime'), true)
  }
  set(TEXTURE, texture)
  return result
}

const LIFETIME_EVENTS = ['emitter_lifetime_events', 'particle_lifetime_events'] as const

/**
 * The effect's events stay when a template replaces its components, so the
 * components that trigger them come along: lifetime-event components as they
 * were, and collision events when the template also collides.
 */
function keepEventTriggers(
  source: string,
  components: Record<string, unknown>
): Record<string, unknown> {
  for (const name of LIFETIME_EVENTS) {
    const authored = jsoncNodeValue(source, particleComponentPointer(name))
    if (authored !== undefined) components[`minecraft:${name}`] = authored
  }
  const collision = components['minecraft:particle_motion_collision']
  const events = jsoncNodeValue(
    source,
    particleComponentPointer('particle_motion_collision', 'events')
  )
  if (
    events !== undefined &&
    collision &&
    typeof collision === 'object' &&
    !Array.isArray(collision)
  )
    (collision as Record<string, unknown>).events = events
  return components
}

/**
 * Start from a template: components (and curves it declares) are replaced as
 * a whole, except the triggers of the effect's events; identifier, events and
 * unrelated description data stay, so the effect remains the same file in game.
 */
export function applyParticleTemplate(
  source: string,
  template: ParticleTemplateRecipe,
  texture: string,
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): string | null {
  let result: string | null = hasJsoncValue(source, '/format_version')
    ? source
    : setJsoncPath(source, '/format_version', '1.10.0')
  if (result)
    result = setJsoncPath(
      result,
      '/particle_effect/components',
      keepEventTriggers(source, structuredClone(template.components))
    )
  if (result && template.curves)
    result = setJsoncPath(result, '/particle_effect/curves', structuredClone(template.curves))
  if (result) result = setJsoncPath(result, MATERIAL, template.material)
  return result ? applyParticleSprite(result, texture, mode, layout) : null
}
