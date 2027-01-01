/**
 * Which clips and animation controllers of an entity fire an effect, and which
 * entities use one. Model Studio asks about an entity's short name, Particle
 * Studio about a particle's identifier; both show the same list.
 */
import type { EntityState } from '@salplabs/model-viewer/core'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export type EffectTrack = 'particle_effects' | 'sound_effects'

/** One place that fires an effect: a clip's keyframe, or a controller's state. */
export type EffectFiring = {
  /** The clip's or controller's identifier. */
  id: string
  /** What the entity calls it. */
  name: string
  locator: string | null
} & ({ from: 'clip'; time: number } | { from: 'controller'; state: string })

/** Every place `entity` fires one of `names` (its short names), clips first. */
export function effectFirings(
  entity: Pick<EntityState, 'definition' | 'clips'>,
  track: EffectTrack,
  names: readonly string[]
): EffectFiring[] {
  const animations = entity.definition?.description
  const aliases =
    isObject(animations) && isObject(animations.animations) ? animations.animations : {}
  const nameOf = (id: string) =>
    Object.entries(aliases).find(([, value]) => value === id)?.[0] ?? id
  const fired = (entries: unknown) =>
    (Array.isArray(entries) ? entries : [entries]).flatMap(entry =>
      isObject(entry) && typeof entry.effect === 'string' && names.includes(entry.effect.trim())
        ? [{ locator: typeof entry.locator === 'string' && entry.locator ? entry.locator : null }]
        : []
    )
  const clips = Object.entries(entity.clips).flatMap(([id, clip]) => {
    const keys = (clip as unknown as Json)[track]
    return Object.entries(isObject(keys) ? keys : {}).flatMap(([time, entries]) =>
      fired(entries).map(entry => ({
        from: 'clip' as const,
        id,
        name: nameOf(id),
        time: Number(time),
        ...entry
      }))
    )
  })
  const controllers = Object.entries(entity.definition?.controllers ?? {}).flatMap(
    ([id, controller]) =>
      Object.entries(
        isObject(controller) && isObject(controller.states) ? controller.states : {}
      ).flatMap(([state, data]) =>
        fired(isObject(data) ? data[track] : null).map(entry => ({
          from: 'controller' as const,
          id,
          name: nameOf(id),
          state,
          ...entry
        }))
      )
  )
  return [...clips, ...controllers]
}

/** An entity or attachable whose definition names a particle. */
export type ParticleUser = {
  path: string
  /** Its identifier, such as `minecraft:blaze`. */
  identifier: string
  firings: EffectFiring[]
}

type ParticleUserContext = Pick<
  ModelPreviewContext,
  'readText' | 'parseJsonc' | 'requestLightningFind' | 'requestLightningFindMultiple'
>

/** The entities and attachables that use the particle `identifier`, by name. */
export async function findParticleUsers(
  context: ParticleUserContext,
  identifier: string
): Promise<ParticleUser[]> {
  const paths = await context.requestLightningFindMultiple({
    fileTypes: ['clientEntity', 'attachable'],
    cacheKey: 'particleIdentifier',
    matches: [identifier],
    fetchAll: true
  })
  // Reading an entity pulls in the model viewer, which an unused effect never needs.
  if (!paths.length) return []
  const { loadEntityState } = await import('~/features/model/entityStateSources')
  const users = await Promise.all(
    [...new Set(paths)].map(async (path): Promise<ParticleUser | null> => {
      const state = await loadEntityState(context, path)
      const description = state.definition?.description
      if (!isObject(description)) return null
      const names = ['particle_effects', 'particle_emitters'].flatMap(track =>
        Object.entries(isObject(description[track]) ? description[track] : {}).flatMap(
          ([name, value]) => (value === identifier ? [name] : [])
        )
      )
      return {
        path,
        identifier: typeof description.identifier === 'string' ? description.identifier : path,
        firings: effectFirings(state, 'particle_effects', names)
      }
    })
  )
  return users
    .filter(user => !!user)
    .sort((left, right) => left.identifier.localeCompare(right.identifier))
}
