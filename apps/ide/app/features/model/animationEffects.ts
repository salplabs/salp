import type { AnimationDocument } from '@salplabs/editor-model'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { MissingAsset } from '~/shared/preview/missingAssets'
import type { ParticleDocument } from '@salplabs/particle-renderer/core'

/** Collect unique particle effect short names referenced by clip particle_effects stamps. */
export function collectParticleEffectNames(document: AnimationDocument): string[] {
  const names = new Set<string>()
  for (const clip of Object.values(document.animations)) {
    const stamps = clip.extras?.particle_effects
    if (!stamps || typeof stamps !== 'object' || Array.isArray(stamps)) continue
    for (const entry of Object.values(stamps as Record<string, unknown>)) {
      const list = Array.isArray(entry) ? entry : [entry]
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const effect = (item as { effect?: unknown }).effect
        if (typeof effect === 'string' && effect.trim()) names.add(effect.trim())
      }
    }
  }
  return [...names]
}

export type ParticleEffectsContext = Pick<
  ModelPreviewContext,
  'requestLightningFind' | 'readText' | 'readBytes' | 'parseJsonc' | 'assetStore'
>

/**
 * Resolve one short name through the owners' `particle_effects` mappings and
 * read its RP particle document, or say which particle it names in vain.
 */
export async function readParticleEffect(
  context: ParticleEffectsContext,
  name: string,
  ownerPaths: readonly string[]
): Promise<(ParticleDocument & { path: string }) | MissingAsset> {
  const identifiers = await particleIdentifiers(context, name, ownerPaths)
  const missing: MissingAsset = { kind: 'particle', name: identifiers[0] ?? name }
  const path = await particlePath(context, identifiers)
  if (!path) return missing
  try {
    const source = context.assetStore
      ? (await context.assetStore.readAssetJson(path)).source
      : await context.parseJsonc(await context.readText(path))
    if (!source || typeof source !== 'object' || !('particle_effect' in source))
      return { ...missing, unreadable: true }
    return { path, source: source as Record<string, unknown> }
  } catch {
    return { ...missing, unreadable: true }
  }
}

/** The texture reference a particle document renders with, if any. */
export function particleTexturePath(source: Record<string, unknown>): string | null {
  const effect = source.particle_effect as
    | { description?: { basic_render_parameters?: { texture?: unknown } } }
    | undefined
  const texture = effect?.description?.basic_render_parameters?.texture
  return typeof texture === 'string' && texture.trim() ? texture : null
}

/** The identifier a particle document declares, if any. */
export function particleIdentifierFromJson(json: unknown): string | null {
  if (!json || typeof json !== 'object') return null
  const effect = (json as { particle_effect?: { description?: { identifier?: unknown } } })
    .particle_effect
  const id = effect?.description?.identifier
  return typeof id === 'string' ? id : null
}

export async function resolveParticlePath(
  context: Pick<
    ModelPreviewContext,
    'requestLightningFind' | 'readText' | 'parseJsonc' | 'assetStore'
  >,
  effectName: string,
  ownerPaths: string[] = []
): Promise<string | null> {
  return particlePath(context, await particleIdentifiers(context, effectName, ownerPaths))
}

/** The identifiers the owners' `particle_effects` give a short name. */
async function particleIdentifiers(
  context: Pick<ModelPreviewContext, 'readText' | 'parseJsonc' | 'assetStore'>,
  effectName: string,
  ownerPaths: readonly string[]
): Promise<string[]> {
  const resolvedIdentifiers: string[] = []
  const parseJsonc = 'parseJsonc' in context ? context.parseJsonc : null
  if (parseJsonc) {
    for (const ownerPath of ownerPaths) {
      try {
        const root = context.assetStore
          ? (await context.assetStore.readAssetJson(ownerPath)).source
          : await parseJsonc(await context.readText(ownerPath))
        const description =
          root && typeof root === 'object'
            ? ((root as Record<string, unknown>)['minecraft:client_entity'] ??
              (root as Record<string, unknown>)['minecraft:attachable'])
            : null
        const ownerDescription =
          description && typeof description === 'object'
            ? (description as Record<string, unknown>).description
            : null
        if (
          !ownerDescription ||
          typeof ownerDescription !== 'object' ||
          Array.isArray(ownerDescription)
        )
          continue
        for (const trackName of ['particle_effects', 'particle_emitters']) {
          const track = (ownerDescription as Record<string, unknown>)[trackName]
          if (!track || typeof track !== 'object' || Array.isArray(track)) continue
          const entries = Object.entries(track as Record<string, unknown>)
          const direct = entries.find(([key]) => key === effectName)?.[1]
          const references =
            direct === undefined
              ? entries
                  .filter(([, value]) => particleReferenceContains(value, effectName))
                  .map(([, value]) => value)
              : [direct]
          for (const reference of references) {
            const identifier = firstParticleReference(reference)
            if (identifier) resolvedIdentifiers.push(identifier)
          }
        }
      } catch {
        // Keep checking the remaining attached owners.
      }
    }
  }

  // Namespaced event values can be resolved directly. Unnamespaced values
  // must come from an attached client entity/attachable mapping; guessing a
  // filename or scanning unrelated particle files can select the wrong effect.
  if (resolvedIdentifiers.length === 0 && effectName.includes(':')) {
    resolvedIdentifiers.push(effectName)
  }
  return [...new Set(resolvedIdentifiers)]
}

/** The file of the first of `identifiers` that has one. */
async function particlePath(
  context: Pick<ModelPreviewContext, 'requestLightningFind'>,
  identifiers: readonly string[]
): Promise<string | null> {
  const lookupResults = await Promise.all(
    identifiers.map(async identifier => {
      try {
        const candidates = [identifier]
        if (!identifier.includes(':')) candidates.push(`minecraft:${identifier}`)
        const paths = await context.requestLightningFind({
          fileType: 'particle',
          cacheKey: 'identifier',
          matches: candidates,
          fetchAll: true
        })
        return paths[0] ?? null
      } catch {
        return null
      }
    })
  )
  for (const found of lookupResults) {
    if (found) return found
  }
  return null
}

/** Find the client entity/attachable files that own an animation or geometry. */
export async function resolveParticleOwnerPaths(
  context: Pick<ModelPreviewContext, 'requestLightningFind'>,
  seedPath: string,
  animationIds: string[],
  geometryIds: string[]
): Promise<string[]> {
  const paths = new Set<string>()
  if (/(?:^|\/)entity\/|(?:^|\/)attachables\//i.test(seedPath)) paths.add(seedPath)
  const lookups = [
    ['animationIdentifier', animationIds],
    ['geometryIdentifier', geometryIds]
  ] as const
  const requests = lookups.flatMap(([cacheKey, matches]) =>
    matches.length === 0
      ? []
      : (['clientEntity', 'attachable'] as const).map(fileType => ({ fileType, cacheKey, matches }))
  )
  // Run lookups concurrently but insert results in request order.
  const results = await Promise.all(
    requests.map(async request => {
      try {
        return await context.requestLightningFind({ ...request, fetchAll: true })
      } catch {
        // An absent owner index should not prevent direct namespaced lookup.
        return []
      }
    })
  )
  for (const owners of results) {
    for (const path of owners) paths.add(path)
  }
  return [...paths]
}

function firstParticleReference(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (Array.isArray(value)) {
    for (const entry of value) {
      const reference = firstParticleReference(entry)
      if (reference) return reference
    }
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['effect', 'particle', 'identifier', 'id']) {
      const reference = firstParticleReference(record[key])
      if (reference) return reference
    }
  }
  return null
}

function particleReferenceContains(value: unknown, effectName: string): boolean {
  if (typeof value === 'string') return value === effectName
  if (Array.isArray(value)) return value.some(entry => particleReferenceContains(entry, effectName))
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(entry =>
      particleReferenceContains(entry, effectName)
    )
  }
  return false
}
