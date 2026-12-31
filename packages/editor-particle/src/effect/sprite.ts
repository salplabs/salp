import { childPointer } from '@salpland/json-source'
import { NONE, type Lines, type Tape, type TapeEditor } from '@salpland/json-source/tape'
import { particleComponentPointer } from './recipe'
import { setMolangPath } from './jsonc'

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

function removeChildren<T extends Lines>(
  editor: TapeEditor<T>,
  pointer: string,
  names: readonly string[]
): void {
  const { tape } = editor
  const parent = tape.find(pointer)
  if (parent === NONE) return
  for (const name of names) {
    const child = tape.named(parent, name)
    if (child !== NONE) editor.remove(child)
  }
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

/** Switch UV sampling; values shared between modes stay as authored. */
export function collectParticleUvMode<T extends Lines>(
  editor: TapeEditor<T>,
  mode: ParticleUvMode
): boolean {
  const { tape } = editor
  if (mode === 'full') {
    removeChildren(editor, particleComponentPointer('particle_appearance_billboard'), ['uv'])
    return true
  }
  const uv = tape.find(UV)
  if (uv === NONE) {
    return setMolangPath(editor, UV, mode === 'animated' ? { flipbook: defaultFlipbook() } : {})
  }
  if (mode === 'static') {
    removeChildren(editor, UV, ['flipbook'])
    return true
  }
  removeChildren(editor, UV, ['uv', 'uv_size'])
  const flipbook = childPointer(UV, 'flipbook')
  return tape.find(flipbook) !== NONE ? true : setMolangPath(editor, flipbook, defaultFlipbook())
}

function spriteUvValue(
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): Record<string, unknown> {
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
export function collectParticleSprite<T extends Lines>(
  editor: TapeEditor<T>,
  texture: string,
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): boolean {
  const { tape } = editor
  const frames = mode === 'animated' ? layout.frameCount : 1
  if (tape.find(UV) === NONE) {
    if (!setMolangPath(editor, UV, spriteUvValue(mode, layout))) return false
    return setMolangPath(editor, TEXTURE, texture)
  }
  if (mode === 'static') removeChildren(editor, UV, ['flipbook'])
  else removeChildren(editor, UV, ['uv', 'uv_size'])
  if (!setMolangPath(editor, childPointer(UV, 'texture_width'), layout.frameSize * frames))
    return false
  if (!setMolangPath(editor, childPointer(UV, 'texture_height'), layout.frameSize)) return false
  if (mode === 'static') {
    if (!setMolangPath(editor, childPointer(UV, 'uv'), [0, 0])) return false
    if (!setMolangPath(editor, childPointer(UV, 'uv_size'), [layout.frameSize, layout.frameSize]))
      return false
  } else {
    const flipbook = childPointer(UV, 'flipbook')
    if (!setMolangPath(editor, childPointer(flipbook, 'base_UV'), [0, 0])) return false
    if (
      !setMolangPath(editor, childPointer(flipbook, 'size_UV'), [
        layout.frameSize,
        layout.frameSize
      ])
    )
      return false
    if (!setMolangPath(editor, childPointer(flipbook, 'step_UV'), [layout.frameSize, 0]))
      return false
    if (!setMolangPath(editor, childPointer(flipbook, 'frames_per_second'), layout.framesPerSecond))
      return false
    if (!setMolangPath(editor, childPointer(flipbook, 'max_frame'), layout.frameCount)) return false
    if (!setMolangPath(editor, childPointer(flipbook, 'loop'), true)) return false
    if (!setMolangPath(editor, childPointer(flipbook, 'stretch_to_lifetime'), true)) return false
  }
  return setMolangPath(editor, TEXTURE, texture)
}

const LIFETIME_EVENTS = ['emitter_lifetime_events', 'particle_lifetime_events'] as const

/**
 * The effect's events stay when a template replaces its components, so the
 * components that trigger them come along: lifetime-event components as they
 * were, and collision events when the template also collides.
 */
function keepEventTriggers<T extends Lines>(
  tape: Tape<T>,
  components: Record<string, unknown>
): Record<string, unknown> {
  for (const name of LIFETIME_EVENTS) {
    const entry = tape.find(particleComponentPointer(name))
    if (entry !== NONE) components[`minecraft:${name}`] = tape.value(entry)
  }
  const collision = components['minecraft:particle_motion_collision']
  const eventsEntry = tape.find(particleComponentPointer('particle_motion_collision', 'events'))
  if (
    eventsEntry !== NONE &&
    collision &&
    typeof collision === 'object' &&
    !Array.isArray(collision)
  )
    (collision as Record<string, unknown>).events = tape.value(eventsEntry)
  return components
}

/**
 * Start from a template: components (and curves it declares) are replaced as
 * a whole, except the triggers of the effect's events; identifier, events and
 * unrelated description data stay, so the effect remains the same file in game.
 */
export function collectParticleTemplate<T extends Lines>(
  editor: TapeEditor<T>,
  template: ParticleTemplateRecipe,
  texture: string,
  mode: Exclude<ParticleUvMode, 'full'>,
  layout: ParticleSpriteLayout
): boolean {
  const { tape } = editor
  if (tape.find('/format_version') === NONE && !setMolangPath(editor, '/format_version', '1.10.0'))
    return false
  const components = keepEventTriggers(tape, structuredClone(template.components))
  const billboard =
    components['minecraft:particle_appearance_billboard'] &&
    typeof components['minecraft:particle_appearance_billboard'] === 'object' &&
    !Array.isArray(components['minecraft:particle_appearance_billboard'])
      ? (components['minecraft:particle_appearance_billboard'] as Record<string, unknown>)
      : ((components['minecraft:particle_appearance_billboard'] = {}) as Record<string, unknown>)
  const existingUv =
    billboard.uv && typeof billboard.uv === 'object' && !Array.isArray(billboard.uv)
      ? (billboard.uv as Record<string, unknown>)
      : {}
  const nextUv: Record<string, unknown> = { ...existingUv, ...spriteUvValue(mode, layout) }
  if (mode === 'static') delete nextUv.flipbook
  else {
    delete nextUv.uv
    delete nextUv.uv_size
  }
  billboard.uv = nextUv
  if (!setMolangPath(editor, '/particle_effect/components', components)) return false
  if (
    template.curves &&
    !setMolangPath(editor, '/particle_effect/curves', structuredClone(template.curves))
  )
    return false
  if (!setMolangPath(editor, MATERIAL, template.material)) return false
  return setMolangPath(editor, TEXTURE, texture)
}
