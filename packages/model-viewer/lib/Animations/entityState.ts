/**
 * What a client entity or attachable is made of and shows on its first frame
 * in the game: the definition and controllers its animation runtime
 * (`EntityRuntime`) plays, every clip they can reach, and the parts its render
 * controllers hide with the body material. Model Studio takes only the
 * animation, so a blaze's rods circle its head; `Model.applyEntityState` draws
 * all of it, so a pig also hides its saddle.
 */
import type { ISingleAnimation } from '../Schema/Animation'
import { EntityRuntime, type EntityDefinition } from './entityRuntime'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Definitions by identifier, from wherever the host keeps them. */
export type EntityStateSources = {
  animationController(id: string): Promise<unknown>
  renderController(id: string): Promise<unknown>
  /** Clips by identifier; missing ones are left out. */
  animations(ids: string[]): Promise<Record<string, unknown>>
}

export type EntityState = {
  /** What the entity's animation runtime plays; null without a definition. */
  definition: EntityDefinition | null
  /** Every clip the entity's `animate` list and controllers can reach, by identifier. */
  clips: Record<string, ISingleAnimation>
  /** Parts no render controller drawing the default geometry shows. */
  hiddenBones(bones: readonly string[]): string[]
  /**
   * The material drawing the body (`blaze_body`), or null when unknown. Its
   * kind decides transparency in `Model.applyEntityState`; texture alpha alone
   * can be a glow mask. Model Studio ignores it and shows painted alpha.
   */
  material: string | null
  /**
   * The texture drawing the body, as the definition names it
   * (`textures/entity/villager2/villager`), or null when unknown.
   */
  texture: string | null
}

export const emptyEntityState: EntityState = {
  definition: null,
  clips: {},
  hiddenBones: () => [],
  material: null,
  texture: null
}

/**
 * Everything the entity's animation can reach: the clips and controllers its
 * `animate` list (or 1.8.0 `animation_controllers`) and its `animations`
 * aliases name, and every clip and controller any controller state names,
 * whatever state the entity is in.
 */
async function reachable(
  description: Json,
  sources: EntityStateSources
): Promise<{ clips: Record<string, ISingleAnimation>; controllers: Record<string, unknown> }> {
  const aliases = isObject(description.animations) ? description.animations : {}
  const resolve = (name: string) =>
    typeof aliases[name] === 'string' ? (aliases[name] as string) : name
  const scripts = isObject(description.scripts) ? description.scripts : {}
  let pending = [
    ...Object.values(aliases).filter((id): id is string => typeof id === 'string'),
    ...namesOf(scripts.animate).map(resolve),
    ...startedLegacy(description)
  ]
  const ids = new Set<string>()
  const controllers: Record<string, unknown> = {}
  // Controllers may start controllers. Each wave reads the ones the previous
  // wave named together; each is read once, so a cycle ends.
  while (pending.length) {
    const wave: string[] = []
    for (const id of pending) {
      if (!id.startsWith('controller.')) ids.add(id)
      else if (!(id in controllers)) {
        controllers[id] = undefined
        wave.push(id)
      }
    }
    const found = await Promise.all(
      wave.map(id => sources.animationController(id).catch(() => undefined))
    )
    pending = []
    for (const [index, controller] of found.entries()) {
      controllers[wave[index]!] = controller
      if (!isObject(controller) || !isObject(controller.states)) continue
      for (const state of Object.values(controller.states))
        if (isObject(state)) pending.push(...namesOf(state.animations).map(resolve))
    }
  }
  const found = ids.size ? await sources.animations([...ids]).catch(() => ({})) : {}
  const clips = Object.fromEntries(
    Object.entries(found).filter((entry): entry is [string, ISingleAnimation] => isObject(entry[1]))
  )
  return { clips, controllers }
}

/** The names in `["a", {"b": "condition"}]`, whatever their conditions. */
function namesOf(entries: unknown): string[] {
  const names: string[] = []
  for (const entry of Array.isArray(entries) ? entries : [])
    if (typeof entry === 'string') names.push(entry)
    else if (isObject(entry)) names.push(...Object.keys(entry))
  return names
}

/** A 1.8.0 entity's `animation_controllers`: identifiers it starts. */
function startedLegacy(description: Json): string[] {
  const legacy = description.animation_controllers
  return (Array.isArray(legacy) ? legacy : []).flatMap(entry =>
    typeof entry === 'string'
      ? [entry]
      : isObject(entry)
        ? Object.values(entry).filter((id): id is string => typeof id === 'string')
        : []
  )
}

/** Every render controller the description lists, whatever its condition. */
async function renderControllers(
  description: Json,
  sources: EntityStateSources
): Promise<Record<string, unknown>> {
  const entries = Array.isArray(description.render_controllers)
    ? description.render_controllers
    : []
  const ids = [
    ...new Set(
      entries.flatMap(entry =>
        typeof entry === 'string' ? [entry] : isObject(entry) ? Object.keys(entry) : []
      )
    )
  ]
  const found = await Promise.all(
    ids.map(id => sources.renderController(id).catch(() => undefined))
  )
  return Object.fromEntries(ids.map((id, index) => [id, found[index]]))
}

/**
 * The particle and sound short names the entity can fire: its clips' effect
 * tracks and its controller states' `particle_effects` and `sound_effects`.
 */
export function entityEffectNames(state: Pick<EntityState, 'definition' | 'clips'>): {
  particles: string[]
  sounds: string[]
} {
  const particles = new Set<string>()
  const sounds = new Set<string>()
  const add = (into: Set<string>, entries: unknown) => {
    for (const entry of Array.isArray(entries) ? entries : [entries])
      if (isObject(entry) && typeof entry.effect === 'string' && entry.effect.trim())
        into.add(entry.effect.trim())
  }
  for (const clip of Object.values(state.clips)) {
    const track = (value: unknown) => (isObject(value) ? Object.values(value) : [])
    for (const entries of track(clip.particle_effects)) add(particles, entries)
    for (const entries of track(clip.sound_effects)) add(sounds, entries)
  }
  for (const controller of Object.values(state.definition?.controllers ?? {})) {
    const states = isObject(controller) && isObject(controller.states) ? controller.states : {}
    for (const data of Object.values(states)) {
      if (!isObject(data)) continue
      add(particles, data.particle_effects)
      add(sounds, data.sound_effects)
    }
  }
  return { particles: [...particles], sounds: [...sounds] }
}

/** The resting state of the definition with this `description`. Never throws. */
export async function resolveEntityState(
  description: unknown,
  sources: EntityStateSources
): Promise<EntityState> {
  if (!isObject(description)) return emptyEntityState
  const [animation, controllers] = await Promise.all([
    reachable(description, sources).catch(() => ({ clips: {}, controllers: {} })),
    renderControllers(description, sources).catch(() => ({}))
  ])
  const definition: EntityDefinition = {
    description,
    controllers: animation.controllers,
    renderControllers: controllers
  }
  // At rest every query reads 0; a few frames without time settle the
  // controllers, and the render controllers then read what the scripts set.
  const runtime = new EntityRuntime(definition)
  for (let frame = 0; frame < 8; frame++) runtime.tick(0)
  const body = runtime.render([])
  return {
    definition,
    clips: animation.clips,
    hiddenBones: bones => runtime.render(bones).hiddenBones,
    material: body.material,
    texture: body.texture
  }
}
